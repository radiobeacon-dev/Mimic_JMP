// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 立方体图 SVG 组件（纯展示，数据来自 src/lib/doe/cubeplot.ts 内核）。
// JMP DOE「立方体图」对应物：2³ 八顶点 = 因子高低组合的响应均值，
// 顶点着色（蓝低 → 红高），12 棱画连线，图下三主效应 + 三交互数值。
//
// 可测性：无内部状态、无副作用 —— SSR renderToString 即可断言
// （8 顶点 rect / 12 棱 line / 均值标签），见 spike/scripts/test_cubeplot.mjs。
import { useMemo } from 'react';
import { computeCube, cubeColor, cubeTextColor } from '../lib/doe/cubeplot';
import type { CubeData } from '../lib/doe/cubeplot';

interface CubePlotProps {
  names: [string, string, string];
  cols: number[][]; // 3 × N
  y: number[];
  title?: string;
}

/** 等轴测投影：a → 右下，b → 右上，c → 上 */
function project(a: number, b: number, c: number): { x: number; y: number } {
  const s = 92;
  const ox = 150;
  const oy = 165;
  const x = ox + (a - 0.5) * s * 1.06 - (b - 0.5) * s * 0.52;
  const y = oy - (b - 0.5) * s * 0.30 - (c - 0.5) * s * 1.06 - (a - 0.5) * s * 0.0;
  return { x, y };
}

export default function CubePlot({ names, cols, y, title }: CubePlotProps) {
  const data: CubeData | null = useMemo(() => {
    try {
      return computeCube(names, cols, y);
    } catch {
      return null;
    }
  }, [names, cols, y]);

  if (!data || !data.range) {
    return <p className="hint">立方体图：所选三因子与响应无有效顶点数据。</p>;
  }
  const { min, max } = data.range;
  const span = max - min || 1;
  const tOf = (m: number) => (m - min) / span;

  const vpos = new Map<string, { x: number; y: number }>();
  for (const v of data.vertices) {
    const [a, b, c] = v.key.split('').map(Number);
    vpos.set(v.key, project(a, b, c));
  }

  const W = 330;
  const H = 300;
  const vs = 26; // 顶点方块半边长

  return (
    <div>
      {title && <p style={{ margin: '0 0 0.3rem', fontSize: '0.82rem' }}><strong>{title}</strong></p>}
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 360 }} role="img" aria-label="cube plot">
        {/* 12 条棱 */}
        {data.edges.map((e, i) => {
          const p1 = vpos.get(e.from)!;
          const p2 = vpos.get(e.to)!;
          return (
            <line key={`e${i}`} x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y}
              stroke="var(--border, #777)" strokeWidth={1.2} opacity={0.75} />
          );
        })}
        {/* 8 顶点：均值着色方块 + 数值 */}
        {data.vertices.map((v) => {
          const p = vpos.get(v.key)!;
          const has = v.mean !== null;
          const t = has ? tOf(v.mean!) : 0.5;
          const fill = has ? cubeColor(t) : 'transparent';
          const txt = has ? cubeTextColor(t) : 'var(--fg3, #888)';
          return (
            <g key={`v${v.key}`} className="cube-vertex">
              <rect x={p.x - vs} y={p.y - vs * 0.62} width={vs * 2} height={vs * 1.24} rx={5}
                fill={fill} stroke={has ? 'rgba(0,0,0,0.35)' : 'var(--border, #666)'}
                strokeWidth={has ? 1 : 1.2} strokeDasharray={has ? undefined : '3,3'} />
              <text x={p.x} y={p.y + 4} textAnchor="middle" fontSize="11" fontWeight={600} fill={txt}>
                {has ? v.mean!.toFixed(2) : '—'}
              </text>
            </g>
          );
        })}
        {/* 轴标签：三轴各自 high 端外侧 */}
        {names.map((nm, ai) => {
          const cornerHi = ai === 0 ? '100' : ai === 1 ? '010' : '001';
          const cornerLo = '000';
          const hi = vpos.get(cornerHi)!;
          const lo = vpos.get(cornerLo)!;
          return (
            <text key={`ax${ai}`} x={hi.x + (hi.x - lo.x) * 0.3} y={hi.y + (hi.y - lo.y) * 0.3 + 4}
              fontSize="12" fontWeight={700} fill="var(--fg, #ccc)" textAnchor="middle">
              {nm}
            </text>
          );
        })}
        {/* low/high 提示 */}
        <text x={10} y={H - 10} fontSize="10" fill="var(--fg3, #888)">方块 = 顶点响应均值 · 蓝低 → 红高{data.skippedMid > 0 ? ` · ${data.skippedMid} 行中间水平未计入` : ''}</text>
      </svg>
      {/* 效应表 */}
      <table className="modules" style={{ fontSize: '0.76rem', marginTop: '0.3rem' }}>
        <thead>
          <tr>
            <th>主效应</th><th>值</th><th>2FI</th><th>值</th>
          </tr>
        </thead>
        <tbody>
          {[0, 1, 2].map((i) => {
            // 与内核顺序一致：[AB, AC, BC]
            const pair = i === 0 ? `${names[0]}·${names[1]}` : i === 1 ? `${names[0]}·${names[2]}` : `${names[1]}·${names[2]}`;
            return (
              <tr key={i}>
                <td>{names[i]}</td>
                <td>{data.mainEffects[i] === null ? '缺角' : data.mainEffects[i]!.toFixed(3)}</td>
                <td>{pair}</td>
                <td>{data.interactions[i] === null ? '缺角' : data.interactions[i]!.toFixed(3)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
