// SPDX-License-Identifier: AGPL-3.0-or-later
//
// test_rocchart.mjs —— RocChart 组件单测（SSR renderToString，无浏览器）。
//
// 覆盖面：
//   1. 几何内核（ROC_LAYOUT 导出复算）：x/y 映射单调、版式常量自洽
//   2. SSR 结构：轴框 rect、12 条外刻度线、网格线、对角线 rotate 标注
//   3. 曲线 path：面积闭合并回基线、曲线数 = 曲线数、AUC 阴影数
//   4. 最佳工作点：Youden J（跳过 j=0 起点）正确点位 + thr 标注
//      · 有 thr → 文本含 thr=；无 thr / null（sanitize 产物）→ 不渲染 thr
//   5. 图例移到绘图区右侧（translate x > 绘图区右缘），不再遮挡左上曲线
//   6. 脏数据守卫：点数 <2 / fpr-tpr 长度不齐取公共前缀 / 全非法 → 空渲染
//   7. 配色：--viz-series-N 循环 + fallback 十六进制钉

import { createServer } from 'vite';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const rootRequire = createRequire(join(ROOT, 'package.json'));
const React = rootRequire('react');
const { renderToString } = rootRequire('react-dom/server');

let pass = 0, fail = 0;
function assert(cond, msg, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  ✗ FAIL ${msg} ${extra}`); }
}

const vite = await createServer({
  root: ROOT, server: { middlewareMode: true }, appType: 'custom', logLevel: 'error',
});

try {
  const mod = await vite.ssrLoadModule('/src/components/RocChart.tsx');
  const RocChart = mod.default;
  const L = mod.ROC_LAYOUT;

  console.log('── 版式常量 ──');
  {
    assert(L.W === 560 && L.H === 380, '画布 560×380（图例外移后加宽）');
    const plotW = L.W - L.PAD_L - L.PAD_R - L.LEGEND_W;
    const plotH = L.H - L.PAD_T - L.PAD_B;
    assert(plotW > 0 && plotH > 0 && plotW < L.W && plotH < L.H, '绘图区尺寸为正且小于画布');
    assert(L.LEGEND_W >= 140, '图例区宽度足够放 AUC 行', `LEGEND_W=${L.LEGEND_W}`);
  }

  console.log('── SSR 结构（单曲线）──');
  // 一条阶梯曲线：(0,0)→(0,0.8)→(0.2,0.8)→(1,1)，Youden 点在 (0,0.8)
  const curve = {
    model: 'tree', label: '决策树',
    fpr: [0, 0, 0.2, 1], tpr: [0, 0.8, 0.8, 1], auc: 0.9,
    thr: [0.9, 0.625, 0.3, 0.02],
  };
  let html = '';
  {
    html = renderToString(React.createElement(RocChart, { curves: [curve] }));
    assert(html.includes('data-testid="roc-chart"') && html.includes('aria-label="ROC 曲线"'), 'svg 根 + 无障碍标签');

    // 轴框：唯一 fill="none" 的 rect（其余 rect 无）
    const rects = (html.match(/<rect/g) || []).length;
    assert(rects === 1, '坐标轴框 rect 恰 1 个', `rect=${rects}`);
    assert(html.includes('fill="none" stroke="var(--border'), '轴框描边无边衬');

    // 网格线 12 条（6 刻度 × 横竖），外刻度线 12 条
    const dashed = (html.match(/stroke-dasharray="2,3"/g) || []).length;
    assert(dashed === 12, '弱化网格虚线 12 条', `dashed=${dashed}`);

    // 对角参考线（5,4 dasharray）+ 沿线旋转标注
    assert(html.includes('stroke-dasharray="5,4"'), '对角参考线');
    assert(html.includes('随机（AUC = 0.5）'), '对角线沿线标注');
    const rot = html.match(/rotate\((-\d+(\.\d+)?) /);
    assert(rot && Number(rot[1]) < 0 && Number(rot[1]) > -90, '对角标注旋转角为负锐角', rot?.[1]);

    // 曲线 path：面积闭合回基线
    const plotW = L.W - L.PAD_L - L.PAD_R - L.LEGEND_W;
    const plotH = L.H - L.PAD_T - L.PAD_B;
    assert(html.includes(`L${(L.PAD_L + plotW).toFixed(1)},${(L.PAD_T + plotH).toFixed(1)} L${L.PAD_L.toFixed(1)},${(L.PAD_T + plotH).toFixed(1)} Z`), 'AUC 面积闭合并回基线（x=1→x=0 @y轴底）');
    const curvePaths = (html.match(/stroke-width="2" fill="none"/g) || []).length;
    assert(curvePaths === 1, '曲线 path 1 条（对角线 dasharray 不计）', `paths=${curvePaths}`);

    // 轴标题
    assert(html.includes('1 − 特异度（FPR）') && html.includes('敏感度（TPR）'), '坐标轴标题');
  }

  console.log('── 最佳工作点 ──');
  {
    // Youden：跳过 j=0 后 j=1 (0, 0.8) 最大 → cy = PAD_T + (1-0.8)*plotH
    const plotH = L.H - L.PAD_T - L.PAD_B;
    const cy = (L.PAD_T + (1 - 0.8) * plotH).toFixed(1);
    const cx = (L.PAD_L + 0 * (L.W - L.PAD_L - L.PAD_R - L.LEGEND_W)).toFixed(1);
    const m = html.match(/<circle data-roc-best="true" cx="([\d.]+)" cy="([\d.]+)"/);
    assert(m && m[1] === cx && m[2] === cy, 'Youden 圆点在 (0, 0.8) 而非起点 (0,0)', m ? `(${m[1]},${m[2]}) vs (${cx},${cy})` : 'no circle');
    // React SSR 在「文本节点 + 表达式」相邻处插入 <!-- --> 分隔，故用正则而非整串匹配。
    assert(/最佳工作点 \(<!-- -->0\.00<!-- -->, <!-- -->0\.80/.test(html), '单曲线标注坐标数值');
    assert(html.includes('thr=0.625'), 'thr 数组接入标注');
  }
  {
    // 无 thr / thr 含 null（runJson sanitize 产物）→ 不崩、无 thr= 文本
    const noThr = { ...curve }; delete noThr.thr;
    const h2 = renderToString(React.createElement(RocChart, { curves: [noThr] }));
    assert(!h2.includes('thr='), '无 thr → 不渲染阈值文本');
    const nullThr = { ...curve, thr: [null, null, null, null] };
    const h3 = renderToString(React.createElement(RocChart, { curves: [nullThr] }));
    assert(!h3.includes('thr=') && h3.includes('最佳工作点'), 'thr 为 null（sanitize 产物）→ 优雅降级');
  }
  {
    // showBestPoint=false：无圆点、无数值
    const h4 = renderToString(React.createElement(RocChart, { curves: [curve], showBestPoint: false }));
    assert(!h4.includes('data-roc-best') && !h4.includes('最佳工作点'), 'showBestPoint=false 全部关闭');
  }

  console.log('── 图例位置（打磨核心）──');
  {
    const plotRight = L.PAD_L + (L.W - L.PAD_L - L.PAD_R - L.LEGEND_W);
    assert(html.includes(`translate(${plotRight + 16},`), `图例在绘图区右缘（x=${plotRight + 16}）外侧`, '不遮挡曲线');
    assert(html.includes('>决策树</text>') && /AUC <!-- -->0\.900/.test(html), '图例两行：标签 + AUC');
    // 图例 y 起点在绘图区顶部之下、且任何图例元素 x 都大于绘图区（旧版左上角重叠问题根因）
    const legendXs = [...html.matchAll(/translate\((\d+(?:\.\d+)?), (\d+)/g)].map((mm) => Number(mm[1]));
    assert(legendXs.every((v) => v > plotRight), '所有图例 translate 的 x 均在绘图区外');
  }

  console.log('── 多曲线配色与图例堆叠 ──');
  {
    const curves = [
      { ...curve, model: 'tree', label: '决策树' },
      { ...curve, model: 'forest', label: '随机森林', auc: 0.95 },
      { ...curve, model: 'knn', label: 'KNN', auc: 0.8 },
    ];
    const h = renderToString(React.createElement(RocChart, { curves }));
    assert(h.includes('--viz-series-1') && h.includes('--viz-series-2') && h.includes('--viz-series-3'), '配色按 --viz-series-N 循环');
    assert(h.includes('#5aa9ff') && h.includes('#ff7b72') && h.includes('#61c554'), 'fallback 十六进制同步内嵌');
    const lgX = L.PAD_L + (L.W - L.PAD_L - L.PAD_R - L.LEGEND_W) + 16;
    const ys = [...h.matchAll(new RegExp(`translate\\(${lgX}, (\\d+)`, 'g'))].map((mm) => Number(mm[1]));
    assert(ys.length === 3 && ys[1] - ys[0] === 34 && ys[2] - ys[1] === 34, '多曲线图例按 34px 行距堆叠', ys.join(','));
    assert(!h.includes('thr=') , '多曲线 → 不画工作点数值文本（避免打架）');
    const circles = (h.match(/data-roc-best="true"/g) || []).length;
    assert(circles === 3, '多曲线各画一个 Youden 圆点', `circles=${circles}`);
    const curvesPath = (h.match(/stroke-width="2" fill="none"/g) || []).length;
    assert(curvesPath === 3, '3 条曲线 path', `paths=${curvesPath}`);
  }

  console.log('── 脏数据守卫 ──');
  {
    const empty = renderToString(React.createElement(RocChart, { curves: [] }));
    assert(empty === '' || empty === '<!-- -->', '空曲线数组 → 不渲染', `"${empty}"`);

    const onePt = renderToString(React.createElement(RocChart, {
      curves: [{ model: 'x', label: 'x', fpr: [0], tpr: [0], auc: 0.5 }],
    }));
    assert(onePt === '' || onePt === '<!-- -->', '单点曲线（<2 点）丢弃 → 空', `"${onePt}"`);

    const ragged = renderToString(React.createElement(RocChart, {
      curves: [{ model: 'x', label: 'x', fpr: [0, 0.5, 1], tpr: [0, 1], auc: 0.75 }],
    }));
    assert(ragged.includes('data-testid="roc-chart"'), 'fpr/tpr 长度不齐 → 取公共前缀仍渲染');
    assert((ragged.match(/stroke-width="2" fill="none"/g) || []).length === 1, '长度不齐曲线只 1 条 path');

    const mixed = renderToString(React.createElement(RocChart, {
      curves: [
        { model: 'bad', label: 'bad', fpr: [0], tpr: [0], auc: 0.5 },
        curve,
      ],
    }));
    assert(mixed.includes('>决策树</text>') && !mixed.includes('>bad</text>'), '非法曲线剔除、合法曲线保留');
  }

  console.log('── 单调性 / 映射数值钉 ──');
  {
    // 手工钉：fpr=0.5 → x = PAD_L + 0.5*plotW；tpr=0.25 → y = PAD_T + 0.75*plotH
    const plotW = L.W - L.PAD_L - L.PAD_R - L.LEGEND_W;
    const plotH = L.H - L.PAD_T - L.PAD_B;
    const c = { model: 'm', label: 'm', fpr: [0, 0.5], tpr: [0, 0.25], auc: 0.6 };
    const h = renderToString(React.createElement(RocChart, { curves: [c] }));
    const xWant = (L.PAD_L + 0.5 * plotW).toFixed(1);
    const yWant = (L.PAD_T + 0.75 * plotH).toFixed(1);
    assert(h.includes(`L${xWant},`), `x 映射：fpr 0.5 → ${xWant}`);
    assert(h.includes(`,${yWant}`), `y 映射：tpr 0.25 → ${yWant}`);
  }
} finally {
  await vite.close();
}

console.log(`\n=== RocChart 单测: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
