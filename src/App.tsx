// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useMemo, useState } from 'react';
import { fetchAppInfo, isTauriRuntime, type AppInfo } from './lib/tauri';
import { probeRuntime, type RuntimeCapabilities } from './lib/capabilities';
import { SelectionStore } from './lib/selection';
import LinkedBrushingDemo from './components/LinkedBrushingDemo';
import VegaLinkedView from './components/VegaLinkedView';
import DataTable from './components/DataTable';
import MjmpPanel from './components/MjmpPanel';
import GraphBuilder from './components/GraphBuilder';
import ReportExport from './components/ReportExport';
import DataImportPanel from './components/DataImportPanel';
import DataCleanPanel from './components/DataCleanPanel';
import AnalysisPanel from './components/AnalysisPanel';
import ProfilerModal from './components/ProfilerModal';
import MultiResponseProfiler from './components/MultiResponseProfiler';
import QualityPanel from './components/QualityPanel';
import DoEPanel from './components/DoEPanel';
import DoEAnalysis from './components/DoEAnalysis';
import DsdAnalysisPanel from './components/DsdAnalysisPanel';
import RsmAnalysis from './components/RsmAnalysis';
import DesignDiagnostics from './components/DesignDiagnostics';
import PredictPanel from './components/PredictPanel';
import ModelComparePanel from './components/ModelComparePanel';
import AdvancedModelPanel from './components/AdvancedModelPanel';
import ScreeningPanel from './components/ScreeningPanel';
import ReliabilityPanel from './components/ReliabilityPanel';
import ReliabilityAdvancedPanel from './components/ReliabilityAdvancedPanel';
import TimeSeriesPanel from './components/TimeSeriesPanel';

const MODULES = [
  { name: '数据表 / 导入', phase: 'Phase 1', desc: 'CSV / Parquet → DuckDB-Wasm', state: '内核+UI 已实现' },
  { name: '数据清洗', phase: 'Phase 1', desc: '缺失 / 离群 / 重复检测 + 批量处理（Screen data）', state: '内核+UI 已实现' },
  { name: 'Graph Builder', phase: 'Phase 1', desc: '拖拽变量槽位 → Vega-Lite 即时出图', state: '内核+UI 已实现' },
  { name: 'Linked Brushing', phase: 'Phase 1', desc: '全局单一 selection store，跨视图联动', state: '内核已验证' },
  { name: '分析（可配置）', phase: 'Phase 1', desc: 'JMP 风格：选 Y/X + 类型 → 出图 + 摘要（Distribution/Fit/Corr/Box，含回归 R²/F/p + 95% CI）', state: '内核+UI 已实现' },
  { name: '.mjmp 单文件', phase: 'Phase 1', desc: 'ZIP 容器：数据 + 分析规格 + 结果 + 布局', state: '内核+UI 已实现' },
  { name: '导出 HTML 报告', phase: 'Phase 1', desc: '自包含交互式报告，无需装软件查看筛选', state: '内核+UI 已实现' },
  { name: 'DOE 设计向导', phase: 'Phase 2', desc: 'FrF2 / rsm / AlgDesign', state: '内核+UI 已实现' },
  { name: 'DOE 效应分析', phase: 'Phase 2', desc: '主效应 / 交互 / Lenth PSE 半正态 / ANOVA', state: '内核+UI 已实现' },
  { name: 'RSM 响应面分析', phase: 'Phase 2', desc: 'CCD/BB · 二阶拟合 · 典型分析 · lack-of-fit · 最陡上升', state: '内核+UI 已实现' },
  { name: 'DOE 设计诊断', phase: 'Phase 2', desc: '别名结构 · Taguchi 参数设计 · 设计矩阵导出', state: '内核+UI 已实现' },
  { name: '多响应 Profiler', phase: 'Phase 2', desc: 'Derringer-Suich 复合期望 · 蒙特卡洛 · what-if', state: '内核+UI 已实现' },
  { name: '质量工程 / SPC', phase: 'Phase 2', desc: 'qcc 控制图与过程能力', state: '依赖已验证' },
  { name: '预测建模', phase: 'Phase 3', desc: 'Pyodide + scikit-learn · 线性/逻辑/树/森林/KNN/NB/MLP · 训练/测试分割 · 混淆矩阵', state: '内核+UI 已实现' },
  { name: '模型比较', phase: 'Phase 3', desc: 'Pyodide + scikit-learn · K 折交叉验证 · ROC/AUC（OvR 宏平均）· 多模型公平对比', state: '内核+UI 已实现' },
  { name: '高级建模', phase: 'Phase 3', desc: 'Pyodide + sklearn GP + statsmodels MixedLM · GP 预测带 · 随机截距混合模型（REML）', state: '内核+UI 已实现' },
  { name: '响应筛选', phase: 'Phase 3', desc: 'Pyodide + scikit-learn · RF 特征重要性 + LASSO 稀疏系数 + Pearson 相关性 · 三视角排序', state: '内核+UI 已实现' },
  { name: '时间序列 ARIMA', phase: 'Phase 3', desc: 'Pyodide + statsmodels · ARIMA(p,d,q) · AIC/BIC · 预测 + 95% CI · Ljung-Box 残差检验', state: '内核+UI 已实现' },
  { name: '可靠性 / 生存分析', phase: 'Phase 3', desc: 'Pyodide + statsmodels.duration · Kaplan-Meier + Greenwood CI · Weibull/对数正态/Gamma 右删失 MLE · Cox 比例风险 · Arrhenius ALT', state: '内核+UI 已实现' },
];

