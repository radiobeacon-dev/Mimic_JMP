// SPDX-License-Identifier: AGPL-3.0-or-later
//
// RSM 响应面分析子面板 —— 对应 DEVELOPMENT_PLAN.md §Phase 2「DOE 分析」的响应面部分。
// 链路：CCD/Box-Behnken 设计 → rsm() 二阶拟合 → canonical() 典型分析（驻点+特征值+曲面类型）
//      → lack-of-fit F 检验（对纯误差，需重复中心点）→ steepest() 最陡上升路径。
//
// 数据来源：
//   ① Demo：CCD + 注入已知凹曲面真值（最大驻点域内），响应合成
//   ② 自定义 CSV：含因子列（编码 x1/x2/…，或原始 A/B/…）+ y 响应列
//
// 全部走 webR（浏览器 R 运行时），不依赖 jsonlite（手工拼 JSON）。
// R 表达式结构已在 spike/scripts/probe_doe_csv.mjs 浏览器端 9/9 验证（rsm-analysis 段）。
import { useCallback, useState } from 'react';
import { getWebR } from '../lib/webrRuntime';
import { genRsmAnalysisR } from '../lib/rScript';
import RCodeModal from './RCodeModal';

interface AnovaRow {
  term: string;
  df: number;
  ss: number;
  ms: number;
  f: number | null;
  p: number | null;
}

interface SteepPoint {
  dist: number;
  [k: string]: number;
}

interface RsmResult {
  stationary: Record<string, number>;
  eigenvalues: number[];
  surface_type: 'max' | 'min' | 'saddle' | 'ridge';
  inside_region: boolean;
  lof: { df: number | null; ss: number | null; ms: number | null; f: number | null; p: number | null };
  pure_error: { df: number | null; ms: number | null };
  r2: number;
  adj_r2: number;
  coefs: Record<string, number>;
  anova: AnovaRow[];
  steepest: SteepPoint[];
}

type Status = 'idle' | 'loading' | 'ready' | 'error';
type RsmDesign = 'ccd' | 'bbd';

/**
 * 生成 RSM 分析 R 表达式。data 是生成数据框 d 的代码（末尾求值出 d），
 * factors 是因子列名（编码变量）。返回 JSON 字符串。
 *
 * 结构（Node 侧实测）：
 *   · canonical(fit) 只有 $xs + $eigen（无 $type），曲面类型从特征值符号推导。
 *   · steepest() 返回多一列名为 "|"（rsm 内部格式），须剔除。
 *   · summary(fit)$lof 行 = FO/TWI/PQ/Residuals/Lack of fit/Pure error。
 */
