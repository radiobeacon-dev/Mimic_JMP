// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ROC 曲线 SVG 组件（Phase 3 模型比较，纯展示、无状态，SSR 可测）。
//
// 打磨点（相对 ModelComparePanel 初版内联实现）：
//   · 实线坐标轴框 + 外刻度线，网格弱化（专业统计图惯例，JMP/R pROC 风格）
//   · 图例移到绘图区右侧外部，不再遮挡左上角曲线（初版最容易踩的问题）
//   · 对角参考线沿线旋转标注「随机（AUC = 0.5）」
//   · 每条曲线标注最佳工作点（Youden J = max(TPR − FPR)）——由曲线几何直接
//     导出，无需后端提供 threshold；仅单曲线时显示坐标数值
//   · 多曲线配色循环 var(--viz-series-N)（与项目其它图表一致）
//
// 可测性：无内部状态、无副作用；版式几何常量 ROC_LAYOUT 导出，SSR
// renderToString 可精确断言点位，见 spike/scripts/test_rocchart.mjs。

export interface RocCurve {
  /** 所属模型（二分类：每模型一条；多分类：OvR 宏平均） */
  model: string;
  label: string;
  fpr: number[];
  tpr: number[];
  auc: number;
  /**
   * 与 fpr/tpr 等长的分类阈值（sklearn roc_curve 第三返回值；多分类宏平均
   * 为各类阈值在公共 fpr 网格上插值后的均值，仅展示用近似口径）。可选。 */
  thr?: number[];
}

/** 版式几何（测试导入它来复算期望坐标，避免两套魔法数）。 */
export const ROC_LAYOUT = {
  W: 560, H: 380, PAD_L: 46, PAD_R: 12, PAD_T: 16, PAD_B: 44, LEGEND_W: 160,
} as const;

/** 曲线配色 fallback（--viz-series-N 未定义时兜底；与项目其他图表一致）。 */
const SERIES_FALLBACK = ['#5aa9ff', '#ff7b72', '#61c554', '#e5c07b', '#c678dd', '#56b6c2', '#d19a66', '#98c379', '#e06c75'];

interface RocChartProps {
  curves: RocCurve[];
  /** 是否标注各曲线最佳工作点（默认开） */
  showBestPoint?: boolean;
}