const PRINCIPLES = [
  ['数据不进 WASM，聚合结果才进', 'DuckDB-Wasm 承担大数据处理，通过 Arrow 把已聚合/已筛选结果送进 R / Pyodide，绕开 WASM 4GB 上限。'],
  ['联动状态是全局单一数据源', '所有图表订阅同一个 selection store（global / union / intersect），框选 → 重查 → 全视图刷新。'],
  ['两阶段执行', '.init() 瞬时搭结果表骨架，.run() 在 Worker 异步重算，保证 UI 永不卡死。'],
];

// ── 顶部菜单 / 标签页 ────────────────────────────────────────────────────
// 面板按功能分组进菜单，点菜单才显示对应面板（JMP 多窗口形态，单屏不再一长串滚动）。
type TabId = 'overview' | 'data' | 'analysis' | 'linked' | 'doe' | 'quality' | 'predict' | 'timeseries' | 'reliability' | 'report';

const TABS: { id: TabId; label: string; hint: string }[] = [
  { id: 'overview', label: '概览', hint: '状态 · 原则 · 路线' },
  { id: 'data', label: '数据', hint: '导入 · 清洗' },
  { id: 'analysis', label: '分析', hint: '数据表 · Y/X 分析 · Graph Builder' },
  { id: 'linked', label: '联动', hint: 'Linked Brushing' },
  { id: 'doe', label: 'DOE', hint: '设计向导 · FrF2 · DSD · rsm' },
  { id: 'quality', label: '质量', hint: 'SPC · 能力 · MSA' },
  { id: 'predict', label: '预测', hint: 'ML · scikit-learn' },
  { id: 'timeseries', label: '时序', hint: 'ARIMA · 预测 · 诊断' },
  { id: 'reliability', label: '可靠性', hint: 'KM · 分布拟合 · Cox · ALT' },
  { id: 'report', label: '报告', hint: '.mjmp · 导出' },
];
function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="row">
      <span className="row-label">{label}</span>
      <span className="row-value">{value}</span>
    </div>
  );
}

function BoolBadge({ ok, text }: { ok: boolean; text: string }) {
  return <span className={ok ? 'badge ok' : 'badge warn'}>{ok ? '✓' : '✗'} {text}</span>;
}

