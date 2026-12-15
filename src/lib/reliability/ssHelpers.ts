// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 应力-强度干涉（Stress-Strength Interference）纯函数助手。
// 把 SsView 里「随数据缩放」的版式几何从组件抽出为纯函数，SSR/单测可精确断言
// （见 spike/scripts/test_ssgeometry.mjs），避免把魔法数写进 JSX。
//
// 打磨背景（原实现坑）：
//   · 干涉阈值曾用绝对密度 0.002 —— 密度量级随 scale 变化时毫无意义
//     → 改相对阈值 = frac × max(两密度峰值)
//   · x 轴域曾用 max(...grid) 且假设 grid 从 0 起 —— 自适应 grid 后须按实际域映射

export interface SsOverlapPoint {
  x: number;
  s: number;
  t: number;
}

export interface SsGeom {
  /** x 轴域 = grid 实际范围（自适应网格可从负值起，正态数据）。 */
  domain: [number, number];
  /** x 轴刻度值（升序，落在 domain 内）。 */
  ticks: number[];
  /** 干涉（重叠）区：两密度均 > 阈值的连续点，用于阴影多边形。 */
  overlap: SsOverlapPoint[];
  /** 相对阈值 = frac × max 峰值密度（调试/展示用）。 */
  thr: number;
}

/** 生成 count 个「好看」刻度（1/2/2.5/5 × 10^k 步长），升序、含端点内。 */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!(max > min)) return [min];
  const span = max - min;
  const rawStep = span / Math.max(count - 1, 1);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  let step: number;
  if (norm < 1.5) step = 1;
  else if (norm < 2.25) step = 2;
  else if (norm < 3) step = 2.5;
  else if (norm < 7) step = 5;
  else step = 10;
  step *= mag;
  const start = Math.ceil(min / step) * step;
  const out: number[] = [];
  for (let v = start; v <= max + step * 1e-9; v += step) {
    // 消除浮点尾数（0.30000000000000004）
    out.push(Number(v.toFixed(10)));
  }
  return out;
}

/**
 * 应力-强度密度图版式几何。
 * @param grid    自适应密度网格（来自 Python，单调升序，从 0 起）
 * @param sPdf    应力密度（与 grid 等长，缺失按公共前缀裁剪）
 * @param tPdf    强度密度
 * @param frac    干涉相对阈值系数（默认 0.02 = 峰值密度的 2%）
 */
export function ssGeometry(
  grid: number[],
  sPdf: number[],
  tPdf: number[],
  frac = 0.02,
): SsGeom {
  const n = Math.min(grid.length, sPdf.length, tPdf.length);
  const g = grid.slice(0, n);
  const s = sPdf.slice(0, n);
  const t = tPdf.slice(0, n);
  if (n < 2) return { domain: [0, 1], ticks: [0, 1], overlap: [], thr: 0 };

  const peak = Math.max(...s, ...t, 1e-9);
  const thr = frac * peak;

  const xLo = g[0];
  const xHi = g[n - 1];
  const domain: [number, number] = xHi > xLo ? [xLo, xHi] : [xLo, xLo + 1];

  const overlap: SsOverlapPoint[] = [];
  for (let i = 0; i < n; i++) {
    if (s[i] > thr && t[i] > thr) overlap.push({ x: g[i], s: s[i], t: t[i] });
  }

  return { domain, ticks: niceTicks(domain[0], domain[1], 6), overlap, thr };
}

/** 刻度数值格式化：按轴跨度定小数位（避免 0.30000000004 或大数挤行）。 */
export function fmtTick(v: number, span: number): string {
  const dec = span >= 100 ? 0 : span >= 10 ? 1 : span >= 1 ? 2 : 3;
  return v.toFixed(dec);
}

/** 分布展示标签（拟合参数含义随族不同）。 */
const DIST_LABELS: Record<string, string> = {
  weibull: 'Weibull',
  lognormal: '对数正态',
  normal: '正态',
};
export function distLabel(dist: string): string {
  return DIST_LABELS[dist] ?? dist;
}
export function paramLabel(dist: string): string {
  switch (dist) {
    case 'weibull': return 'shape, scale';
    case 'lognormal': return 'σ(shape), scale(=e^μ)';
    case 'normal': return 'μ, σ';
    default: return '参数';
  }
}

/** R 值分级（工程判读，用于数值着色）。 */
export function relGrade(R: number): { text: string; color: string } {
  if (R >= 0.999) return { text: '极高', color: '#61c554' };
  if (R >= 0.99) return { text: '高', color: '#98c379' };
  if (R >= 0.9) return { text: '中', color: '#e5c07b' };
  return { text: '低（干涉严重）', color: '#ff7b72' };
}
