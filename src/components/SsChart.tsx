// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 应力-强度干涉密度图 SVG 组件（纯展示、无状态，SSR 可测）。
//
// 打磨点（相对 ReliabilityAdvancedPanel 初版内联实现）：
//   · 坐标轴框 + 外侧刻度 + 弱化网格（与 RocChart 打磨同一视觉语言）
//   · x 轴域按数据自适应（初版隐含假设 grid 从 0 起、固定 max 映射）
//   · 干涉区（两密度均 > 相对阈值）以 min/max 包络阴影呈现
//   · 图例移出 SVG（HTML 行），曲线不再被文字标注压住
//
// 版式几何全部走 src/lib/reliability/ssHelpers 纯函数，
// 单测见 spike/scripts/test_ssgeometry.mjs。

import { fmtTick, niceTicks, ssGeometry } from '../lib/reliability/ssHelpers';

export interface SsChartData {
  grid: number[];
  sPdf: number[];
  tPdf: number[];
}

/** 版式几何（测试导入复算期望坐标）。 */
export const SS_CHART_LAYOUT = { W: 560, H: 300, PAD_L: 48, PAD_R: 16, PAD_T: 14, PAD_B: 42 } as const;

export default function SsChart({ data }: { data: SsChartData }) {
  const g = data.grid ?? [];
  const sP = data.sPdf ?? [];
  const tP = data.tPdf ?? [];
  if (Math.min(g.length, sP.length, tP.length) < 2) return null;

  const { W, H, PAD_L, PAD_R, PAD_T, PAD_B } = SS_CHART_LAYOUT;
  const geom = ssGeometry(g, sP, tP);
  const [dLo, dHi] = geom.domain;
  const peak = Math.max(...sP, ...tP, 1e-9);
  const yMax = peak * 1.08;
  const x = (v: number) => PAD_L + ((v - dLo) / (dHi - dLo)) * (W - PAD_L - PAD_R);
  const y = (v: number) => H - PAD_B - (v / yMax) * (H - PAD_T - PAD_B);

  const mkPath = (arr: number[]) =>
    g.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(v).toFixed(1)},${y(arr[i]).toFixed(1)}`).join(' ');
  const sPath = mkPath(sP);
  const tPath = mkPath(tP);

  // 干涉区阴影：两密度重叠段内，沿 max 包络去、沿 min 包络回
  let shade = '';
  if (geom.overlap.length >= 2) {
    const up = geom.overlap.map((p) => `${x(p.x).toFixed(1)},${y(Math.max(p.s, p.t)).toFixed(1)}`);
    const dn = geom.overlap.slice().reverse().map((p) => `${x(p.x).toFixed(1)},${y(Math.min(p.s, p.t)).toFixed(1)}`);
    shade = `M${up.join(' L')} L${dn.join(' L')} Z`;
  }

  const xTicks = geom.ticks.filter((t) => t >= dLo && t <= dHi);
  const yTicks = niceTicks(0, yMax, 4).filter((v) => v <= yMax);
  const swatch = (color: string, square = false) => ({
    display: 'inline-block' as const,
    width: square ? 10 : 18,
    height: square ? 8 : 2,
    background: color,
    opacity: square ? 0.55 : 1,
    borderRadius: 2,
    verticalAlign: 'middle' as const,
    marginRight: 4,
  });

  return (
    <div data-testid="ss-chart">
      <div style={{ display: 'flex', gap: '1rem', fontSize: '0.75rem', color: '#91a0b8', margin: '0.4rem 0 0.15rem' }}>
        <span><i style={swatch('var(--viz-series-1, #5aa9ff)')} />应力 f_S</span>
        <span><i style={swatch('var(--viz-series-2, #ff7b72)')} />强度 f_T</span>
        {shade && <span><i style={swatch('var(--viz-series-3, #61c554)', true)} />干涉区</span>}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: W }} role="img" aria-label="应力强度密度">
        {/* 弱化网格 */}
        {xTicks.map((t) => (
          <line key={`gx${t}`} x1={x(t)} y1={PAD_T} x2={x(t)} y2={H - PAD_B} stroke="var(--border, #444)" strokeWidth={0.5} strokeDasharray="2,3" opacity={0.3} />
        ))}
        {yTicks.map((v) => (
          <line key={`gy${v}`} x1={PAD_L} y1={y(v)} x2={W - PAD_R} y2={y(v)} stroke="var(--border, #444)" strokeWidth={0.5} strokeDasharray="2,3" opacity={0.3} />
        ))}
        {/* 干涉区阴影（min/max 包络之间） */}
        {shade && <path data-ss-shade d={shade} fill="var(--viz-series-3, #61c554)" opacity={0.22} stroke="none" />}
        {/* 两条密度曲线 */}
        <path d={sPath} stroke="var(--viz-series-1, #5aa9ff)" strokeWidth={2} fill="none" />
        <path d={tPath} stroke="var(--viz-series-2, #ff7b72)" strokeWidth={2} fill="none" />
        {/* 坐标轴框 */}
        <rect x={PAD_L} y={PAD_T} width={W - PAD_L - PAD_R} height={H - PAD_T - PAD_B} fill="none" stroke="var(--border, #55627a)" strokeWidth={1} opacity={0.9} />
        {/* 外刻度 + 数值 */}
        {xTicks.map((t) => (
          <g key={`tx${t}`}>
            <line x1={x(t)} y1={H - PAD_B} x2={x(t)} y2={H - PAD_B + 4} stroke="var(--border, #7f8fa8)" strokeWidth={1} />
            <text x={x(t)} y={H - PAD_B + 15} fontSize={9} fill="#8fa0b8" textAnchor="middle">{fmtTick(t, dHi - dLo)}</text>
          </g>
        ))}
        {yTicks.map((v) => (
          <g key={`ty${v}`}>
            <line x1={PAD_L - 4} y1={y(v)} x2={PAD_L} y2={y(v)} stroke="var(--border, #7f8fa8)" strokeWidth={1} />
            <text x={PAD_L - 7} y={y(v) + 3} fontSize={9} fill="#8fa0b8" textAnchor="end">{fmtTick(v, yMax)}</text>
          </g>
        ))}
        {/* 轴标题 */}
        <text x={PAD_L + (W - PAD_L - PAD_R) / 2} y={H - 8} fontSize={10} fill="#8fa0b8" textAnchor="middle">载荷 / 强度 x</text>
        <text x={13} y={PAD_T + (H - PAD_T - PAD_B) / 2} fontSize={10} fill="#8fa0b8" textAnchor="middle" transform={`rotate(-90 13 ${PAD_T + (H - PAD_T - PAD_B) / 2})`}>概率密度 f(x)</text>
      </svg>
    </div>
  );
}
