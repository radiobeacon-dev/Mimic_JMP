// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 模型矩阵相关性热图 SVG 组件（纯展示，数据来自 src/lib/doe/corrplot.ts 内核）。
// ggDoE::corrplot.msm 对应物：RdBu 反向着色（蓝 −1 · 白 0 · 红 +1），|r|≥阈值加数值。
//
// 可测性：无内部状态、无副作用 —— SSR renderToString 即可断言
// （p² 单元格 rect、对角、数值文本），见 spike/scripts/test_corrplot.mjs。
import { corrColor, corrTextColor } from '../lib/doe/corrplot';
import type { CorrMatrixResult } from '../lib/doe/corrplot';

interface CorrPlotProps {
  labels: string[];
  corr: CorrMatrixResult;
  title?: string;
  /** |r| ≥ 此值时单元格内写数值（默认 0.2） */
  textThreshold?: number;
}

export default function CorrPlot({ labels, corr, title, textThreshold = 0.2 }: CorrPlotProps) {
  const p = corr.R.length;
  if (p === 0) return null;

  const left = Math.min(96, 14 + Math.max(...labels.map((l) => l.length)) * 6.4);
  const top = 88;
  const cell = Math.max(26, Math.min(46, Math.floor(520 / Math.max(p, 1))));
  const W = left + p * cell + 64;
  const H = top + p * cell + 16;
  const showText = p <= 14;

  return (
    <div data-testid="corrplot-svg">
      {title && <p style={{ margin: '0 0 0.3rem', fontSize: '0.82rem' }}><strong>{title}</strong></p>}
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: W }} role="img" aria-label="model correlation heatmap">
        {/* 列名（上缘，45° 旋转） */}
        {labels.map((l, j) => (
          <text
            key={`c${j}`}
            x={left + j * cell + cell / 2}
            y={top - 8}
            fontSize={10.5}
            textAnchor="start"
            transform={`rotate(-45 ${left + j * cell + cell / 2} ${top - 8})`}
          >
            {l}
          </text>
        ))}
        {/* 行名（左缘） */}
        {labels.map((l, i) => (
          <text key={`r${i}`} x={left - 6} y={top + i * cell + cell / 2 + 3.5} fontSize={10.5} textAnchor="end">
            {l}
          </text>
        ))}
        {/* p² 单元格 */}
        {corr.R.map((rowv, i) =>
          rowv.map((r, j) => {
            const x = left + j * cell;
            const y = top + i * cell;
            const rv = Math.abs(r) < 1e-12 ? 0 : r;
            return (
              <g key={`${i}-${j}`}>
                <rect x={x} y={y} width={cell - 1} height={cell - 1} fill={corrColor(rv)} stroke="var(--border, #555)" strokeWidth={0.4} />
                {showText && Math.abs(rv) >= textThreshold && (
                  <text x={x + (cell - 1) / 2} y={y + (cell - 1) / 2 + 3.5} fontSize={9.5} textAnchor="middle" fill={corrTextColor(rv)}>
                    {rv > 0 && rv < 0.995 ? rv.toFixed(2).replace(/^0\./, '.') : rv < -0.005 ? `−${Math.abs(rv).toFixed(2).replace(/^0\./, '.')}` : rv >= 0.995 ? '1' : ''}
                  </text>
                )}
              </g>
            );
          }),
        )}
        {/* 右侧色标 */}
        <defs>
          <linearGradient id="corrlegend" x1="0" y1="1" x2="0" y2="0">
            <stop offset="0%" stopColor={corrColor(-1)} />
            <stop offset="50%" stopColor={corrColor(0)} />
            <stop offset="100%" stopColor={corrColor(1)} />
          </linearGradient>
        </defs>
        <rect x={left + p * cell + 14} y={top} width={12} height={p * cell} fill="url(#corrlegend)" stroke="var(--border, #666)" strokeWidth={0.5} />
        {['+1', '0', '−1'].map((t, k) => (
          <text key={t} x={left + p * cell + 30} y={top + (p * cell * k) / 2 + 3.5} fontSize={9.5}>
            {t}
          </text>
        ))}
      </svg>
    </div>
  );
}
