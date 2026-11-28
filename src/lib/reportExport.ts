// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 导出交互式 HTML 报告 —— 无需装本软件即可查看筛选结果（Phase 1 验收项）。
//
// 设计（对齐 Phase 0 架构红线 + 导出验收要求）：
//   · **零网络、零外部库**：所有数据内联为 JSON，图表预渲染为 SVG，
//     筛选逻辑用原生 JS。报告在无网环境打开也能完整工作。
//   · **框选筛选**：散点图上用鼠标拖拽矩形，原生 JS 按坐标过滤行 →
//     高亮命中点 + 更新统计表（命中数 / Distribution / 相关矩阵）。
//   · **自包含**：单文件，内联 <style> + <script>，无任何 <link>/<script src>。
//   · **统计随 selection 联动**：与 App 内 stats.ts 同语义（命中子集重算）。
//
// 本文件为纯逻辑（无 DOM / 无浏览器 API），可被 Node 单测覆盖。
// 不使用 enum / namespace / 参数属性 / private，可被 Node 22 类型擦除直接执行。

import { type SelectionSnapshot } from './selection.ts';

// ---------------------------------------------------------------------------
// 报告输入状态
// ---------------------------------------------------------------------------

export interface ReportDataRow {
  [key: string]: number | string | null;
}

export interface ReportStats {
  /** 单列描述统计（mean / sd / q1 / median / q3 / min / max / n） */
  describe: { column: string; label: string; mean: number | null; sd: number | null; q1: number | null; median: number | null; q3: number | null; min: number | null; max: number | null; n: number }[];
  /** 单因素 ANOVA（F 统计量 + 自由度） */
  anova: { y: string; x: string; f: number | null; df1: number; df2: number } | null;
  /** Pearson 相关矩阵 */
  corr: { columns: string[]; matrix: (number | null)[][] } | null;
}

export interface ReportState {
  title: string;
  /** 散点图 X / Y 字段名 + 标签 */
  x: { field: string; label: string; domain: [number, number] };
  y: { field: string; label: string; domain: [number, number] };
  /** 全量数据行 */
  rows: ReportDataRow[];
  /** 当前 selection 快照（初始高亮 / 谓词展示） */
  selection: SelectionSnapshot;
  /** 预计算统计（全量） */
  stats: ReportStats;
  /** 报告生成时间（ISO） */
  createdAt: string;
}

// ---------------------------------------------------------------------------
// 统计计算（命中子集重算用，纯 JS，无 DuckDB —— 报告必须离线自包含）
// ---------------------------------------------------------------------------

/** 计算单列描述统计。 */
function describeColumn(rows: ReportDataRow[], field: string): ReportStats['describe'][number] {
  const vals: number[] = [];
  for (const r of rows) {
    const v = r[field];
    if (typeof v === 'number' && Number.isFinite(v)) vals.push(v);
  }
  if (vals.length === 0) {
    return { column: field, label: field, mean: null, sd: null, q1: null, median: null, q3: null, min: null, max: null, n: 0 };
  }
  const sorted = [...vals].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = vals.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(vals.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1)) : null;
  const q = (p: number) => {
    const idx = (n - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  };
  return {
    column: field, label: field,
    mean, sd, q1: q(0.25), median: q(0.5), q3: q(0.75),
    min: sorted[0], max: sorted[n - 1], n,
  };
}

/** 单因素 ANOVA：x 分组列 → y 响应列。返回 F / df1 / df2。 */
function anova(rows: ReportDataRow[], yField: string, xField: string): ReportStats['anova'] {
  const groups = new Map<string, number[]>();
  for (const r of rows) {
    const y = r[yField];
    const x = r[xField];
    if (typeof y === 'number' && x !== null && x !== undefined) {
      const k = String(x);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(y);
    }
  }
  const gArr = [...groups.entries()].filter(([, ys]) => ys.length > 0);
  const k = gArr.length;
  if (k < 2) return null;
  const N = gArr.reduce((a, [, ys]) => a + ys.length, 0);
  const grand = gArr.reduce((a, [, ys]) => a + ys.reduce((x, b) => x + b, 0), 0) / N;
  let ssBetween = 0;
  let ssWithin = 0;
  for (const [, ys] of gArr) {
    const gm = ys.reduce((a, b) => a + b, 0) / ys.length;
    ssBetween += ys.length * (gm - grand) * (gm - grand);
    for (const v of ys) ssWithin += (v - gm) * (v - gm);
  }
  const df1 = k - 1;
  const df2 = N - k;
  if (df1 <= 0 || df2 <= 0) return null;
  const ms1 = ssBetween / df1;
  const ms2 = ssWithin / df2;
  if (ms2 <= 0) return null;
  return { y: yField, x: xField, f: ms1 / ms2, df1, df2 };
}