export default function App() {
  const tauri = isTauriRuntime();
  const store = useMemo(() => new SelectionStore(), []);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [caps, setCaps] = useState<RuntimeCapabilities | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>('overview');
  const [profilerOpen, setProfilerOpen] = useState(false);
  const [multiProfilerOpen, setMultiProfilerOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    probeRuntime()
      .then((c) => { if (!cancelled) setCaps(c); })
      .catch((e: unknown) => { if (!cancelled) setError(String(e)); });
    if (tauri) {
      fetchAppInfo()
        .then((i) => { if (!cancelled) setAppInfo(i); })
        .catch((e: unknown) => { if (!cancelled) setError(String(e)); });
    }
    return () => { cancelled = true; };
  }, [tauri]);

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>mimic-JMP</h1>
          <p className="subtitle">面向制造业 / 研发工程师的 DOE + 质量工程交互分析工具</p>
        </div>
        <div className="header-tags">
          <span className="tag">Phase 1 · 联动内核</span>
          <span className="tag accent">AGPL-3.0-or-later</span>
        </div>
      </header>

      <nav className="menubar" role="tablist" aria-label="功能菜单">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className={`menu-tab ${tab === t.id ? 'active' : ''}`}
            data-tab={t.id}
            onClick={() => setTab(t.id)}
          >
            {t.label}
            <span className="menu-hint">{t.hint}</span>
          </button>
        ))}

        <button
          className="menu-tab profiler-btn"
          aria-haspopup="dialog"
          data-tab="profiler"
          onClick={() => setProfilerOpen(true)}
        >
          Profiler
          <span className="menu-hint">响应曲面 · 弹窗</span>
        </button>
        <button
          className="menu-tab profiler-btn"
          aria-haspopup="dialog"
          data-tab="multiprofiler"
          onClick={() => setMultiProfilerOpen(true)}
        >
          多响应 Profiler
          <span className="menu-hint">Derringer-Suich · MC</span>
        </button>
      </nav>

      <main className="grid tabpanel" role="tabpanel">
        {tab === 'overview' && (
          <>
            <section className="card">
              <h2>运行状态</h2>
              <Row label="运行模式" value={tauri ? 'Tauri 2 桌面运行时' : '浏览器预览（npm run dev）'} />
              {appInfo ? (
                <>
                  <Row label="产品 / 版本" value={`${appInfo.product} v${appInfo.version}`} />
                  <Row label="Rust" value={appInfo.rustc_version} />
                  <Row label="Tauri" value={appInfo.tauri_version} />
                  <Row label="目标平台" value={appInfo.target} />
                  <Row label="预置 WASM R 包" value={`${appInfo.bundled_r_packages} 个（随安装包分发）`} />
                  <Row label="运行时联网装包" value={appInfo.runtime_package_install} />
                </>
              ) : (
                <p className="hint">
                  {tauri ? '正在读取 Rust 侧 app_info…' : '未接入 Tauri IPC；Rust 侧信息在 tauri dev 中可见。'}
                </p>
              )}
              {error && <p className="error">IPC / 探测异常：{error}</p>}
            </section>

            <section className="card">
              <h2>运行时能力探针 <span className="note">S1 · Tauri WebView2 变体</span></h2>
              {caps ? (
                <>
                  <div className="badges">
                    <BoolBadge ok={caps.wasm} text="WebAssembly" />
                    <BoolBadge ok={caps.memory64} text="memory64" />
                    <BoolBadge ok={caps.sharedArrayBuffer} text="SharedArrayBuffer" />
                    <BoolBadge ok={caps.crossOriginIsolated} text="crossOriginIsolated" />
                    <BoolBadge ok={caps.webgl2} text="WebGL2" />
                  </div>
                  <div className="badges">
                    <BoolBadge ok={caps.bulkMemory} text="bulk-memory" />
                    <BoolBadge ok={caps.simd} text="SIMD" />
                    <BoolBadge ok={caps.multiValue} text="multi-value" />
                  </div>
                  <Row label="最小 WASM 模块编译" value={caps.wasmCompileMs === null ? '不可用' : `${caps.wasmCompileMs} ms`} />
                  <Row label="WebView2 (UA 提示)" value={caps.webView2Hint ? 'Chromium/Edge 内核' : '未检出（浏览器预览时正常）'} />
                  <p className="hint">
                    这是能力探测，不是 S5 验收。S5 已在 Node / DuckDB-Wasm 侧实测
                    （100 万行 · 3 视图 · p95 50.8ms &lt; 100ms）；真实 WebView2 窗口内的
                    实测在 <code>tauri dev</code> 启动后进行，不能直接把 Node 侧性能当作桌面已验证。
                  </p>
                </>
              ) : (
                <p className="hint">探测中…</p>
              )}
            </section>

            <section className="card wide">
              <h2>环境状态 <span className="note">MSVC 硬阻塞已解除</span></h2>
              <p className="hint">
                本机已安装 VS 2022 Build Tools（MSVC 14.44.35207 + Windows SDK 10.0.26100.0）
                与 WebView2 Runtime；<code>rustc → link.exe</code> 链接探针通过，
                <code>cargo check</code>（432 crate）exit 0，<code>npm run verify:all</code> 全绿。
                桌面窗口请在交互式会话用 <code>tools\dev.ps1</code> 或 <code>npm run tauri dev</code> 启动；
                浏览器预览（<code>npm run dev</code>）不含 Rust 侧 IPC，属正常降级。
              </p>
            </section>

            <section className="card wide">
              <h2>架构原则（Phase 0 定案）</h2>
              <div className="principles">
                {PRINCIPLES.map(([title, body], i) => (
                  <div className="principle" key={title}>
                    <span className="index">{String(i + 1).padStart(2, '0')}</span>
                    <div><strong>{title}</strong><p>{body}</p></div>
                  </div>
                ))}
              </div>
            </section>

            <section className="card wide">
              <h2>模块路线图</h2>
              <table className="modules">
                <thead><tr><th>模块</th><th>阶段</th><th>说明</th><th>状态</th></tr></thead>
                <tbody>
                  {MODULES.map((m) => (
                    <tr key={m.name}>
                      <td>{m.name}</td>
                      <td>{m.phase}</td>
                      <td>{m.desc}</td>
                      <td><span className={m.state.includes('验证') ? 'badge ok' : 'badge'}>{m.state}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </>
        )}

        {tab === 'data' && (
          <>
            <DataImportPanel />
            <DataCleanPanel />
          </>
        )}

        {tab === 'analysis' && (
          <>
            <DataTable store={store} />
            <AnalysisPanel store={store} />
            <GraphBuilder store={store} />
          </>
        )}

        {tab === 'linked' && (
          <>
            <LinkedBrushingDemo store={store} />
            <VegaLinkedView store={store} />
          </>
        )}

        {tab === 'quality' && (
          <QualityPanel store={store} />
        )}

        {tab === 'predict' && (
          <>
            <PredictPanel />
            <ModelComparePanel />
            <ScreeningPanel />
            <AdvancedModelPanel />
          </>
        )}

        {tab === 'timeseries' && (
          <TimeSeriesPanel />
        )}

        {tab === 'reliability' && (
          <>
            <ReliabilityPanel />
            <ReliabilityAdvancedPanel />
          </>
        )}

        {tab === 'doe' && (
          <>
            <DoEPanel />
            <DoEAnalysis />
            <DsdAnalysisPanel />
            <RsmAnalysis />
            <DesignDiagnostics />
          </>
        )}

        {tab === 'report' && (
          <>
            <MjmpPanel store={store} />
            <ReportExport store={store} />
          </>
        )}
      </main>

      <ProfilerModal open={profilerOpen} onClose={() => setProfilerOpen(false)} />
      <MultiResponseProfiler open={multiProfilerOpen} onClose={() => setMultiProfilerOpen(false)} />
      <footer className="footer">
        <span>项目自有代码 AGPL-3.0-or-later；随包分发的 R 组件见 spike/THIRD-PARTY-NOTICES.md</span>
        <span>Phase 0：S1/S2/S3/S4/S6 全 GO · 39 项检查 · S5 已实测 GO（p95 50.8ms）</span>
      </footer>
    </div>
  );
}
