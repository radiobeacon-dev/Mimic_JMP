// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DOE 分析子面板 —— 对设计矩阵 + 响应做经典效应分析。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「DOE 分析」的筛选设计部分：
//   · 主效应图（Bar chart）
//   · 交互效应图（Grouped bar / interaction plot）
//   · 半正态效应图 + Lenth PSE 显著性（Daniel plot）
//   · ANOVA 表（主效应 + 两两交互，非饱和，残差 df ≥ 1）
//
// 数据来源两种：
//   ① demo：生成 16-run/4 因子 FrF2 设计 + 注入已知真效应的合成响应
//   ② 自定义：粘贴含因子列（±1 编码）+ y 列的 CSV
//
// 所有计算走 webR（浏览器 R 运行时），不依赖 jsonlite（手工拼 JSON）。
import { useCallback, useState } from 'react';
import { getWebR } from '../lib/webrRuntime';
import { genDoEAnalysisR } from '../lib/rScript';
import RCodeModal from './RCodeModal';
import CubePlot from './CubePlot';

interface AnovaRow {
  term: string;
  df: number;
  sumsq: number;
  meansq: number;
  f: number | null;
  p: number | null;
}

interface AnalysisResult {
  main_effects: Record<string, number>;
  interactions: Record<string, number>;
  significant: Record<string, number>;
  lenth_pse: number;
  r2: number;
  anova: AnovaRow[];
  /** 设计 + 响应原值（立方体图数据源，纯 JS 侧） */
  factorCols: Record<string, number[]>;
  y: number[];
}

type Status = 'idle' | 'loading' | 'ready' | 'error';

/** R 分析表达式（已在 spike/scripts/probe_doe_csv.mjs 浏览器端 8/8 验证）。
 *  因子列名固定为 A/B/C/D/…；y 是响应列。 */
function buildAnalysisR(factors: string[]): string {
  const fct = factors.join('","');
  return `local({
  suppressMessages(library(FrF2));
  fct <- c("${fct}");
  # 因子列转数值（FrF2 设计列是 factor ±1 编码）
  for (v in fct) d[[v]] <- as.numeric(as.character(d[[v]]));
  # 主效应：各因子两水平均值差
  me <- sapply(fct, function(v) {
    lv <- sort(unique(d[[v]]));
    mean(d$y[d[[v]] == lv[2]]) - mean(d$y[d[[v]] == lv[1]])
  });
  # 两两交互效应
  ia <- c();
  for (i in 1:(length(fct)-1)) for (j in (i+1):length(fct)) {
    v1 <- fct[i]; v2 <- fct[j];
    l1 <- sort(unique(d[[v1]])); l2 <- sort(unique(d[[v2]]));
    e11 <- mean(d$y[d[[v1]]==l1[1] & d[[v2]]==l2[1]]);
    e12 <- mean(d$y[d[[v1]]==l1[1] & d[[v2]]==l2[2]]);
    e21 <- mean(d$y[d[[v1]]==l1[2] & d[[v2]]==l2[1]]);
    e22 <- mean(d$y[d[[v1]]==l1[2] & d[[v2]]==l2[2]]);
    ia[paste0(v1,":",v2)] <- (e22 - e21 - e12 + e11) / 4;
  }
  # Lenth PSE 半正态显著性
  eff <- c(me, ia);
  s0 <- 1.5 * median(abs(eff));
  pseudo <- if (any(abs(eff) > 2.5*s0)) 1.5*median(abs(eff[abs(eff) <= 2.5*s0])) else s0;
  sig <- abs(eff) > 2.776 * pseudo;
  # ANOVA：主效应 + 两两交互（非饱和）
  form <- as.formula(paste("y ~", paste(fct, collapse="*"), "-",
    paste(apply(combn(fct,3),2,paste,collapse=":"), collapse=" - ")));
  fit <- lm(form, data=d);
  an <- anova(fit);
  # 手工拼 JSON（预置包无 jsonlite）
  q <- function(x) paste0('"', x, '"');
  mejson <- paste(sprintf('%s:%s', q(names(me)), sprintf("%.6f", me)), collapse=",");
  iajson <- paste(sprintf('%s:%s', q(names(ia)), sprintf("%.6f", ia)), collapse=",");
  sigjson <- paste(sprintf('%s:%s', q(names(eff)), as.integer(sig)), collapse=",");
  anrows <- paste(sprintf('{"term":"%s","df":%d,"sumsq":%.6f,"meansq":%.6f,"f":%s,"p":%s}',
    rownames(an), as.integer(an$Df), an$"Sum Sq", an$"Mean Sq",
    ifelse(is.na(an$"F value"), "null", sprintf("%.6f", an$"F value")),
    ifelse(is.na(an$"Pr(>F)"), "null", sprintf("%.8g", an$"Pr(>F)"))), collapse=",");
  paste0('{"main_effects":{', mejson, '},',
    '"interactions":{', iajson, '},',
    '"significant":{', sigjson, '},',
    '"lenth_pse":', sprintf("%.6f", pseudo), ',',
    '"r2":', sprintf("%.6f", summary(fit)$r.squared), ',',
    '"anova":[', anrows, ']}')
})`;
}