/** Pearson 相关矩阵。 */
function corrMatrix(rows: ReportDataRow[], fields: string[]): ReportStats['corr'] {
  const size = fields.length;
  const matrix: (number | null)[][] = Array.from({ length: size }, () => Array(size).fill(null));
  for (let i = 0; i < size; i++) {
    matrix[i][i] = 1;
    for (let j = i + 1; j < size; j++) {
      const pairs: [number, number][] = [];
      for (const r of rows) {
        const a = r[fields[i]];
        const b = r[fields[j]];
        if (typeof a === 'number' && typeof b === 'number') pairs.push([a, b]);
      }
      if (pairs.length < 2) { matrix[i][j] = null; matrix[j][i] = null; continue; }
      const n = pairs.length;
      const mx = pairs.reduce((a, p) => a + p[0], 0) / n;
      const my = pairs.reduce((a, p) => a + p[1], 0) / n;
      let sxy = 0, sxx = 0, syy = 0;
      for (const [a, b] of pairs) {
        sxy += (a - mx) * (b - my);
        sxx += (a - mx) * (a - mx);
        syy += (b - my) * (b - my);
      }
      if (sxx <= 0 || syy <= 0) { matrix[i][j] = null; matrix[j][i] = null; continue; }
      const c = sxy / Math.sqrt(sxx * syy);
      matrix[i][j] = c;
      matrix[j][i] = c;
    }
  }
  return { columns: fields, matrix };
}

/** 重算命中子集的统计（报告内脚本用，导出到 HTML 的 JS 里）。 */
export function computeStatsForRows(rows: ReportDataRow[], fields: string[], yField: string, xField: string): ReportStats {
  return {
    describe: fields.map((f) => describeColumn(rows, f)),
    anova: anova(rows, yField, xField),
    corr: corrMatrix(rows, fields),
  };
}

// ---------------------------------------------------------------------------
// SVG 预渲染（散点图 + 直方图）
// ---------------------------------------------------------------------------

const SVG_W = 520;
const SVG_H = 360;
const PAD = 46;

/** 预渲染散点图 SVG（内联，含数据点）。返回 { svg, map 函数名 }。 */
function renderScatterSvg(state: ReportState): string {
  const { x, y, rows } = state;
  const [xMin, xMax] = x.domain;
  const [yMin, yMax] = y.domain;
  const pw = SVG_W - 2 * PAD;
  const ph = SVG_H - 2 * PAD;
  const px = (v: number) => PAD + ((v - xMin) / (xMax - xMin)) * pw;
  const py = (v: number) => PAD + (1 - (v - yMin) / (yMax - yMin)) * ph;

  const pts = rows.map((r, i) => {
    const xv = Number(r[x.field]);
    const yv = Number(r[y.field]);
    if (!Number.isFinite(xv) || !Number.isFinite(yv)) return '';
    const cx = px(xv);
    const cy = py(yv);
    return `<circle data-idx="${i}" data-vx="${xv.toFixed(4)}" data-vy="${yv.toFixed(4)}" data-x="${cx.toFixed(2)}" data-y="${cy.toFixed(2)}" cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="3" class="pt"/>`;
  }).join('');

  return `<svg id="scatter" viewBox="0 0 ${SVG_W} ${SVG_H}" width="100%" height="auto" xmlns="http://www.w3.org/2000/svg">
  <line x1="${PAD}" y1="${SVG_H - PAD}" x2="${SVG_W - PAD}" y2="${SVG_H - PAD}" class="axis"/>
  <line x1="${PAD}" y1="${PAD}" x2="${PAD}" y2="${SVG_H - PAD}" class="axis"/>
  <text id="xmin_lbl" x="${PAD}" y="${SVG_H - PAD + 16}" class="tick">${xMin}</text>
  <text id="xmax_lbl" x="${SVG_W - PAD}" y="${SVG_H - PAD + 16}" class="tick" text-anchor="end">${xMax}</text>
  <text id="ymin_lbl" x="${PAD - 10}" y="${SVG_H - PAD}" class="tick" text-anchor="end">${yMin}</text>
  <text id="ymax_lbl" x="${PAD - 10}" y="${PAD}" class="tick" text-anchor="end">${yMax}</text>
  <text id="xlabel_txt" x="${SVG_W / 2}" y="${SVG_H - 8}" class="axlabel" text-anchor="middle" data-i18n="xlabel">${x.label}</text>
  <text id="ylabel_txt" x="18" y="${SVG_H / 2}" class="axlabel" text-anchor="middle" transform="rotate(-90 18 ${SVG_H / 2})" data-i18n="ylabel">${y.label}</text>
  <g id="pts">${pts}</g>
  <rect id="brushbox" class="brushbox" x="0" y="0" width="0" height="0" style="display:none"/>
  <rect id="xaxis_drag" class="axis-drag" x="${PAD}" y="${SVG_H - PAD}" width="${SVG_W - 2 * PAD}" height="14" data-axis="x"/>
  <rect id="yaxis_drag" class="axis-drag" x="${PAD - 14}" y="${PAD}" width="14" height="${SVG_H - 2 * PAD}" data-axis="y"/>
</svg>`;
}

/** 预渲染直方图 SVG（X 字段分箱计数）—— 双层柱：全量淡色底层 + 选中深色顶层（JMP 画法）。
 *  初始顶层全 0；框选时 JS 用命中行重算顶层高度。柱子带 data-bin 便于 JS 定位。 */
