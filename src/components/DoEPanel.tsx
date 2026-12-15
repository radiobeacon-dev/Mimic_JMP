// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DOE 设计向导 —— 面向制造业/研发工程师的经典试验设计面板。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「DOE 设计向导」。
//
// 子面板（tab 切换）：
//   · 筛选设计：全因子（full factorial）/ 2 水平部分因子（FrF2）/ Plackett-Burman / Definitive Screening
//   · 响应面：CCD / Box-Behnken（rsm）
//   · 设计诊断：别名结构、设计矩阵、相关性、运行表导出
//
// 调用 webR（浏览器 R 运行时）执行 R 代码生成设计矩阵；
// 数据不进 R/Pyodide（架构原则①）——设计矩阵生成后导出 CSV 给用户。
import { useState } from 'react';
import { getWebR, type WebRHandle } from '../lib/webrRuntime';
import { genDoEDesignR, describeDoEDesign, type DesignFamily, type DesignKind, type DesignParams } from '../lib/rScript';
import { generateDsd, genDsdR, type DsdFactor, type DsdDesign } from '../lib/doe/dsd';
import { findConferenceOrder } from '../lib/doe/conferenceMatrix';
import {
  generateCustomDesign, assembleCustomDesign, genCustomDesignR, normalizeCustomFactors,
  buildTermSpecs, termColumnCount, customAlgDesignRExpr, parseDesignCsv, shuffleDesignRows,
  decodeCodedDesign,
  type CustomFactor, type CustomFactorType, type CustomDesignResult,
} from '../lib/doe/custom';
import RCodeModal from './RCodeModal';
import CorrPlot from './CorrPlot';

type ScreeningKind = 'full-factorial' | 'frf2' | 'pb' | 'dopt' | 'dsd';
type ResponseKind = 'ccd' | 'bbd';
type PanelFamily = DesignFamily | 'custom';

const DESIGN_FAMILIES: { id: PanelFamily; label: string; hint: string }[] = [
  { id: 'screening', label: '筛选设计', hint: '全因子 · FrF2 · PB' },
  { id: 'response', label: '响应面', hint: 'CCD · Box-Behnken' },
  { id: 'custom', label: '自定义设计', hint: '候选集 · D/I-optimal' },
];


const INITIAL_PARAMS: DesignParams = { factors: 3, levels: 2, runs: 8, replicates: 0 };

interface DesignResult {
  /** R 生成的设计矩阵 CSV 字符串（含表头）。 */
  csv: string;
  /** 行数（含表头）。 */
  rows: number;
  /** 设计说明。 */
  description: string;
}

interface DsdFactorRow {
  name: string;
  low: string;
  mid: string;
  high: string;
}

function toDsdFactors(rows: DsdFactorRow[]): DsdFactor[] {
  return rows.map((r, i) => {
    const low = r.low.trim() === '' ? undefined : Number(r.low);
    const high = r.high.trim() === '' ? undefined : Number(r.high);
    const mid = r.mid.trim() === '' ? undefined : Number(r.mid);
    const bad = (v: number | undefined) => v !== undefined && !Number.isFinite(v);
    if (bad(low) || bad(mid) || bad(high)) {
      throw new Error(`因子 ${r.name || `F${i + 1}`} 的水平值不是有效数字`);
    }
    if (low !== undefined && high !== undefined && low >= high) {
      throw new Error(`因子 ${r.name || `F${i + 1}`} 的低水平必须小于高水平`);
    }
    return { name: r.name.trim() || `F${i + 1}`, low, mid, high };
  });
}

const DSD_FACTOR_COLORS = ['#5aa9ff', '#ffb454', '#6fd47a', '#e06c9f', '#b48cf2', '#4fd1c5'];

// ---- Custom Design 因子编辑行 ----
interface CustomFactorRow {
  name: string;
  type: CustomFactorType;
  low: string;
  high: string;
  values: string; // 离散数值：逗号分隔
  labels: string; // 分类：逗号分隔
}