export default function RocChart({ curves, showBestPoint = true }: RocChartProps) {
  // 脏数据守卫：点数 <2 或 fpr/tpr 长度不一致时取公共前缀，<2 点整条丢弃。
  const valid = curves
    .filter((c) => Array.isArray(c.fpr) && Array.isArray(c.tpr))
    .map((c) => {
      const n = Math.min(c.fpr.length, c.tpr.length);
      return { ...c, fpr: c.fpr.slice(0, n), tpr: c.tpr.slice(0, n) };
    })
    .filter((c) => c.fpr.length >= 2);
  if (valid.length === 0) return null;

  const { W, H, PAD_L, PAD_R, PAD_T, PAD_B, LEGEND_W } = ROC_LAYOUT;
  const plotW = W - PAD_L - PAD_R - LEGEND_W;
  const plotH = H - PAD_T - PAD_B;
  const x = (v: number) => PAD_L + v * plotW;
  const y = (v: number) => PAD_T + (1 - v) * plotH;

  const ticks = [0, 0.2, 0.4, 0.6, 0.8, 1.0];

  // 每条曲线：path、AUC 阴影、配色、最佳工作点（Youden J）
  const paths = valid.map((c, i) => {
    const d = c.fpr.map((f, j) => `${j === 0 ? 'M' : 'L'}${x(f).toFixed(1)},${y(c.tpr[j]).toFixed(1)}`).join(' ');
    const color = `var(--viz-series-${(i % 9) + 1}, ${SERIES_FALLBACK[i % SERIES_FALLBACK.length]})`;
    const area = `${d} L${x(1).toFixed(1)},${y(0).toFixed(1)} L${x(0).toFixed(1)},${y(0).toFixed(1)} Z`;
    // 最佳工作点：Youden J = max(TPR − FPR)。跳过 j=0（sklearn 曲线起点恒为
    // (0,0)，对应阈值 +∞，不是可用工作点）。
    let bi = 0;
    let bj = -Infinity;
    for (let j = 1; j < c.fpr.length; j++) {
      const jj = c.tpr[j] - c.fpr[j];
      if (jj > bj) { bj = jj; bi = j; }
    }
    const thr = c.thr && c.thr.length > bi ? c.thr[bi] : null;
    return { d, area, color, c, best: { f: c.fpr[bi], t: c.tpr[bi], thr } };
  });

  const diagAngle = (-Math.atan2(plotH, plotW) * 180) / Math.PI;

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      style={{ width: '100%', maxWidth: W }}
      role="img"
      aria-label="ROC 曲线"
      data-testid="roc-chart"
    >
      {/* 弱化网格 */}
      {ticks.map((t) => (
        <g key={`g${t}`}>
          <line x1={x(t)} y1={PAD_T} x2={x(t)} y2={PAD_T + plotH} stroke="var(--border, #444)" strokeWidth={0.5} strokeDasharray="2,3" opacity={0.3} />
          <line x1={PAD_L} y1={y(t)} x2={PAD_L + plotW} y2={y(t)} stroke="var(--border, #444)" strokeWidth={0.5} strokeDasharray="2,3" opacity={0.3} />
        </g>
      ))}

      {/* 坐标轴框 + 外刻度 + 数值刻度 */}
      <rect x={PAD_L} y={PAD_T} width={plotW} height={plotH} fill="none" stroke="var(--border, #55627a)" strokeWidth={1} opacity={0.9} />
      {ticks.map((t) => (
        <g key={`t${t}`}>
          <line x1={x(t)} y1={PAD_T + plotH} x2={x(t)} y2={PAD_T + plotH + 4} stroke="var(--border, #7f8fa8)" strokeWidth={1} />
          <line x1={PAD_L - 4} y1={y(t)} x2={PAD_L} y2={y(t)} stroke="var(--border, #7f8fa8)" strokeWidth={1} />
          <text x={x(t)} y={PAD_T + plotH + 15} fontSize={9} fill="#8fa0b8" textAnchor="middle">{t.toFixed(1)}</text>
          <text x={PAD_L - 7} y={y(t) + 3} fontSize={9} fill="#8fa0b8" textAnchor="end">{t.toFixed(1)}</text>
        </g>
      ))}

      {/* 对角参考线（随机分类器）+ 沿线标注 */}
      <path d={`M${x(0)},${y(0)} L${x(1)},${y(1)}`} stroke="#8fa0b8" strokeDasharray="5,4" fill="none" strokeWidth={1} opacity={0.8} />
      <text
        x={x(0.66)}
        y={y(0.66) + 14}
        fontSize={9}
        fill="#8fa0b8"
        opacity={0.9}
        textAnchor="middle"
        transform={`rotate(${diagAngle.toFixed(1)} ${x(0.66)} ${y(0.66) + 14})`}
      >
        随机（AUC = 0.5）
      </text>

      {/* AUC 阴影（半透明） */}
      {paths.map((p, i) => (
        <path key={`a${i}`} d={p.area} fill={p.color} opacity={0.07} stroke="none" />
      ))}
      {/* 曲线 */}
      {paths.map((p, i) => (
        <path key={`c${i}`} d={p.d} stroke={p.color} strokeWidth={2} fill="none" />
      ))}
      {/* 最佳工作点（Youden J = max(TPR − FPR)） */}
      {showBestPoint && paths.map((p, i) => (
        <circle
          key={`b${i}`}
          data-roc-best
          cx={x(p.best.f).toFixed(1)}
          cy={y(p.best.t).toFixed(1)}
          r={3.2}
          fill={p.color}
          stroke="#0f141c"
          strokeWidth={1.2}
        />
      ))}
      {/* 单曲线时给出最佳工作点坐标（含阈值，多曲线时只画点避免文字打架） */}
      {showBestPoint && paths.length === 1 && (
        <text
          x={x(paths[0].best.f) + 7}
          y={y(paths[0].best.t) - 7}
          fontSize={9.5}
          fill={paths[0].color}
        >
          最佳工作点 ({paths[0].best.f.toFixed(2)}, {paths[0].best.t.toFixed(2)})
          {paths[0].best.thr != null && Number.isFinite(paths[0].best.thr)
            ? ` · thr=${paths[0].best.thr.toFixed(3)}` : ''}
        </text>
      )}

      {/* 坐标轴标题 */}
      <text x={PAD_L + plotW / 2} y={H - 8} fontSize={10} fill="#8fa0b8" textAnchor="middle">1 − 特异度（FPR）</text>
      <text x={13} y={PAD_T + plotH / 2} fontSize={10} fill="#8fa0b8" textAnchor="middle" transform={`rotate(-90 13 ${PAD_T + plotH / 2})`}>敏感度（TPR）</text>

      {/* 图例：绘图区右侧外部（不遮挡曲线） */}
      <g data-testid="roc-legend">
        {paths.map((p, i) => (
          <g key={`l${i}`} transform={`translate(${PAD_L + plotW + 16}, ${PAD_T + 10 + i * 34})`}>
            <line x1={0} y1={0} x2={20} y2={0} stroke={p.color} strokeWidth={2.5} />
            <text x={26} y={3.5} fontSize={10.5} fill="#c9d5e8">{p.c.label}</text>
            <text x={26} y={17} fontSize={9.5} fill="#8fa0b8">AUC {p.c.auc.toFixed(3)}</text>
          </g>
        ))}
      </g>
    </svg>
  );
}