function renderHistSvg(state: ReportState, bins: number, field: string, label: string): string {
  const { rows, x } = state;
  const [xMin, xMax] = x.domain;
  const pw = SVG_W - 2 * PAD;
  const ph = SVG_H - 2 * PAD;
  const vals = rows.map((r) => Number(r[field])).filter(Number.isFinite);
  if (vals.length === 0) return '<p class="hint">无数据</p>';
  const counts = new Array(bins).fill(0);
  for (const v of vals) {
    const idx = Math.min(bins - 1, Math.max(0, Math.floor(((v - xMin) / (xMax - xMin)) * bins)));
    counts[idx]++;
  }
  const maxC = Math.max(...counts, 1);
  const bw = pw / bins;
  // 底层全量柱 + 顶层选中柱（初始 height=0，窄 60% 居中，框选时 JS 更新）
  const bars = counts.map((c, i) => {
    const h = (c / maxC) * ph;
    const bx = PAD + i * bw;
    const cx = bx + bw / 2;
    const hitW = bw * 0.6;
    return `<rect data-bin="${i}" data-cx="${cx.toFixed(2)}" data-max="${maxC}" x="${bx + 1}" y="${SVG_H - PAD - h}" width="${bw - 2}" height="${h}" class="bar"/>` +
           `<rect data-bin="${i}" data-cx="${cx.toFixed(2)}" data-max="${maxC}" x="${cx - hitW / 2}" y="${SVG_H - PAD}" width="${hitW}" height="0" class="bar-hit"/>`;
  }).join('');
  return `<svg id="hist" viewBox="0 0 ${SVG_W} ${SVG_H}" width="100%" height="auto" xmlns="http://www.w3.org/2000/svg">
  <line x1="${PAD}" y1="${SVG_H - PAD}" x2="${SVG_W - PAD}" y2="${SVG_H - PAD}" class="axis"/>
  <text x="${SVG_W / 2}" y="${SVG_H - 8}" class="axlabel" text-anchor="middle">${label}</text>
  <text x="${PAD}" y="${SVG_H - PAD + 16}" class="tick">${xMin}</text>
  <text x="${SVG_W - PAD}" y="${SVG_H - PAD + 16}" class="tick" text-anchor="end">${xMax}</text>
  <g class="bars">${bars}</g>
</svg>`;
}

// ---------------------------------------------------------------------------
// 统计表渲染
// ---------------------------------------------------------------------------

function fmtNum(v: number | null, digits = 3): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

function renderAnovaTable(anova: ReportStats['anova'], lang: Lang = 'zh'): string {
  const t = I18N[lang];
  if (!anova) return `<p class="hint">${t.anovaNoGroups}</p>`;
  return `<table class="stats"><tbody>
    <tr><td>${t.anovaY}</td><td>${anova.y}</td></tr>
    <tr><td>${t.anovaX}</td><td>${anova.x}</td></tr>
    <tr><td>${t.anovaF}</td><td>${fmtNum(anova.f, 4)}</td></tr>
    <tr><td>${t.anovaDf}</td><td>${anova.df1} / ${anova.df2}</td></tr>
  </tbody></table>`;
}

/** Distribution 统计量表 —— 多行格式：每个变量一块，统计量竖排（JMP 风格）。
 *  服务端预渲染初始表 + 客户端 JS 框选时覆盖（两者用同一格式）。 */
function renderDistributionTable(stats: ReportStats, lang: Lang = 'zh'): string {
  const sn = I18N[lang].statNames;
  const keys: { k: string; label: string; get: (d: ReportStats['describe'][number]) => string }[] = [
    { k: 'n', label: sn.n, get: (d) => String(d.n) },
    { k: 'mean', label: sn.mean, get: (d) => fmtNum(d.mean) },
    { k: 'sd', label: sn.sd, get: (d) => fmtNum(d.sd) },
    { k: 'min', label: sn.min, get: (d) => fmtNum(d.min) },
    { k: 'q1', label: sn.q1, get: (d) => fmtNum(d.q1) },
    { k: 'median', label: sn.median, get: (d) => fmtNum(d.median) },
    { k: 'q3', label: sn.q3, get: (d) => fmtNum(d.q3) },
    { k: 'max', label: sn.max, get: (d) => fmtNum(d.max) },
  ];
  let html = `<table class="stats dist-table"><thead><tr><th>${I18N[lang].statLabel}</th>`;
  for (const d of stats.describe) html += `<th>${d.label}</th>`;
  html += '</tr></thead><tbody>';
  for (const key of keys) {
    html += `<tr><td class="stat-label">${key.label}</td>`;
    for (const d of stats.describe) html += `<td>${key.get(d)}</td>`;
    html += '</tr>';
  }
  html += '</tbody></table>';
  return html;
}