function customDefaults(name: string): CustomFactorRow {
  return { name, type: 'continuous', low: '', high: '', values: '', labels: '' };
}

function toCustomFactors(rows: CustomFactorRow[]): CustomFactor[] {
  return rows.map((r, i) => {
    const name = r.name.trim() || `F${i + 1}`;
    if (r.type === 'continuous') {
      return { name, type: 'continuous', low: Number(r.low), high: Number(r.high) };
    }
    if (r.type === 'discrete') {
      const values = r.values.split(/[,，\s]+/).filter((s) => s !== '').map(Number);
      return { name, type: 'discrete', values };
    }
    const labels = r.labels.split(/[,，\s]+/).filter((s) => s !== '');
    return { name, type: 'categorical', labels };
  });
}

export default function DoEPanel() {
  const [family, setFamily] = useState<PanelFamily>('screening');
  const [kind, setKind] = useState<DesignKind | ScreeningKind>('frf2');
  const [params, setParams] = useState<DesignParams>(INITIAL_PARAMS);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DesignResult | null>(null);
  const [webRInfo, setWebRInfo] = useState<{ initMs: number; rlibMounted: boolean; pkgCount: number } | null>(null);
  const [rCodeOpen, setRCodeOpen] = useState(false);
  // ---- DSD（纯 JS 内核，不走 webR）----
  const [dsdFactors, setDsdFactors] = useState<DsdFactorRow[]>(
    Array.from({ length: 4 }, (_, i) => ({ name: String.fromCharCode(65 + i), low: '', mid: '', high: '' })),
  );
  const [dsdCenter, setDsdCenter] = useState(0);
  const [dsdRandomize, setDsdRandomize] = useState(true);
  const [dsdDesign, setDsdDesign] = useState<DsdDesign | null>(null);
  // ---- Custom Design（JS 坐标交换 + R AlgDesign 双引擎）----
  const [cdFactors, setCdFactors] = useState<CustomFactorRow[]>([
    { ...customDefaults('A'), low: '', high: '' },
    { ...customDefaults('B'), low: '', high: '' },
    { ...customDefaults('C'), low: '', high: '' },
  ]);
  const [cdInteractions, setCdInteractions] = useState(false);
  const [cdQuadratic, setCdQuadratic] = useState(false);
  const [cdRuns, setCdRuns] = useState(12);
  const [cdEngine, setCdEngine] = useState<'js' | 'r'>('js');
  const [cdRandomize, setCdRandomize] = useState(true);
  const [customDesign, setCustomDesign] = useState<CustomDesignResult | null>(null);

  const isDsd = family === 'screening' && kind === 'dsd';
  const isCustom = family === 'custom';

  function generateDsdLocal() {
    setStatus('loading');
    setError(null);
    try {
      const factors = toDsdFactors(dsdFactors);
      const design = generateDsd({
        factors,
        extraCenterPoints: dsdCenter,
        randomize: dsdRandomize,
      });
      setDsdDesign(design);
      setResult({ csv: design.csv, rows: design.runs, description: design.description });
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setDsdDesign(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function buildCustomOptions() {
    const factors = toCustomFactors(cdFactors);
    normalizeCustomFactors(factors); // 早失败：给用户级错误消息
    return {
      factors,
      model: { interactions: cdInteractions, quadratic: cdQuadratic },
      runs: cdRuns,
      seed: 42,
      randomize: cdRandomize,
    };
  }

  async function generateCustom() {
    setStatus('loading');
    setError(null);
    try {
      const opts = buildCustomOptions();
      if (cdEngine === 'js') {
        const design = generateCustomDesign(opts);
        setCustomDesign(design);
        setResult({ csv: design.csv, rows: design.runs, description: design.description });
        setStatus('ready');
        return;
      }
      // R 引擎：AlgDesign optFederov（ Federov 交换，与 JS 坐标交换独立实现）
      const handle: WebRHandle = await getWebR();
      setWebRInfo({ initMs: handle.initMs, rlibMounted: handle.rlibMounted, pkgCount: handle.pkgCount });
      const csvOut = await handle.webR.evalRString(customAlgDesignRExpr(opts));
      const norm = normalizeCustomFactors(opts.factors);
      // AlgDesign 在编码空间跑（±1 对称），回译实际值 + snap 消除浮点漂移
      let designRows = decodeCodedDesign(parseDesignCsv(csvOut, norm.length), norm);
      // AlgDesign 输出按选点顺序，随机化在 JS 侧按 seed 确定性打乱
      if (cdRandomize) designRows = shuffleDesignRows(designRows, (opts.seed ?? 42) ^ 0x5bf03635);
      const design = assembleCustomDesign(opts, designRows, 'r');
      setCustomDesign(design);
      setResult({ csv: design.csv, rows: design.runs, description: design.description });
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setCustomDesign(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function generate() {
    if (isCustom) { await generateCustom(); return; }
    if (isDsd) { generateDsdLocal(); return; }
    setStatus('loading');
    setError(null);
    try {
      const handle: WebRHandle = await getWebR();
      setWebRInfo({ initMs: handle.initMs, rlibMounted: handle.rlibMounted, pkgCount: handle.pkgCount });

      const code = genDoEDesignR(family, kind as DesignKind, params);
      const description = describeDoEDesign(family, kind as DesignKind, params);
      // webR 的 evalRString 只返回「求值结果打印到 stdout 的文本」，不捕获任意连接输出。
      // write.csv 默认写 file=""（stdout），故须包进 capture.output 才能把 CSV 行抓到返回值。
      // makeRCode 的 code 末尾求值出数据框 d，因此整体包进 local({...})，最后一条表达式
      // 用 capture.output(write.csv(d)) 返回 CSV 字符串。
      const rExpr = [
        'local({',
        '  set.seed(2026)',
        ...code.split('\n').map((l) => '  ' + l),
        '  paste(capture.output(write.csv(d, row.names = FALSE)), collapse = "\\n")',
        '})',
      ].join('\n');
      const csv = await handle.webR.evalRString(rExpr);
      const lines = csv.trim().split('\n');
      if (lines.length < 2) {
        throw new Error(`R 返回空结果（${csv.length} 字符）：${csv.slice(0, 160)}`);
      }
      setResult({ csv, rows: lines.length - 1, description });
      setStatus('ready');
    } catch (e) {
      setStatus('error');
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function exportCsv() {
    if (!result) return;
    const blob = new Blob([result.csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = isCustom ? 'custom_design.csv' : `doe_${family}_${kind}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  /** DSD：按运行顺序输出编码矩阵（−1/0/+1）+ 附加列，供 DsdAnalysisPanel 回灌分析。 */
  function exportCodedCsv() {
    if (!dsdDesign) return;
    const names = dsdDesign.factors.map((f) => f.name);
    const lines = dsdDesign.runOrder.map((ri, i) =>
      [i + 1, ...dsdDesign.coded[ri]].join(','),
    );
    const csv = [['Run', ...names].join(','), ...lines].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dsd_${names.length}f_coded.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const availableKinds: { id: ScreeningKind | ResponseKind; label: string; hint: string }[] =
    family === 'screening'
      ? [
          { id: 'full-factorial', label: '全因子', hint: 'full.factorial' },
          { id: 'frf2', label: 'FrF2', hint: '部分因子 · 2 水平' },
          { id: 'pb', label: 'Plackett-Burman', hint: '主效应筛选' },
          { id: 'dsd', label: 'DSD', hint: '确定筛选 · 3 水平 · 纯 JS' },
          { id: 'dopt', label: 'D-optimal', hint: 'AlgDesign' },
        ]
      : [
          { id: 'ccd', label: 'CCD', hint: '中心复合设计' },
          { id: 'bbd', label: 'Box-Behnken', hint: '三水平因子设计' },
        ];

  const csvRows = result?.csv.trim().split('\n') ?? [];
  const header = csvRows[0] ?? '';
  const bodyRows = csvRows.slice(1, 101); // 最多显示 100 行，防 UI 卡顿

  return (
    <section className="card wide">
      <h2>
        DOE 设计向导{' '}
        <span className="note">
          webR 浏览器 R · FrF2 / rsm / AlgDesign · DSD 纯 JS 内核 · 零联网装包
        </span>
      </h2>

      {/* 状态条 */}
      {webRInfo && (
        <p className="hint">
          webR 就绪 · 初始化 {webRInfo.initMs.toFixed(0)} ms · 预置包{' '}
          {webRInfo.rlibMounted ? '已挂载' : '未挂载（仅内置）'} · 包数 {webRInfo.pkgCount}
        </p>
      )}

      {/* 设计类型 */}
      <div className="form-row" style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
        {DESIGN_FAMILIES.map((f) => (
          <label key={f.id} style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
            <input
              type="radio"
              name="family"
              checked={family === f.id}
              onChange={() => {
                setFamily(f.id);
                setKind(f.id === 'screening' ? 'frf2' : f.id === 'response' ? 'ccd' : kind);
              }}
            />
            <span>
              <strong>{f.label}</strong> <span className="note">{f.hint}</span>
            </span>
          </label>
        ))}
      </div>

      {/* 具体设计类型（自定义设计有独立编辑器，不显示按钮行） */}
      {!isCustom && (
      <div className="form-row" style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.5rem' }}>
        {availableKinds.map((k) => (
          <button
            key={k.id}
            onClick={() => setKind(k.id as never)}
            className={`demo-btn ${kind === k.id ? 'active' : ''}`}
            style={{
              background: kind === k.id ? 'var(--accent, #5aa9ff)' : 'var(--bg2, #222)',
              color: kind === k.id ? '#fff' : 'inherit',
            }}
          >
            {k.label}
            <span className="note" style={{ marginLeft: '0.3em' }}>{k.hint}</span>
          </button>
        ))}
      </div>
      )}

      {/* Custom Design：因子定义编辑器 */}
      {isCustom && (
        <div style={{ marginTop: '0.75rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.4rem', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '0.9rem' }}>因子（2–15 个：连续=低/高 → 3 点网格；离散=数值列表；分类=标签列表）</strong>
            <button
              className="demo-btn"
              disabled={cdFactors.length >= 15}
              data-testid="cd-add-factor"
              onClick={() => setCdFactors([...cdFactors, customDefaults(String.fromCharCode(65 + cdFactors.length))])}
            >＋ 添加因子</button>
            <button
              className="demo-btn"
              disabled={cdFactors.length <= 2}
              onClick={() => setCdFactors(cdFactors.slice(0, -1))}
            >－ 删除末行</button>
          </div>
          <table className="modules" style={{ fontSize: '0.85rem' }}>
            <thead>
              <tr>
                <th style={{ width: '3em' }}>#</th>
                <th>名称</th>
                <th>类型</th>
                <th>水平定义</th>
              </tr>
            </thead>
            <tbody>
              {cdFactors.map((f, i) => (
                <tr key={i} data-testid={`cd-factor-${i}`}>
                  <td style={{ color: DSD_FACTOR_COLORS[i % DSD_FACTOR_COLORS.length] }}>{i + 1}</td>
                  <td>
                    <input value={f.name} placeholder={`F${i + 1}`} style={{ width: '7em' }}
                      onChange={(e) => setCdFactors(cdFactors.map((r, j) => j === i ? { ...r, name: e.target.value } : r))} />
                  </td>
                  <td>
                    <select value={f.type} style={{ width: '7.5em' }}
                      onChange={(e) => setCdFactors(cdFactors.map((r, j) => j === i ? { ...r, type: e.target.value as CustomFactorType } : r))}>
                      <option value="continuous">连续</option>
                      <option value="discrete">离散数值</option>
                      <option value="categorical">分类</option>
                    </select>
                  </td>
                  <td>
                    {f.type === 'continuous' && (
                      <>
                        低 <input type="number" value={f.low} placeholder="0" style={{ width: '6em' }}
                          onChange={(e) => setCdFactors(cdFactors.map((r, j) => j === i ? { ...r, low: e.target.value } : r))} />
                        {' '}高 <input type="number" value={f.high} placeholder="100" style={{ width: '6em' }}
                          onChange={(e) => setCdFactors(cdFactors.map((r, j) => j === i ? { ...r, high: e.target.value } : r))} />
                        <span className="note"> → 3 点网格</span>
                      </>
                    )}
                    {f.type === 'discrete' && (
                      <input value={f.values} placeholder="1, 2, 5, 10" style={{ width: '22em' }}
                        onChange={(e) => setCdFactors(cdFactors.map((r, j) => j === i ? { ...r, values: e.target.value } : r))} />
                    )}
                    {f.type === 'categorical' && (
                      <input value={f.labels} placeholder="低, 中, 高（或 L, M, H）" style={{ width: '22em' }}
                        onChange={(e) => setCdFactors(cdFactors.map((r, j) => j === i ? { ...r, labels: e.target.value } : r))} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* 模型项 + 运行参数 */}
          <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginTop: '0.6rem', alignItems: 'center' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
              <input type="checkbox" checked={cdInteractions}
                onChange={(e) => setCdInteractions(e.target.checked)} />
              二因子交互 (2FI)
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
              <input type="checkbox" checked={cdQuadratic}
                onChange={(e) => setCdQuadratic(e.target.checked)} />
              二次项（数值因子）
            </label>
            <label>
              Runs：<input type="number" min={4} max={100} value={cdRuns} data-testid="cd-runs"
                onChange={(e) => setCdRuns(Math.max(1, Math.min(100, +e.target.value || 0)))}
                style={{ width: '4em' }} />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
              引擎
              <select value={cdEngine} data-testid="cd-engine"
                onChange={(e) => setCdEngine(e.target.value as 'js' | 'r')}>
                <option value="js">JS 坐标交换（即时）</option>
                <option value="r">R AlgDesign（webR）</option>
              </select>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
              <input type="checkbox" checked={cdRandomize}
                onChange={(e) => setCdRandomize(e.target.checked)} />
              随机化运行顺序
            </label>
          </div>
          {(() => {
            try {
              const nf = normalizeCustomFactors(toCustomFactors(cdFactors));
              const terms = buildTermSpecs(nf, { interactions: cdInteractions, quadratic: cdQuadratic });
              const p = termColumnCount(nf, terms);
              const candCount = nf.reduce((acc, f) => acc * f.levelCount, 1);
              return (
                <p className="hint" data-testid="cd-model-hint">
                  模型 {terms.length} 项 / {p} 列（+ 截距）· 候选集 {candCount} 点 ·
                  最少 {p + 1} runs{cdRuns < p + 1 ? ` —— ⚠ Runs 不足，至少 ${p + 1}` : ''}
                </p>
              );
          } catch {
            return <p className="hint" data-testid="cd-model-hint">请先填写因子（连续需低{'<'}高；离散/分类 ≥2 水平）</p>;
          }
          })()}
        </div>
      )}

      {/* 参数输入（筛选/响应面） */}
      {!isCustom && (
      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginTop: '0.75rem' }}>
        {!isDsd && (
          <>
            <label>
              因子数：<input
                type="number" min={2} max={20} value={params.factors}
                onChange={(e) => setParams({ ...params, factors: +e.target.value })}
                style={{ width: '4em' }}
              />
            </label>
            <label>
              水平数：<input
                type="number" min={2} max={5} value={params.levels}
                onChange={(e) => setParams({ ...params, levels: +e.target.value })}
                style={{ width: '4em' }}
              />
            </label>
          </>
        )}
        {(!isDsd && (kind === 'frf2' || kind === 'pb' || kind === 'dopt')) && (
          <label>
            Runs：<input
              type="number" min={4} max={128} value={params.runs}
              onChange={(e) => setParams({ ...params, runs: +e.target.value })}
              style={{ width: '4em' }}
            />
          </label>
        )}
        {family === 'response' && !isDsd && (
          <label>
            中心点数：<input
              type="number" min={0} max={10} value={params.replicates}
              onChange={(e) => setParams({ ...params, replicates: +e.target.value })}
              style={{ width: '4em' }}
            />
          </label>
        )}
        {isDsd && (
          <>
            <label>
              附加中心点：<input
                type="number" min={0} max={10} value={dsdCenter}
                onChange={(e) => setDsdCenter(Math.max(0, Math.min(10, +e.target.value)))}
                style={{ width: '4em' }}
              />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.3em' }}>
              <input
                type="checkbox" checked={dsdRandomize}
                onChange={(e) => setDsdRandomize(e.target.checked)}
              />
              随机化运行顺序
            </label>
          </>
        )}
        <button onClick={generate} disabled={status === 'loading' || (isDsd && (dsdFactors.length < 2 || dsdFactors.length > 20))} className="demo-btn">
          {status === 'loading' ? '⏳ 生成中…' : '▶ 生成设计'}
        </button>
        <button onClick={() => setRCodeOpen(true)} className="demo-btn" style={{ background: 'var(--bg3, #333)' }}>
          📝 查看 R 代码
        </button>
      </div>
      )}
      {isCustom && (
      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginTop: '0.75rem' }}>
        <button onClick={generate} disabled={status === 'loading'} className="demo-btn" data-testid="cd-generate">
          {status === 'loading' ? '⏳ 生成中…' : '▶ 生成设计'}
        </button>
        <button onClick={() => setRCodeOpen(true)} className="demo-btn" style={{ background: 'var(--bg3, #333)' }}>
          📝 查看 R 代码
        </button>
      </div>
      )}

      {/* DSD 因子编辑表 */}
      {isDsd && (
        <div style={{ marginTop: '0.75rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.4rem' }}>
            <strong style={{ fontSize: '0.9rem' }}>DSD 因子（2–20 个，三水平 ±1/0 可填实际值）</strong>
            <button
              className="demo-btn"
              disabled={dsdFactors.length >= 20}
              onClick={() => setDsdFactors([...dsdFactors, { name: String.fromCharCode(65 + dsdFactors.length), low: '', mid: '', high: '' }])}
            >＋ 添加因子</button>
            <button
              className="demo-btn"
              disabled={dsdFactors.length <= 2}
              onClick={() => setDsdFactors(dsdFactors.slice(0, -1))}
            >－ 删除末行</button>
          </div>
          <table className="modules" style={{ fontSize: '0.85rem' }}>
            <thead>
              <tr>
                <th style={{ width: '3em' }}>#</th>
                <th>名称</th>
                <th>低水平 (−1)</th>
                <th>中水平 (0)</th>
                <th>高水平 (+1)</th>
              </tr>
            </thead>
            <tbody>
              {dsdFactors.map((f, i) => (
                <tr key={i}>
                  <td style={{ color: DSD_FACTOR_COLORS[i % DSD_FACTOR_COLORS.length] }}>{i + 1}</td>
                  <td>
                    <input value={f.name} placeholder={`F${i + 1}`} style={{ width: '8em' }}
                      onChange={(e) => setDsdFactors(dsdFactors.map((r, j) => j === i ? { ...r, name: e.target.value } : r))} />
                  </td>
                  {(['low', 'mid', 'high'] as const).map((k) => (
                    <td key={k}>
                      <input type="number" value={f[k]} placeholder="留空=编码值" style={{ width: '7em' }}
                        onChange={(e) => setDsdFactors(dsdFactors.map((r, j) => j === i ? { ...r, [k]: e.target.value } : r))} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {(() => {
            const m = dsdFactors.length;
            try {
              const { q, order, fakeFactors } = findConferenceOrder(m);
              return (
                <p className="hint">
                  {m} 因子 → conference 阶 {order}（q={q}）
                  {fakeFactors > 0 ? ` · 假因子删列 ${fakeFactors}` : ' · 精确匹配'}
                  {' · '}设计 {2 * order + 1 + dsdCenter} runs
                </p>
              );
            } catch {
              return null;
            }
          })()}
        </div>
      )}

      {/* 错误 */}
      {error && <p className="error">生成失败：{error}</p>}

      {/* 结果 */}
      {result && (
        <>
          <p className="hint" style={{ marginTop: '0.75rem' }}>
            {result.description} · {result.rows} runs
          </p>
          <button onClick={exportCsv} className="demo-btn" style={{ marginBottom: '0.5rem' }}>
            ⬇ 导出 CSV
          </button>
          {isDsd && dsdDesign && (
            <button
              onClick={exportCodedCsv}
              className="demo-btn"
              style={{ marginBottom: '0.5rem', marginLeft: '0.4rem', background: 'var(--bg3, #333)' }}
            >
              ⬇ 导出编码 CSV（−1/0/+1，供 DSD 分析）
            </button>
          )}
          {isCustom && customDesign && (
            <button
              onClick={() => {
                const blob = new Blob([customDesign.codedCsv], { type: 'text/csv;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `custom_${customDesign.factors.length}f_coded.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="demo-btn"
              data-testid="cd-export-coded"
              style={{ marginBottom: '0.5rem', marginLeft: '0.4rem', background: 'var(--bg3, #333)' }}
            >
              ⬇ 导出编码 CSV（对称编码/分类索引）
            </button>
          )}
          {isCustom && customDesign && (
            <div className="card" data-testid="cd-diagnostics" style={{ marginTop: '0.5rem', padding: '0.6rem 0.8rem' }}>
              <strong style={{ fontSize: '0.9rem' }}>设计诊断</strong>
              <p style={{ margin: '0.4rem 0 0.2rem' }}>
                D-efficiency：<strong data-testid="cd-deff">
                  {customDesign.dEff === null ? '奇异（秩亏）' : `${(customDesign.dEff * 100).toFixed(2)}%`}
                </strong>
                {' · '}A-efficiency：{customDesign.aEff === null ? '—' : `${(customDesign.aEff * 100).toFixed(2)}%`}
                {' · '}引擎：{customDesign.engine === 'js' ? 'JS 坐标交换' : 'AlgDesign optFederov'}
              </p>
              <p className="note" style={{ margin: '0.2rem 0' }}>
                D-eff 含截距口径 = AlgDesign des$D（导出 R 代码 des$D÷100 与此相等）。
                100% = 正交满秩（如 2 水平全因子饱和设计）。
              </p>
              <p style={{ margin: '0.4rem 0 0.2rem' }} data-testid="cd-gwlp">
                GWLP：A1={customDesign.g.a[1].toFixed(2)} · A2={customDesign.g.a[2]?.toFixed(2) ?? '—'} ·
                A3={customDesign.g.a[3]?.toFixed(2) ?? '—'} ·
                广义分辨率 {customDesign.g.generalizedResolution.toFixed(2)}
              </p>
              <p className="note" style={{ margin: '0.2rem 0' }}>
                GWLP 按选中设计实际出现的因子水平计算（Xu &amp; Wu 2001 标准）；分辨率越高别名越少。
              </p>
              <div style={{ marginTop: '0.5rem' }} data-testid="cd-corrplot">
                <CorrPlot
                  labels={customDesign.xLabels}
                  corr={customDesign.corr}
                  title={`模型项相关性（Pearson，${customDesign.p} 列）`}
                />
                <p className="note" style={{ margin: '0.1rem 0 0' }}>
                  {customDesign.corr.worstPair
                    ? <>最强相关：<strong>{customDesign.corr.worstPair[0]} × {customDesign.corr.worstPair[1]}</strong>（|r| = {customDesign.corr.maxOffdiag.toFixed(3)}）</>
                    : customDesign.p > 1
                      ? '模型项两两正交（|r| = 0，系数估计互不干扰）'
                      : '单一模型列'}
                  {customDesign.corr.hasConstCol ? ' · 存在常数列（如 2 水平因子的平方列），相关无定义、按 0 显示' : ''}
                  。|r| 高 = 该项系数估计方差膨胀（VIF 高）。
                </p>
              </div>
            </div>
          )}
          <div style={{ overflowX: 'auto', maxHeight: '400px' }}>
            <table className="modules" style={{ fontSize: '0.85rem' }}>
              <thead>
                <tr>
                  {header.split(',').map((c, i) => (
                    <th key={i}>{c.replace(/"/g, '')}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {bodyRows.map((row, ri) => (
                  <tr key={ri}>
                    {row.split(',').map((cell, ci) => (
                      <td key={ci}>{cell.replace(/"/g, '')}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.rows > 100 && (
            <p className="hint">表格仅显示前 100 行；CSV 导出含全部 {result.rows} 行。</p>
          )}
        </>
      )}

      {!result && status === 'idle' && (
        <p className="hint" style={{ marginTop: '0.75rem' }}>
          {isDsd ? (
            <>
              DSD（Definitive Screening Design，Jones &amp; Nachtsheim 2011）：三水平筛选设计，
              一轮试验同时估计<strong>主效应 + 二次效应</strong>；折叠结构保证主效应与全部二因子交互严格正交。
              纯 JS 内核即时生成，不加载 webR。导出 CSV 给车间，回数据后在「分析」tab 拟合。
            </>
          ) : isCustom ? (
            <>
              自定义设计（对应 JMP Custom Design 工作流）：定义因子（连续/离散数值/分类）→
              勾选模型项（2FI/二次）→ 候选集全组合 → 最优选点。JS 引擎即时；R 引擎走 AlgDesign
              optFederov（Federov 交换，独立实现，效率同口径可比）。生成后附 D-eff / GWLP 诊断，
              导出 CSV 或含双轨工作流的 R 代码。
            </>
          ) : (
            <>
              选择设计类型 → 设置因子数 / 水平数 → 点击「生成设计」→ 导出 CSV 给车间/实验室。
              <br />
              首次生成需要加载 webR 运行时（约 10-20 秒），之后复用单例。
            </>
          )}
        </p>
      )}

      <RCodeModal
        open={rCodeOpen}
        onClose={() => setRCodeOpen(false)}
        title={isCustom
          ? `DOE 设计 · ${customDesign ? customDesign.description : '自定义设计（请先生成设计）'}`
          : isDsd
            ? `DOE 设计 · ${dsdDesign ? dsdDesign.description : 'DSD（请先生成设计）'}`
            : `DOE 设计 · ${describeDoEDesign(family, kind as DesignKind, params)}`}
        code={isCustom
          ? (customDesign ? genCustomDesignR(customDesign) : '# 请先点击「生成设计」（JS 或 R 引擎均可）')
          : isDsd
            ? (dsdDesign ? genDsdR(dsdDesign) : '# 请先点击「生成设计」')
            : genDoEDesignR(family, kind as DesignKind, params)}
        filename={isCustom ? 'custom_design' : `doe_${family}_${kind}`}
      />
    </section>
  );
}