/** Demo 数据：16-run/4 因子 FrF2 + 注入真效应的合成响应。
 *  返回 R 代码片段，最后求值出数据框 d。 */
const DEMO_DATA_R = `local({
  suppressMessages(library(FrF2));
  d <- as.data.frame(FrF2(nruns=16, nfactors=4, factor.names=c("A","B","C","D"),
    randomize=FALSE));
  fct <- c("A","B","C","D");
  for (v in fct) d[[v]] <- as.numeric(as.character(d[[v]]));
  set.seed(7);
  d$y <- 20 + 3*d$A + 2*d$B - 1.5*d$C + 0.8*d$A*d$B + rnorm(nrow(d), 0, 0.5);
  d
})`;

// ── SVG 绘图辅助 ──

/** 主效应图：水平条形图，条长 ∝ |效应|，正/负效应分色 */
function MainEffectsSVG({ effects, sig }: { effects: Record<string, number>; sig: Record<string, number> }) {
  const entries = Object.entries(effects);
  if (entries.length === 0) return null;
  const maxAbs = Math.max(...entries.map(([, v]) => Math.abs(v)));
  const W = 520, H = 40 + entries.length * 28 + 20;
  const left = 60, barMax = W - left - 20;

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 560 }}>
      <text x={left} y={14} fontSize="11" fill="var(--fg, #ccc)">主效应（Lenth PSE 显著性）</text>
      {/* 零线 */}
      <line x1={left + barMax / 2} y1={24} x2={left + barMax / 2} y2={H - 10} stroke="var(--border, #555)" strokeWidth="1" strokeDasharray="2,2" />
      {entries.map(([k, v], i) => {
        const y = 32 + i * 28;
        const half = barMax / 2;
        const x0 = left + half;
        const barW = Math.abs(v) / maxAbs * half;
        const isSig = sig[k] === 1;
        const color = isSig ? (v >= 0 ? 'var(--viz-series-1, #5aa9ff)' : 'var(--viz-series-2, #ff7b72)') : 'var(--fg3, #888)';
        return (
          <g key={k}>
            <text x={left - 4} y={y + 14} textAnchor="end" fontSize="11" fill="var(--fg, #ccc)">{k}</text>
            {v >= 0 ? (
              <rect x={x0} y={y} width={barW} height={18} fill={color} rx={2} />
            ) : (
              <rect x={x0 - barW} y={y} width={barW} height={18} fill={color} rx={2} />
            )}
            <text x={v >= 0 ? x0 + barW + 4 : x0 - barW - 4} y={y + 14} fontSize="10"
              textAnchor={v >= 0 ? 'start' : 'end'} fill="var(--fg, #aaa)">
              {v.toFixed(3)}{isSig ? ' *' : ''}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** 交互效应图：矩阵条形图，行=因子1，列=因子2，颜色=交互幅度 */
function InteractionMatrixSVG({ interactions, sig }: { interactions: Record<string, number>; sig: Record<string, number> }) {
  const entries = Object.entries(interactions);
  if (entries.length === 0) return null;
  const maxAbs = Math.max(...entries.map(([, v]) => Math.abs(v)));
  // 简单网格布局：6 个交互 → 3×2
  const cols = 3;
  const rows = Math.ceil(entries.length / cols);
  const cellW = 150, cellH = 60;
  const W = cols * cellW + 20, H = rows * cellH + 40;

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 520 }}>
      <text x={10} y={14} fontSize="11" fill="var(--fg, #ccc)">交互效应（Lenth PSE 显著性）</text>
      {entries.map(([k, v], i) => {
        const col = i % cols, row = Math.floor(i / cols);
        const x = 10 + col * cellW;
        const y = 28 + row * cellH;
        const isSig = sig[k] === 1;
        const intensity = Math.abs(v) / maxAbs;
        const hue = v >= 0 ? 210 : 0;
        const alpha = 0.2 + intensity * 0.7;
        return (
          <g key={k}>
            <rect x={x} y={y} width={cellW - 10} height={cellH - 12} rx={4}
              fill={`hsl(${hue} 80% 55% / ${alpha})`}
              stroke={isSig ? 'var(--viz-series-1, #5aa9ff)' : 'var(--border, #555)'}
              strokeWidth={isSig ? 2 : 1}
            />
            <text x={x + 6} y={y + 16} fontSize="11" fill="var(--fg, #ccc)" fontWeight={isSig ? 'bold' : 'normal'}>{k}{isSig ? ' *' : ''}</text>
            <text x={x + 6} y={y + 36} fontSize="13" fill="var(--fg, #ddd)" fontWeight="bold">{v.toFixed(4)}</text>
          </g>
        );
      })}
    </svg>
  );
}

/** 半正态效应图：横轴=|效应|，纵轴=正态分位数（|效应| 从小到大），标注显著项 */
function HalfNormalSVG({ effects, sig, pse }: { effects: Record<string, number>; sig: Record<string, number>; pse: number }) {
  const entries = Object.entries(effects)
    .map(([k, v]) => ({ k, abs: Math.abs(v), v }))
    .sort((a, b) => a.abs - b.abs);
  if (entries.length === 0) return null;

  const n = entries.length;
  // 正态分位数：Φ⁻¹((i - 0.5)/n)，用近似公式
  const normInv = (p: number) => {
    // rational approximation
    if (p <= 0 || p >= 1) return 0;
    const t = Math.sqrt(-2 * Math.log(p < 0.5 ? p : 1 - p));
    const q = t - (2.515517 + t * (0.802853 + t * 0.010328)) / (1 + t * (1.432788 + t * (0.189269 + t * 0.001308)));
    return p < 0.5 ? -q : q;
  };
  const points = entries.map((e, i) => ({ ...e, z: normInv((i + 0.5) / n) }));

  const W = 520, H = 280;
  const m = 50;
  const xMax = Math.max(...points.map((p) => p.abs), pse * 2);
  const yMin = Math.min(...points.map((p) => p.z), -0.5);
  const yMax = Math.max(...points.map((p) => p.z), 2.5);

  const px = (abs: number) => m + (abs / xMax) * (W - m - 20);
  const py = (z: number) => H - m - ((z - yMin) / (yMax - yMin)) * (H - m - 30);
  const pseX = px(pse * 2.776);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 560 }}>
      <text x={m} y={16} fontSize="11" fill="var(--fg, #ccc)">半正态效应图（Daniel plot）</text>
      {/* Lenth PSE 显著性参考线 */}
      <line x1={pseX} y1={28} x2={pseX} y2={H - m} stroke="var(--viz-series-2, #ff7b72)" strokeDasharray="4,3" strokeWidth="1" />
      <text x={pseX + 4} y={40} fontSize="10" fill="var(--viz-series-2, #ff7b72)">PSE×2.776</text>
      {/* 零参考线 */}
      <line x1={px(0)} y1={28} x2={px(0)} y2={H - m} stroke="var(--border, #555)" strokeWidth="1" />
      {/* 轴 */}
      <line x1={m} y1={H - m} x2={W - 20} y2={H - m} stroke="var(--border, #555)" />
      <line x1={m} y1={28} x2={m} y2={H - m} stroke="var(--border, #555)" />
      <text x={W / 2} y={H - 8} fontSize="10" textAnchor="middle" fill="var(--fg, #aaa)">|效应|</text>
      <text x={12} y={H / 2} fontSize="10" textAnchor="middle" fill="var(--fg, #aaa)" transform={`rotate(-90, 12, ${H / 2})`}>正态分位数 z</text>
      {/* 点 */}
      {points.map((p) => {
        const isSig = sig[p.k] === 1;
        return (
          <g key={p.k}>
            <circle cx={px(p.abs)} cy={py(p.z)} r={isSig ? 5 : 3}
              fill={isSig ? 'var(--viz-series-1, #5aa9ff)' : 'var(--fg3, #888)'}
              opacity={isSig ? 1 : 0.6}
            />
            {isSig && (
              <text x={px(p.abs) + 7} y={py(p.z) + 4} fontSize="10" fill="var(--viz-series-1, #5aa9ff)">{p.k}</text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

export default function DoEAnalysis() {
  const [dataMode, setDataMode] = useState<'demo' | 'csv'>('demo');
  const [csvInput, setCsvInput] = useState<string>('');
  const [factors, setFactors] = useState<string[]>(['A', 'B', 'C', 'D']);
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [rCodeOpen, setRCodeOpen] = useState(false);
  // 立方体图三因子选择（分析完成后从 result.factorCols 键里选）
  const [cubeSel, setCubeSel] = useState<[number, number, number]>([0, 1, 2]);

  const runAnalysis = useCallback(async () => {
    setStatus('loading');
    setError(null);
    let fctList: string[] = [];
    try {
      const handle = await getWebR();

      // 1. 准备数据框 d
      if (dataMode === 'demo') {
        fctList = ['A', 'B', 'C', 'D'];
        await handle.webR.evalRVoid(`d <- ${DEMO_DATA_R}`);
      } else {
        // 自定义 CSV：parse 到 data.frame d（因子列 ±1 编码 + y 列）
        if (!csvInput.trim()) { throw new Error('请粘贴含因子列 + y 列的 CSV'); }
        const clean = csvInput.trim().replace(/`/g, '');
        await handle.webR.evalRVoid(`
          d <- read.csv(text = ${JSON.stringify(clean)}, stringsAsFactors = TRUE);
        `);
        // 检测因子列：除 y 外全是 factor 列
        const fctRaw = await handle.webR.evalRString(`
          fct <- setdiff(names(d), "y");
          paste(fct, collapse = ",")
        `);
        fctList = fctRaw.trim().split(',').map((s) => s.trim()).filter(Boolean);
        if (fctList.length < 2) {
          throw new Error(`CSV 检测到因子列 = [${fctList.join(', ')}]，至少需要 2 个因子列（不含 y）`);
        }
      }

      // 2. 跑分析（用本次检测到的因子列表，而非 stale 的 state）
      setFactors(fctList);
      const rExpr = buildAnalysisR(fctList);
      const json = await handle.webR.evalRString(rExpr);
      const parsed = JSON.parse(json.trim());
      // 3. 立方体图数据源：拉设计矩阵 + y（CSV → JS 解析，纯函数侧计算）
      const csvOut = await handle.webR.evalRString(`local({
  cols <- c("${fctList.join('","')}", "y");
  csv <- paste(capture.output(write.csv(d[, cols, drop = FALSE], row.names = FALSE)), collapse = "\\n");
  csv
})`);
      const lines = csvOut.trim().split('\n');
      const parseLine = (l: string) => l.split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
      const names = parseLine(lines[0]);
      const factorCols: Record<string, number[]> = {};
      const yArr: number[] = [];
      for (const nm of fctList) factorCols[nm] = [];
      for (let i = 1; i < lines.length; i++) {
        const cells = parseLine(lines[i]);
        names.forEach((nm, ci) => {
          const v = Number(cells[ci]);
          if (!Number.isFinite(v)) return;
          if (nm === 'y') yArr.push(v);
          else if (factorCols[nm]) factorCols[nm].push(v);
        });
      }
      setResult({ ...parsed, factorCols, y: yArr });
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [dataMode, csvInput, factors]);

  return (
    <section className="card wide">
      <h2>
        DOE 效应分析{' '}
        <span className="note">主效应 · 交互 · Lenth PSE 半正态 · ANOVA</span>
      </h2>

      {/* 数据源选择 */}
      <div className="form-row" style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
          <input type="radio" name="datamode" checked={dataMode === 'demo'} onChange={() => setDataMode('demo')} />
          <strong>Demo</strong> <span className="note">16-run FrF2 + 合成响应</span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
          <input type="radio" name="datamode" checked={dataMode === 'csv'} onChange={() => setDataMode('csv')} />
          <strong>自定义 CSV</strong> <span className="note">因子列（±1）+ y</span>
        </label>
        <button onClick={runAnalysis} disabled={status === 'loading'} className="demo-btn">
          {status === 'loading' ? '⏳ 分析中…' : '▶ 运行分析'}
        </button>
        <button onClick={() => setRCodeOpen(true)} className="demo-btn" style={{ background: 'var(--bg3, #333)' }}>
          📝 查看 R 代码
        </button>
      </div>

      {/* CSV 输入 */}
      {dataMode === 'csv' && (
        <textarea
          value={csvInput}
          onChange={(e) => setCsvInput(e.target.value)}
          placeholder={`A,B,C,y\n-1,-1,-1,12.3\n 1,-1,-1,18.7\n-1, 1,-1,14.1\n...`}
          rows={5}
          style={{ width: '100%', maxWidth: 560, fontFamily: 'monospace', fontSize: '0.82rem', marginBottom: '0.5rem' }}
        />
      )}

      {/* 错误 */}
      {error && <p className="error">分析失败：{error}</p>}

      {/* 结果 */}
      {result && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(500px, 1fr))', gap: '1rem', marginTop: '0.5rem' }}>
          {/* 主效应 */}
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.5rem' }}>
            <MainEffectsSVG effects={result.main_effects} sig={result.significant} />
          </div>
          {/* 交互 */}
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.5rem' }}>
            <InteractionMatrixSVG interactions={result.interactions} sig={result.significant} />
          </div>
          {/* 半正态 */}
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.5rem' }}>
            <HalfNormalSVG effects={{ ...result.main_effects, ...result.interactions }} sig={result.significant} pse={result.lenth_pse} />
          </div>
          {/* 立方体图：三因子联合效应 */}
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.5rem' }}>
            {(() => {
              const keys = Object.keys(result.factorCols);
              if (keys.length < 3 || result.y.length === 0) {
                return <p className="hint">立方体图需要 ≥ 3 个因子。当前 {keys.length} 个。</p>;
              }
              const idx = cubeSel.map((v) => Math.min(Math.max(v, 0), keys.length - 1));
              const [i0, i1, i2] = idx;
              if (i0 === i1 || i0 === i2 || i1 === i2) {
                return <p className="hint">请在下方选择 3 个不同因子。</p>;
              }
              const names: [string, string, string] = [keys[i0], keys[i1], keys[i2]];
              return (
                <>
                  <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '0.3rem' }}>
                    <span style={{ fontSize: '0.78rem' }}>立方体图因子：</span>
                    {[0, 1, 2].map((slot) => (
                      <select key={slot} value={idx[slot]} style={{ fontSize: '0.78rem' }}
                        onChange={(e) => {
                          const v = +e.target.value;
                          const next = [...idx] as [number, number, number];
                          const clash = next.findIndex((x, xi) => xi !== slot && x === v);
                          if (clash >= 0) next[clash] = next[slot]; // 撞车 → 与对方交换
                          next[slot] = v;
                          setCubeSel(next);
                        }}>
                        {keys.map((k, ki) => <option key={k} value={ki}>{k}</option>)}
                      </select>
                    ))}
                  </div>
                  <CubePlot names={names}
                    cols={[result.factorCols[names[0]], result.factorCols[names[1]], result.factorCols[names[2]]]}
                    y={result.y} title={`立方体图 · ${names.join(' / ')}`} />
                </>
              );
            })()}
          </div>
          {/* ANOVA 表 */}
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.5rem' }}>
            <p style={{ margin: '0 0 0.4rem', fontSize: '0.82rem' }}>
              ANOVA · R² = <strong>{result.r2.toFixed(4)}</strong> · Lenth PSE = {result.lenth_pse.toFixed(4)}
            </p>
            <div style={{ overflowX: 'auto', maxHeight: 260 }}>
              <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
                <thead>
                  <tr>
                    <th>项</th><th>df</th><th>Sum Sq</th><th>Mean Sq</th><th>F</th><th>p</th>
                  </tr>
                </thead>
                <tbody>
                  {result.anova.map((a, i) => {
                    const sigP = a.p !== null && a.p < 0.05;
                    return (
                      <tr key={i} style={{ background: sigP ? 'color-mix(in srgb, var(--viz-series-1, #5aa9ff) 12%, transparent)' : undefined }}>
                        <td>{a.term}</td>
                        <td>{a.df}</td>
                        <td>{a.sumsq.toFixed(4)}</td>
                        <td>{a.meansq.toFixed(4)}</td>
                        <td>{a.f === null ? '—' : a.f.toFixed(3)}</td>
                        <td>{a.p === null ? '—' : a.p < 0.001 ? '< 0.001' : a.p.toFixed(4)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p style={{ margin: '0.4rem 0 0', fontSize: '0.75rem', color: 'var(--fg3, #888)' }}>
              非饱和模型（主效应 + 两两交互），残差 df ≥ 1。PSE 显著项标注 * 。
            </p>
          </div>
        </div>
      )}

      {status === 'idle' && (
        <p className="hint" style={{ marginTop: '0.5rem' }}>
          选择数据源 → 点击「运行分析」→ 得到主效应图、交互矩阵、半正态效应图和 ANOVA 表。<br />
          Demo 数据：16-run/4 因子 FrF2 + 真效应 A(3), B(2), C(−1.5), A:B(0.8)。
        </p>
      )}

      <RCodeModal
        open={rCodeOpen}
        onClose={() => setRCodeOpen(false)}
        title={`DOE 效应分析 · ${factors.length} 因子`}
        code={genDoEAnalysisR({ factors, response: 'y', includeInteractions: true })}
        filename={`doe_analysis_${factors.length}f`}
      />
    </section>
  );
}