function renderCorrTable(corr: ReportStats['corr'], lang: Lang = 'zh'): string {
  if (!corr) return `<p class="hint">${I18N[lang].noCorr}</p>`;
  let html = '<table class="stats"><thead><tr><th></th>';
  for (const c of corr.columns) html += `<th>${c}</th>`;
  html += '</tr></thead><tbody>';
  corr.matrix.forEach((row, i) => {
    html += `<tr><td>${corr.columns[i]}</td>`;
    row.forEach((v, j) => { html += `<td class="${i === j ? 'diag' : ''}">${i === j ? '1' : fmtNum(v)}</td>`; });
    html += '</tr>';
  });
  html += '</tbody></table>';
  return html;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/** 报告 UI 文案字典（中 / 英）——服务端渲染默认中文，客户端可切换。 */
const I18N = {
  zh: {
    subtitle: (t: string, n: number) => `生成时间 ${t} · 数据 ${n} 行 · 交互式筛选（无需安装任何软件）`,
    hits: '命中',
    hitsUnit: '行命中',
    clear: '清空筛选',
    hintDrag: '在散点图上按住拖拽出矩形即可筛选',
    hintAxis: '拖动坐标轴可平移范围，滚轮可缩放',
    resetZoom: '重置范围',
    lang: 'EN',
    scatterTitle: (x: string, y: string) => `散点图 · ${x} × ${y}（框选联动）`,
    histTitle: (x: string) => `直方图 · ${x} 分布`,
    distTitle: 'Distribution（随筛选重算）',
    anovaTitle: '单因素 ANOVA',
    corrTitle: '相关矩阵（Pearson）',
    statLabel: '统计量',
    anovaY: '响应 Y', anovaX: '分组 X', anovaF: 'F 统计量', anovaDf: 'df 分子 / 分母',
    anovaNoGroups: '分组数 &lt; 2，无法做单因素 ANOVA',
    noData: '无数据',
    noCorr: '无相关矩阵',
    count: '计数',
    statNames: {
      n: 'N', mean: 'Mean（均值）', sd: 'SD（标准差）', min: 'Min（最小值）',
      q1: 'Q1（下四分位）', median: 'Median（中位数）', q3: 'Q3（上四分位）', max: 'Max（最大值）',
    },
  },
  en: {
    subtitle: (t: string, n: number) => `Generated ${t} · ${n} rows · interactive filtering (no install needed)`,
    hits: 'Hits',
    hitsUnit: 'rows',
    clear: 'Clear selection',
    hintDrag: 'Drag a rectangle on the scatter to select',
    hintAxis: 'Drag an axis to pan, scroll to zoom',
    resetZoom: 'Reset range',
    lang: '中文',
    scatterTitle: (x: string, y: string) => `Scatter · ${x} × ${y} (brush linked)`,
    histTitle: (x: string) => `Histogram · ${x} distribution`,
    distTitle: 'Distribution (recomputed on selection)',
    anovaTitle: 'One-way ANOVA',
    corrTitle: 'Correlation matrix (Pearson)',
    statLabel: 'Statistic',
    anovaY: 'Response Y', anovaX: 'Group X', anovaF: 'F statistic', anovaDf: 'df numerator / denominator',
    anovaNoGroups: 'fewer than 2 groups — cannot run one-way ANOVA',
    noData: 'No data',
    noCorr: 'No correlation matrix',
    count: 'count',
    statNames: {
      n: 'N', mean: 'Mean', sd: 'Std Dev', min: 'Min',
      q1: 'Q1', median: 'Median', q3: 'Q3', max: 'Max',
    },
  },
} as const;

type Lang = 'zh' | 'en';

/** 客户端可序列化的 i18n 字典（无函数，供内联脚本 JSON.stringify 注入）。 */
const I18N_CLIENT = {
  zh: {
    subtitle: `生成时间 {time} · 数据 {n} 行 · 交互式筛选（无需安装任何软件）`,
    hits: '命中', hitsUnit: '行命中', clear: '清空筛选', resetZoom: '重置范围',
    lang: 'EN', hintDrag: '在散点图上按住拖拽出矩形即可筛选', hintAxis: '拖动坐标轴可平移，滚轮可缩放',
    scatterTitle: `散点图 · {x} × {y}（框选联动）`, histTitle: `直方图 · {x} 分布`,
    distTitle: 'Distribution（随筛选重算）', anovaTitle: '单因素 ANOVA', corrTitle: '相关矩阵（Pearson）',
    statLabel: '统计量', statNames: { n: 'N', mean: 'Mean（均值）', sd: 'SD（标准差）', min: 'Min（最小值）', q1: 'Q1（下四分位）', median: 'Median（中位数）', q3: 'Q3（上四分位）', max: 'Max（最大值）' },
    xLabel: '温度', yLabel: '良率',
  },
  en: {
    subtitle: `Generated {time} · {n} rows · interactive filtering (no install needed)`,
    hits: 'Hits', hitsUnit: 'rows', clear: 'Clear selection', resetZoom: 'Reset range',
    lang: '中文', hintDrag: 'Drag a rectangle on the scatter to select', hintAxis: 'Drag an axis to pan, scroll to zoom',
    scatterTitle: `Scatter · {x} × {y} (brush linked)`, histTitle: `Histogram · {x} distribution`,
    distTitle: 'Distribution (recomputed on selection)', anovaTitle: 'One-way ANOVA', corrTitle: 'Correlation matrix (Pearson)',
    statLabel: 'Statistic', statNames: { n: 'N', mean: 'Mean', sd: 'Std Dev', min: 'Min', q1: 'Q1', median: 'Median', q3: 'Q3', max: 'Max' },
    xLabel: 'Temperature', yLabel: 'Yield',
  },
} as const;

/**
 * 构建自包含交互式 HTML 报告字符串。
 * 数据内联为 JSON、图表预渲染为 SVG、筛选用原生 JS（零网络、零外部库）。
 */
export function buildReportHtml(state: ReportState): string {
  const { title, x, y, rows, stats } = state;
  const dataJson = JSON.stringify(rows);
  const statsJson = JSON.stringify(stats);
  const xDomain = JSON.stringify(x.domain);
  const yDomain = JSON.stringify(y.domain);
  const scatterSvg = renderScatterSvg(state);
  const histSvg = renderHistSvg(state, 24, x.field, x.label);
  const t = I18N.zh;

  // 内联筛选脚本：鼠标拖拽矩形 → 过滤行 → 高亮 + 重算统计表。
  const script = `
<script>
(function(){
  var svg = document.getElementById('scatter');
  var pts = Array.prototype.slice.call(svg.querySelectorAll('.pt'));
  var brushbox = document.getElementById('brushbox');
  var rows = ${dataJson};
  var statsAll = ${statsJson};
  var xDomain = ${xDomain};
  var yDomain = ${yDomain};
  var xField = ${JSON.stringify(x.field)};
  var yField = ${JSON.stringify(y.field)};
  var hitCountEl = document.getElementById('hitcount');
  var statsBody = document.getElementById('statstab');
  var dragStart = null;
  // 直方图顶层柱（.bar-hit，框选时按命中行重算高度）
  var histEl = document.getElementById('hist');
  var barHits = histEl ? Array.prototype.slice.call(histEl.querySelectorAll('.bar-hit')) : [];
  var HIST_BINS = barHits.length;

  // ---- i18n 运行时切换 + 轴拖拽/滚轮重绘（JMP 画法）----
  var LANG = 'zh';
  var I18N_JS = ${JSON.stringify(I18N_CLIENT)};
  var curXDomain = ${xDomain};
  var curYDomain = ${yDomain};
  var ORIG_X = ${xDomain}, ORIG_Y = ${yDomain};
  var SVGW = ${SVG_W}, SVGH = ${SVG_H}, PADO = ${PAD};

  function t(k){ var d = I18N_JS[LANG]; return d[k] !== undefined ? d[k] : I18N_JS.zh[k]; }
  function setLang(l){
    LANG = l;
    var nodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < nodes.length; i++){
      var k = nodes[i].getAttribute('data-i18n');
      var val = I18N_JS[l][k];
      if (typeof val === 'string' && val.indexOf('{x}') >= 0) val = val.replace('{x}', xField);
      if (typeof val === 'string' && val.indexOf('{y}') >= 0) val = val.replace('{y}', yField);
      if (val) nodes[i].textContent = val;
    }
    document.getElementById('langbtn').textContent = I18N_JS[l].lang;
    document.documentElement.lang = l === 'zh' ? 'zh-CN' : 'en';
  }

  // 按当前域重绘点 + 轴刻度（轴拖拽/滚轮/重置后调用）
  function redrawScatter(){
    var xd = curXDomain, yd = curYDomain;
    var pw = SVGW - 2*PADO, ph = SVGH - 2*PADO;
    pts.forEach(function(p){
      var vx = parseFloat(p.getAttribute('data-vx'));
      var vy = parseFloat(p.getAttribute('data-vy'));
      if (!isFinite(vx) || !isFinite(vy)) return;
      var cx = PADO + ((vx - xd[0])/(xd[1]-xd[0]))*pw;
      var cy = PADO + (1-(vy - yd[0])/(yd[1]-yd[0]))*ph;
      p.setAttribute('cx', cx.toFixed(2)); p.setAttribute('cy', cy.toFixed(2));
      p.setAttribute('data-x', cx.toFixed(2)); p.setAttribute('data-y', cy.toFixed(2));
    });
    document.getElementById('xmin_lbl').textContent = xd[0].toFixed(1);
    document.getElementById('xmax_lbl').textContent = xd[1].toFixed(1);
    document.getElementById('ymin_lbl').textContent = yd[0].toFixed(1);
    document.getElementById('ymax_lbl').textContent = yd[1].toFixed(1);
    // 重绘直方图（按新 X 域全量重分箱）
    if (HIST_BINS > 0) {
      var ph2 = SVGH - 2*PADO, pw2 = SVGW - 2*PADO;
      var bins = new Array(HIST_BINS).fill(0);
      rows.forEach(function(r){
        var v = Number(r[xField]);
        if (isFinite(v)) {
          var idx = Math.min(HIST_BINS-1, Math.max(0, Math.floor(((v-xd[0])/(xd[1]-xd[0]))*HIST_BINS)));
          bins[idx]++;
        }
      });
      var maxC = Math.max.apply(null, bins, 1);
      var baseBars = histEl.querySelectorAll('.bar');
      for (var i = 0; i < baseBars.length; i++){
        var h = (bins[i]/maxC)*ph2;
        baseBars[i].setAttribute('height', h.toFixed(1));
        baseBars[i].setAttribute('y', (SVGH - PADO - h).toFixed(1));
        baseBars[i].setAttribute('data-max', String(maxC));
      }
      for (var i = 0; i < barHits.length; i++){
        var h = maxC>0 ? (bins[i]/maxC)*ph2 : 0;
        barHits[i].setAttribute('height', h.toFixed(1));
        barHits[i].setAttribute('y', (SVGH - PADO - h).toFixed(1));
      }
    }
  }

  function statsToRows(st) {
    var labels = st.describe.map(function(d){ return d.label; });
    // 多行竖排：每个统计量一行（与服务端预渲染 renderDistributionTable 同格式）
    var keys = [
      { k:'n',      label:'N' },
      { k:'mean',   label:'Mean（均值）' },
      { k:'sd',     label:'SD（标准差）' },
      { k:'min',    label:'Min（最小值）' },
      { k:'q1',     label:'Q1（下四分位）' },
      { k:'median', label:'Median（中位数）' },
      { k:'q3',     label:'Q3（上四分位）' },
      { k:'max',    label:'Max（最大值）' }
    ];
    var html = '<table class="stats dist-table"><thead><tr><th>统计量</th>';
    labels.forEach(function(l){ html += '<th>' + l + '</th>'; });
    html += '</tr></thead><tbody>';
    keys.forEach(function(kd){
      html += '<tr><td class="stat-label">' + kd.label + '</td>';
      st.describe.forEach(function(d){
        var v = d[kd.k];
        html += '<td>' + (v===null||v===undefined?'—':(typeof v==='number'?(Number.isInteger(v)?v:v.toFixed(3)):v)) + '</td>';
      });
      html += '</tr>';
    });
    html += '</tbody></table>';
    return html;
  }

  function updateHistogram(hitRows) {
    if (HIST_BINS === 0) return;
    // 用 data-max 找到与底层柱同 Y 轴刻度的 bin 0，读一次 maxC
    var sampleBase = histEl.querySelector('.bar[data-bin="0"]');
    var maxC = sampleBase ? parseFloat(sampleBase.getAttribute('data-max')) : 1;
    var pw = ${SVG_W} - 2 * ${PAD};
    var ph = ${SVG_H} - 2 * ${PAD};
    var bins = new Array(HIST_BINS).fill(0);
    var [xMin, xMax] = ${JSON.stringify(x.domain)};
    for (var i = 0; i < hitRows.length; i++) {
      var v = Number(hitRows[i][${JSON.stringify(x.field)}]);
      if (isFinite(v)) {
        var idx = Math.min(HIST_BINS - 1, Math.max(0, Math.floor(((v - xMin) / (xMax - xMin)) * HIST_BINS)));
        bins[idx]++;
      }
    }
    barHits.forEach(function(rect, i) {
      var h = maxC > 0 ? (bins[i] / maxC) * ph : 0;
      rect.setAttribute('height', h.toFixed(1));
      rect.setAttribute('y', (${SVG_H} - ${PAD} - h).toFixed(1));
    });
  }

  function resetHistogram() {
    barHits.forEach(function(rect) {
      rect.setAttribute('height', '0');
      rect.setAttribute('y', (${SVG_H} - ${PAD}).toFixed(1));
    });
  }

  function applySelection(x1,y1,x2,y2) {
    var hit = 0;
    pts.forEach(function(p){
      var cx = parseFloat(p.getAttribute('data-x'));
      var cy = parseFloat(p.getAttribute('data-y'));
      var inside = cx >= Math.min(x1,x2) && cx <= Math.max(x1,x2) &&
                   cy >= Math.min(y1,y2) && cy <= Math.max(y1,y2);
      p.classList.toggle('hit', inside);
      if (inside) hit++;
    });
    // 按命中行重算统计（用原始数据坐标反查）
    var hitRows = [];
    pts.forEach(function(p, i){
      if (p.classList.contains('hit')) hitRows.push(rows[i]);
    });
    hitCountEl.textContent = hit + ' / ' + rows.length + ' 行命中';
    updateHistogram(hitRows);
    if (hitRows.length > 0) {
      var st = computeStats(hitRows);
      statsBody.innerHTML = statsToRows(st);
    } else {
      statsBody.innerHTML = statsToRows(statsAll);
    }
  }

  function computeStats(rs) {
    var fields = statsAll.describe.map(function(d){ return d.column; });
    var d = fields.map(function(f){
      var vals = rs.map(function(r){ return typeof r[f]==='number' ? r[f] : null; }).filter(function(v){ return v!==null && isFinite(v); });
      if (vals.length===0) return { column:f,label:f,mean:null,sd:null,q1:null,median:null,q3:null,min:null,max:null,n:0 };
      var sorted = vals.slice().sort(function(a,b){ return a-b; });
      var n = sorted.length, mean = vals.reduce(function(a,b){ return a+b; },0)/n;
      var sd = n>1 ? Math.sqrt(vals.reduce(function(a,b){ return a+(b-mean)*(b-mean); },0)/(n-1)) : null;
      var q = function(p){ var idx=(n-1)*p, lo=Math.floor(idx), hi=Math.ceil(idx); return lo===hi?sorted[lo]:sorted[lo]+(sorted[hi]-sorted[lo])*(idx-lo); };
      return { column:f,label:f,mean:mean,sd:sd,q1:q(0.25),median:q(0.5),q3:q(0.75),min:sorted[0],max:sorted[n-1],n:n };
    });
    return { describe:d, anova:statsAll.anova, corr:statsAll.corr };
  }

  // 框选交互
  svg.addEventListener('mousedown', function(e){
    var rect = svg.getBoundingClientRect();
    dragStart = { x:(e.clientX-rect.left)/rect.width*${SVG_W}, y:(e.clientY-rect.top)/rect.height*${SVG_H} };
    brushbox.style.display='block';
    brushbox.setAttribute('x', dragStart.x); brushbox.setAttribute('y', dragStart.y);
    brushbox.setAttribute('width', 0); brushbox.setAttribute('height', 0);
  });
  svg.addEventListener('mousemove', function(e){
    if(!dragStart) return;
    var rect = svg.getBoundingClientRect();
    var cx=(e.clientX-rect.left)/rect.width*${SVG_W}, cy=(e.clientY-rect.top)/rect.height*${SVG_H};
    brushbox.setAttribute('x', Math.min(dragStart.x,cx));
    brushbox.setAttribute('y', Math.min(dragStart.y,cy));
    brushbox.setAttribute('width', Math.abs(cx-dragStart.x));
    brushbox.setAttribute('height', Math.abs(cy-dragStart.y));
  });
  svg.addEventListener('mouseup', function(e){
    if(!dragStart) return;
    var rect = svg.getBoundingClientRect();
    var cx=(e.clientX-rect.left)/rect.width*${SVG_W}, cy=(e.clientY-rect.top)/rect.height*${SVG_H};
    brushbox.style.display='none';
    applySelection(dragStart.x, dragStart.y, cx, cy);
    dragStart = null;
  });
  // 清空筛选按钮
  var clearBtn = document.getElementById('clearbtn');
  clearBtn.addEventListener('click', function(){
    pts.forEach(function(p){ p.classList.remove('hit'); });
    hitCountEl.textContent = rows.length + ' / ' + rows.length + ' ' + t('hitsUnit');
    resetHistogram();
    statsBody.innerHTML = statsToRows(statsAll);
  });

  // 重置范围按钮
  var resetBtn = document.getElementById('resetbtn');
  if (resetBtn) resetBtn.addEventListener('click', function(){
    curXDomain = [ORIG_X[0], ORIG_X[1]];
    curYDomain = [ORIG_Y[0], ORIG_Y[1]];
    redrawScatter();
  });

  // 语言切换按钮
  var langBtn = document.getElementById('langbtn');
  if (langBtn) langBtn.addEventListener('click', function(){
    setLang(LANG === 'zh' ? 'en' : 'zh');
  });

  // 轴拖拽 pan + 滚轮 zoom（JMP 画法：鼠标放坐标轴变手型可拉 scale）
  var axisDrag = null;
  var xd0 = document.getElementById('xaxis_drag');
  var yd0 = document.getElementById('yaxis_drag');
  function svgXY(e){
    var rect = svg.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) / rect.width * SVGW,
      y: (e.clientY - rect.top) / rect.height * SVGH,
    };
  }
  function startAxisDrag(axis, e){
    var pos = svgXY(e);
    axisDrag = {
      axis: axis,
      startX: pos.x, startY: pos.y,
      dom: axis === 'x' ? [curXDomain[0], curXDomain[1]] : [curYDomain[0], curYDomain[1]],
    };
    e.preventDefault();
  }
  [xd0, yd0].forEach(function(zone){
    if (!zone) return;
    var ax = zone.getAttribute('data-axis');
    zone.style.cursor = ax === 'x' ? 'ew-resize' : 'ns-resize';
    zone.addEventListener('mousedown', function(e){ startAxisDrag(ax, e); });
  });
  svg.addEventListener('mousemove', function(e){
    if (!axisDrag) return;
    var pos = svgXY(e);
    var pw = SVGW - 2*PADO, ph = SVGH - 2*PADO;
    if (axisDrag.axis === 'x'){
      var dxPix = pos.x - axisDrag.startX;
      var span = axisDrag.dom[1] - axisDrag.dom[0];
      var dVal = -(dxPix / pw) * span;
      curXDomain = [axisDrag.dom[0] + dVal, axisDrag.dom[1] + dVal];
    } else {
      var dyPix = pos.y - axisDrag.startY;
      var spanY = axisDrag.dom[1] - axisDrag.dom[0];
      var dValY = (dyPix / ph) * spanY;
      curYDomain = [axisDrag.dom[0] + dValY, axisDrag.dom[1] + dValY];
    }
    redrawScatter();
  });
  window.addEventListener('mouseup', function(){
    if (axisDrag) axisDrag = null;
  });
  svg.addEventListener('wheel', function(e){
    var pos = svgXY(e);
    // 判断滚轮在哪个轴附近（距 X 轴带 14px 内 → 缩 X，距 Y 轴带内 → 缩 Y）
    var inX = pos.y > SVGH - PADO && pos.y <= SVGH - PADO + 14;
    var inY = pos.x < PADO && pos.x >= PADO - 14;
    if (!inX && !inY) return;
    e.preventDefault();
    var factor = e.deltaY > 0 ? 1.12 : 1 / 1.12;
    if (inX){
      var cx = (pos.x - PADO) / (SVGW - 2*PADO);
      var mid = curXDomain[0] + cx * (curXDomain[1] - curXDomain[0]);
      var half = (curXDomain[1] - curXDomain[0]) / 2 * factor;
      curXDomain = [mid - half, mid + half];
    } else {
      var cy = (SVGH - PADO - pos.y) / (SVGH - 2*PADO);
      var midY = curYDomain[0] + cy * (curYDomain[1] - curYDomain[0]);
      var halfY = (curYDomain[1] - curYDomain[0]) / 2 * factor;
      curYDomain = [midY - halfY, midY + halfY];
    }
    redrawScatter();
  }, { passive: false });

  statsBody.innerHTML = statsToRows(statsAll);
})();
</script>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — 分析报告</title>
<style>
  :root { --bg:#111824; --card:#141d2d; --line:#263041; --text:#c6d3e5; --muted:#8292aa; --accent:#5aa9ff; --good:#7ee0c0; }
  * { box-sizing:border-box; }
  body { margin:0; padding:24px; background:var(--bg); color:var(--text); font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif; }
  h1 { font-size:20px; margin:0 0 4px; }
  .sub { color:var(--muted); font-size:12px; margin-bottom:20px; }
  .grid { display:grid; grid-template-columns:1fr 1fr; gap:16px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; }
  .card.wide { grid-column:1/-1; }
  h2 { font-size:14px; margin:0 0 10px; color:#a9bad2; }
  .pt { fill:#4a5c75; opacity:.55; cursor:crosshair; }
  .pt.hit { fill:var(--accent); opacity:.9; }
  .axis { stroke:#3a4a63; stroke-width:1; }
  .tick { fill:#6f8098; font-size:11px; }
  .axlabel { fill:#a9bad2; font-size:12px; }
  .bar { fill:#2b3b52; }
  .bar-hit { fill:var(--accent); opacity:.85; }
  .brushbox { fill:var(--accent); fill-opacity:.12; stroke:var(--accent); stroke-width:1.2; stroke-dasharray:4 3; }
  table.stats { width:100%; border-collapse:collapse; font-size:12.5px; font-variant-numeric:tabular-nums; }
  table.stats th, table.stats td { padding:5px 10px; text-align:right; border-bottom:1px solid var(--line); }
  table.stats th { color:#7f90a8; font-weight:500; background:#111824; }
  table.stats td:first-child, table.stats th:first-child { text-align:left; }
  table.stats td.diag { color:#4a5c75; }
  .dist-table .stat-label { white-space:nowrap; }
  .controls { display:flex; align-items:center; gap:12px; margin-bottom:12px; flex-wrap:wrap; }
  .hitcount { color:var(--good); font-size:13px; }
  button { font-size:12px; padding:5px 14px; border-radius:6px; background:#1c2635; border:1px solid #33435a; color:#9fb0c8; cursor:pointer; }
  button:hover { border-color:#4a6285; }
  .hint { color:var(--muted); font-size:12px; margin:6px 0 0; }
  .axis-drag { fill:transparent; cursor:ew-resize; }
  .axis-drag:hover { fill:var(--accent); fill-opacity:.15; }
  .controls .langbtn { font-size:12px; padding:5px 14px; border-radius:6px; background:#1c2635; border:1px solid #33435a; color:#9fb0c8; cursor:pointer; margin-left:12px; }
  .controls .langbtn:hover { border-color:#4a6285; }
</style>
</head>
<body>
  <h1>${title}</h1>
  <p class="sub" data-i18n="subtitle">${t.subtitle(state.createdAt, rows.length)}</p>

  <div class="controls">
    <span data-i18n="hits">${t.hits}</span><span class="hitcount" id="hitcount">${rows.length} / ${rows.length} ${t.hitsUnit}</span>
    <button id="clearbtn" data-i18n="clear">${t.clear}</button>
    <button id="resetbtn" data-i18n="resetZoom">${t.resetZoom}</button>
    <button id="langbtn" data-i18n="lang">${t.lang}</button>
    <span class="hint" data-i18n="hintDrag">${t.hintDrag}</span>
  </div>

  <div class="grid">
    <div class="card wide">
      <h2 data-i18n="scatterTitle">${t.scatterTitle(x.label, y.label)}</h2>
      ${scatterSvg}
    </div>
    <div class="card">
      <h2 data-i18n="histTitle">${t.histTitle(x.label)}</h2>
      ${histSvg}
    </div>
    <div class="card">
      <h2 data-i18n="distTitle">${t.distTitle}</h2>
      <div id="statstab">${renderDistributionTable(stats, 'zh')}</div>
    </div>
    <div class="card">
      <h2 data-i18n="anovaTitle">${t.anovaTitle}</h2>
      ${renderAnovaTable(stats.anova, 'zh')}
    </div>
    <div class="card wide">
      <h2 data-i18n="corrTitle">${t.corrTitle}</h2>
      ${renderCorrTable(stats.corr, 'zh')}
    </div>
  </div>

  ${script}
</body>
</html>`;
}