function buildRsmR(dataCode: string, factors: string[]): string {
  const fct = factors.join(',');
  const so = `SO(${fct})`;
  return `local({
  suppressMessages(library(rsm));
  d <- ${dataCode};
  # 因子列转数值（rsm 的 as.data.frame 可能保留编码）
  for (v in c(${factors.map((f) => `"${f}"`).join(',')})) d[[v]] <- as.numeric(as.character(d[[v]]));
  fit <- rsm(y ~ ${so}, data=d);
  cc <- canonical(fit);
  lof <- summary(fit)$lof;
  lofrow <- function(pat) {
    i <- grep(pat, rownames(lof), fixed=TRUE)[1];
    if (is.na(i)) return(c(NA,NA,NA,NA,NA));
    c(df=as.integer(lof[i,"Df"]), ss=as.numeric(lof[i,"Sum Sq"]), ms=as.numeric(lof[i,"Mean Sq"]),
      F=as.numeric(lof[i,"F value"]), p=as.numeric(lof[i,"Pr(>F)"]))
  };
  ev <- cc$eigen$values;
  type <- if (all(ev > 0)) "min" else if (all(ev < 0)) "max" else "saddle";
  # 驻点是否在试验域内（rotatable alpha≈sqrt(k)，保守用 1.5）
  inside <- all(abs(cc$xs) <= 1.5);
  sp <- steepest(fit, dist=seq(0,3,0.25));
  sp <- sp[, setdiff(names(sp), "|"), drop=FALSE];
  spjson <- paste(apply(sp, 1, function(r) paste0('{',
    paste(sprintf('"%s":%.6f', names(sp), as.numeric(r)), collapse=","), '}')), collapse=",");
  an <- anova(fit);
  anjson <- paste(sprintf('{"term":"%s","df":%d,"ss":%.6f,"ms":%.6f,"f":%s,"p":%s}',
    rownames(an), as.integer(an$Df), an$"Sum Sq", an$"Mean Sq",
    ifelse(is.na(an$"F value"),"null",sprintf("%.6f",an$"F value")),
    ifelse(is.na(an$"Pr(>F)"),"null",sprintf("%.8g",an$"Pr(>F)"))), collapse=",");
  lf <- lofrow("Lack of fit"); pe <- lofrow("Pure error");
  paste0('{"stationary":{', paste(sprintf('"%s":%.6f', names(cc$xs), as.numeric(cc$xs)), collapse=","), '},',
    '"eigenvalues":[', paste(sprintf("%.6f", ev), collapse=","), '],',
    '"surface_type":"', type, '",',
    '"inside_region":', ifelse(inside, "true", "false"), ',',
    '"lof":{', sprintf('"df":%s,"ss":%s,"ms":%s,"f":%s,"p":%s',
      ifelse(is.na(lf[1]),"null",sprintf("%d",lf[1])),
      ifelse(is.na(lf[2]),"null",sprintf("%.6f",lf[2])),
      ifelse(is.na(lf[3]),"null",sprintf("%.6f",lf[3])),
      ifelse(is.na(lf[4]),"null",sprintf("%.6f",lf[4])),
      ifelse(is.na(lf[5]),"null",sprintf("%.8g",lf[5]))), '},',
    '"pure_error":{', sprintf('"df":%s,"ms":%s',
      ifelse(is.na(pe[1]),"null",sprintf("%d",pe[1])),
      ifelse(is.na(pe[3]),"null",sprintf("%.6f",pe[3]))), '},',
    '"r2":', sprintf("%.6f", summary(fit)$r.squared), ',',
    '"adj_r2":', sprintf("%.6f", summary(fit)$adj.r.squared), ',',
    '"coefs":{', paste(sprintf('"%s":%.6f', names(coef(fit)), as.numeric(coef(fit))), collapse=","), '},',
    '"anova":[', anjson, '],',
    '"steepest":[', spjson, ']}')
})`;
}

/** Demo 数据：CCD 2 因子 + 凹曲面真值（最大驻点在 (-1,-1) 附近，域内）。
 *  注意：ccd() 的 as.data.frame 列名是编码变量 x1/x2，须用 d$x1 引用（裸 x1 不存在）。 */
function demoDataCode(design: RsmDesign, nFactors: number, n0: number): string {
  const coding = Array.from({ length: nFactors }, (_, i) => `  x${i + 1} ~ ${String.fromCharCode(65 + i)}`).join(',\n');
  const designCall = design === 'ccd'
    ? `ccd(${nFactors}, n0=${n0}, alpha="rotatable", randomize=FALSE, coding=list(\n${coding}\n))`
    : `bbd(${nFactors}, n0=${n0}, randomize=FALSE, coding=list(\n${coding}\n))`;
  // 凹曲面：真效应线性 + 负二次（最大驻点），加噪声；全部用 d$x1 引用
  const lin = Array.from({ length: nFactors }, (_, i) => `-${(3 - i * 0.5).toFixed(1)}*d$x${i + 1}`).join(' ');
  const quad = Array.from({ length: nFactors }, (_, i) => `-2*d$x${i + 1}^2`).join(' ');
  const cross = nFactors >= 2 ? ` + 1*d$x1*d$x2` : '';
  return `local({
    d <- as.data.frame(${designCall});
    set.seed(11);
    d$y <- 80 + ${lin} + ${quad}${cross} + rnorm(nrow(d), 0, 0.3);
    d
  })`;
}

// ── SVG 绘图辅助 ──

/** 曲面类型徽章 */
function SurfaceBadge({ type }: { type: RsmResult['surface_type'] }) {
  const map: Record<RsmResult['surface_type'], { label: string; color: string }> = {
    max: { label: '极大值（凸顶）', color: 'var(--viz-series-1, #5aa9ff)' },
    min: { label: '极小值（凹底）', color: 'var(--viz-series-3, #6fdc8c)' },
    saddle: { label: '鞍点（马鞍形）', color: 'var(--viz-series-2, #ff7b72)' },
    ridge: { label: '山脊/驻谷', color: 'var(--fg3, #888)' },
  };
  const m = map[type];
  return (
    <span style={{
      display: 'inline-block', padding: '0.2em 0.7em', borderRadius: 12,
      background: m.color, color: '#111', fontSize: '0.8rem', fontWeight: 'bold',
    }}>
      {m.label}
    </span>
  );
}

/** 最陡上升路径图：横轴 = 距离，纵轴 = 预测响应 yhat，标注各步因子值 */
function SteepestSVG({ points }: { points: SteepPoint[] }) {
  if (!points || points.length < 2) return null;
  const W = 520, H = 240, m = 48;
  const dist = points.map((p) => p.dist);
  const yhat = points.map((p) => p.yhat);
  const dMin = Math.min(...dist), dMax = Math.max(...dist);
  const yMin = Math.min(...yhat), yMax = Math.max(...yhat);
  const px = (d: number) => m + ((d - dMin) / (dMax - dMin)) * (W - m - 24);
  const py = (y: number) => H - m - ((y - yMin) / (yMax - yMin)) * (H - m - 30);

  const path = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${px(p.dist).toFixed(1)},${py(p.yhat).toFixed(1)}`).join(' ');
  const yStep = (yMax - yMin) / 5;
  const yTicks = Array.from({ length: 6 }, (_, i) => yMin + yStep * i);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 560 }}>
      <text x={m} y={16} fontSize="11" fill="var(--fg, #ccc)">最陡上升路径（预测响应 yhat vs 距离）</text>
      {/* 网格 */}
      {yTicks.map((yt) => (
        <g key={yt}>
          <line x1={m} y1={py(yt)} x2={W - 20} y2={py(yt)} stroke="var(--border, #444)" strokeWidth="0.5" />
          <text x={m - 4} y={py(yt) + 4} textAnchor="end" fontSize="9" fill="var(--fg3, #888)">{yt.toFixed(1)}</text>
        </g>
      ))}
      <line x1={m} y1={H - m} x2={W - 20} y2={H - m} stroke="var(--border, #555)" />
      <line x1={m} y1={28} x2={m} y2={H - m} stroke="var(--border, #555)" />
      <text x={W / 2} y={H - 8} fontSize="10" textAnchor="middle" fill="var(--fg, #aaa)">距离 dist（编码单位）</text>
      <text x={12} y={H / 2} fontSize="10" textAnchor="middle" fill="var(--fg, #aaa)" transform={`rotate(-90, 12, ${H / 2})`}>ŷ</text>
      {/* 路径 */}
      <path d={path} fill="none" stroke="var(--viz-series-1, #5aa9ff)" strokeWidth="2" />
      {points.map((p, i) => (
        <g key={i}>
          <circle cx={px(p.dist)} cy={py(p.yhat)} r={3.5} fill="var(--viz-series-1, #5aa9ff)" />
          {i % 2 === 0 && (
            <text x={px(p.dist)} y={py(p.yhat) - 8} fontSize="9" textAnchor="middle" fill="var(--fg, #aaa)">
              {Object.entries(p).filter(([k]) => k !== 'dist' && k !== 'yhat').map(([k, v]) => `${k}=${v.toFixed(2)}`).join(' ')}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}

/** 响应面等值线/驻点图（2 因子）：以编码坐标显示驻点 + 方向 */
function ContourSVG({ stationary, inside, type }: { stationary: Record<string, number>; inside: boolean; type: RsmResult['surface_type'] }) {
  const keys = Object.keys(stationary);
  const W = 240, H = 240, m = 30, R = 80;
  const cx = m + R, cy = m + R;
  const sx = keys.length >= 1 ? stationary[keys[0]] : 0;
  const sy = keys.length >= 2 ? stationary[keys[1]] : 0;
  const px = (v: number) => cx + (v / 1.5) * R;
  const py = (v: number) => cy - (v / 1.5) * R;
  const color = type === 'max' ? 'var(--viz-series-1, #5aa9ff)' : type === 'min' ? 'var(--viz-series-3, #6fdc8c)' : 'var(--viz-series-2, #ff7b72)';

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: 240 }}>
      <rect x={cx - R} y={cy - R} width={2 * R} height={2 * R} fill="none" stroke="var(--border, #555)" strokeDasharray="3,3" />
      <line x1={cx - R} y1={cy} x2={cx + R} y2={cy} stroke="var(--border, #444)" />
      <line x1={cx} y1={cy - R} x2={cx} y2={cy + R} stroke="var(--border, #444)" />
      <text x={cx + R + 2} y={cy + 4} fontSize="8" fill="var(--fg3, #888)">{keys[0] ?? 'x1'}</text>
      <text x={cx - 4} y={cy - R - 2} fontSize="8" textAnchor="end" fill="var(--fg3, #888)">{keys[1] ?? 'x2'}</text>
      {/* 驻点 */}
      <circle cx={px(sx)} cy={py(sy)} r={6} fill={color} stroke="#111" strokeWidth="1" />
      <text x={px(sx) + 8} y={py(sy) + 4} fontSize="9" fill={color} fontWeight="bold">
        ({sx.toFixed(2)}, {sy.toFixed(2)}){inside ? '' : ' ⚠'}
      </text>
      <text x={cx} y={H - 8} fontSize="8" textAnchor="middle" fill="var(--fg3, #888)">
        {inside ? '驻点域内' : '驻点域外（需最陡上升）'}
      </text>
    </svg>
  );
}

export default function RsmAnalysis() {
  const [design, setDesign] = useState<RsmDesign>('ccd');
  const [nFactors, setNFactors] = useState(2);
  const [n0, setN0] = useState(5);
  const [dataMode, setDataMode] = useState<'demo' | 'csv'>('demo');
  const [csvInput, setCsvInput] = useState<string>('');
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RsmResult | null>(null);
  const [rCodeOpen, setRCodeOpen] = useState(false);

  const runAnalysis = useCallback(async () => {
    setStatus('loading');
    setError(null);
    try {
      const handle = await getWebR();

      let factors: string[];
      let dataCode: string;
      if (dataMode === 'demo') {
        factors = Array.from({ length: nFactors }, (_, i) => `x${i + 1}`);
        dataCode = demoDataCode(design, nFactors, n0);
      } else {
        if (!csvInput.trim()) throw new Error('请粘贴含因子列 + y 列的 CSV');
        const clean = csvInput.trim().replace(/`/g, '');
        // 写进 d，检测因子列（除 y 外）
        await handle.webR.evalRVoid(`
          d <- read.csv(text = ${JSON.stringify(clean)}, stringsAsFactors = TRUE);
        `);
        const fctRaw = await handle.webR.evalRString(`paste(setdiff(names(d), "y"), collapse=",")`);
        const detected = fctRaw.trim().split(',').map((s) => s.trim()).filter(Boolean);
        if (detected.length < 2) throw new Error(`CSV 检测到因子列 = [${detected.join(', ')}]，至少 2 个`);
        factors = detected;
        dataCode = 'd';
      }

      const rExpr = buildRsmR(dataCode, factors);
      const json = await handle.webR.evalRString(rExpr);
      const parsed = JSON.parse(json.trim());
      setResult(parsed);
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [dataMode, csvInput, design, nFactors, n0]);

  return (
    <section className="card wide">
      <h2>
        RSM 响应面分析{' '}
        <span className="note">CCD/BB · 二阶拟合 · 典型分析 · lack-of-fit · 最陡上升</span>
      </h2>

      {/* 设计参数 */}
      <div className="form-row" style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
        <label>
          设计：
          <select value={design} onChange={(e) => setDesign(e.target.value as RsmDesign)}>
            <option value="ccd">CCD 中心复合</option>
            <option value="bbd">Box-Behnken</option>
          </select>
        </label>
        <label>
          因子数：
          <input type="number" min={2} max={3} value={nFactors}
            onChange={(e) => setNFactors(+e.target.value)} style={{ width: '3.5em' }} />
        </label>
        <label>
          中心点 n0：
          <input type="number" min={0} max={10} value={n0}
            onChange={(e) => setN0(+e.target.value)} style={{ width: '3.5em' }} />
        </label>
        <label>
          数据：
          <select value={dataMode} onChange={(e) => setDataMode(e.target.value as 'demo' | 'csv')}>
            <option value="demo">Demo（凹曲面）</option>
            <option value="csv">自定义 CSV</option>
          </select>
        </label>
        <button onClick={runAnalysis} disabled={status === 'loading'} className="demo-btn">
          {status === 'loading' ? '⏳ 分析中…' : '▶ 拟合响应面'}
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
          placeholder={`x1,x2,y\n-1.414,-1.414,71.5\n 0, 0,80.0\n 1.414, 1.414,71.8\n...`}
          rows={4}
          style={{ width: '100%', maxWidth: 560, fontFamily: 'monospace', fontSize: '0.82rem', marginBottom: '0.5rem' }}
        />
      )}

      {error && <p className="error">分析失败：{error}</p>}

      {/* 结果 */}
      {result && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: '1rem', marginTop: '0.5rem' }}>
          {/* 典型分析卡片 */}
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.6rem' }}>
            <p style={{ margin: '0 0 0.5rem' }}>
              <SurfaceBadge type={result.surface_type} />{' '}
              <span style={{ fontSize: '0.8rem' }}>· 驻点 {Object.entries(result.stationary).map(([k, v]) => `${k}=${v.toFixed(3)}`).join(', ')}</span>
            </p>
            <p style={{ margin: '0.3rem 0' }}>
              特征值：<code>{result.eigenvalues.map((e) => e.toFixed(3)).join(', ')}</code>
            </p>
            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', marginTop: '0.4rem' }}>
              <ContourSVG stationary={result.stationary} inside={result.inside_region} type={result.surface_type} />
              <div style={{ fontSize: '0.8rem', lineHeight: 1.6 }}>
                <p style={{ margin: 0 }}><strong>R²</strong> = {result.r2.toFixed(4)}</p>
                <p style={{ margin: 0 }}><strong>adj R²</strong> = {result.adj_r2.toFixed(4)}</p>
                <p style={{ margin: '0.3rem 0 0' }}><strong>lack-of-fit</strong>：F = {result.lof.f === null ? '—' : result.lof.f.toFixed(3)}, p = {result.lof.p === null ? '—' : result.lof.p < 0.001 ? '< 0.001' : result.lof.p.toFixed(4)}</p>
                <p style={{ margin: '0.2rem 0 0' }}><strong>纯误差</strong>：df = {result.pure_error.df ?? '—'}, MS = {result.pure_error.ms ?? '—'}</p>
                <p style={{ margin: '0.2rem 0 0' }} className={result.lof.p !== null && result.lof.p > 0.05 ? '' : ''}>
                  {result.lof.p !== null && result.lof.p > 0.05 ? '✓ 拟合良好（LOF 不显著）' : result.lof.p !== null ? '⚠ LOF 显著，模型不足' : '— 无纯误差（无重复中心点）'}
                </p>
              </div>
            </div>
          </div>

          {/* 最陡上升 */}
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.6rem' }}>
            <SteepestSVG points={result.steepest} />
          </div>

          {/* ANOVA 表 */}
          <div style={{ border: '1px solid var(--border, #444)', borderRadius: 6, padding: '0.6rem' }}>
            <p style={{ margin: '0 0 0.4rem', fontSize: '0.82rem' }}>ANOVA（二阶模型）</p>
            <div style={{ overflowX: 'auto', maxHeight: 260 }}>
              <table className="modules" style={{ fontSize: '0.78rem', width: '100%' }}>
                <thead>
                  <tr><th>项</th><th>df</th><th>SS</th><th>MS</th><th>F</th><th>p</th></tr>
                </thead>
                <tbody>
                  {result.anova.map((a, i) => {
                    const sigP = a.p !== null && a.p < 0.05;
                    return (
                      <tr key={i} style={{ background: sigP ? 'color-mix(in srgb, var(--viz-series-1, #5aa9ff) 12%, transparent)' : undefined }}>
                        <td>{a.term}</td><td>{a.df}</td>
                        <td>{a.ss.toFixed(4)}</td><td>{a.ms.toFixed(4)}</td>
                        <td>{a.f === null ? '—' : a.f.toFixed(3)}</td>
                        <td>{a.p === null ? '—' : a.p < 0.001 ? '< 0.001' : a.p.toFixed(4)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {status === 'idle' && (
        <p className="hint" style={{ marginTop: '0.5rem' }}>
          设置设计类型 / 因子数 / 中心点 → 点击「拟合响应面」→ 得到二阶模型典型分析（驻点 + 特征值 + 曲面类型）、
          lack-of-fit F 检验、最陡上升路径和 ANOVA。<br />
          Demo：CCD 2 因子 + 凹曲面（最大驻点在域内），可对比真值 x₁≈-0.75、x₂≈-1。
        </p>
      )}

      <RCodeModal
        open={rCodeOpen}
        onClose={() => setRCodeOpen(false)}
        title={`RSM 响应面分析 · ${design.toUpperCase()} ${nFactors} 因子`}
        code={genRsmAnalysisR({ design, nFactors, n0, response: 'y' })}
        filename={`rsm_${design}_${nFactors}f`}
      />
    </section>
  );
}
