// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 浏览器端 Pyodide + scikit-learn 运行时单例：Phase 3 预测建模的 Python 引擎，
// 零运行时联网（与 webR 的 R 运行时同一条红线：R11 禁止运行时联网装包）。
//
// 资源（由 `npm run gen:pyodide` 生成到 public/pyodide/，构建前须先生成）：
//   /pyodide/pyodide.mjs         pyodide 加载器本体（动态 import）
//   /pyodide/pyodide.asm.wasm    解释器 wasm（9.2MB）
//   /pyodide/python_stdlib.zip   Python 标准库
//   /pyodide/pyodide-lock.json   包清单（wheel 文件名与版本锁定）
//   /pyodide/*.whl               ML 依赖链：numpy/scipy/scikit-learn/joblib/threadpoolctl
//
// 接入依据：docs/PHASE3_PREDICTIVE_SPIKE.md（11/11 断言，浏览器内 sklearn 数值与
// Node 侧一致；LR coef 回归误差 <0.2，KNN/NB 混淆矩阵对角化，零外网请求）。
//
// 与 webR 的关键差异（已验证，勿回退）：
//   坑 1 加载包名带连字符（'scikit-learn'），wheel 文件名用下划线（scikit_learn-*.whl）。
//   坑 2 Python 返回的 dict/list 是 PyProxy，不是 JS 原生对象 —— 跨边界一律在 Python 侧
//        json.dumps，JS 侧 JSON.parse（runJson 已封装）。直接读 PyProxy 字段得 undefined。
//        退化数据（常量列/全删失等）会让 json.dumps 吐出裸 NaN/Infinity（Python 扩展合法、
//        JSON 非法）—— runJson 统一拦截为可读错误（QC 2026-12-15，见 runJson 注释）。
//   坑 3 wheel 必须与 pyodide-lock.json 的 file_name 逐字一致，否则回源 CDN（违反 R11）。
//   坑 4 不要设 `packageCacheDir`：Pyodide 会回源 CDN；不设则从 indexURL 本地取。

/** Pyodide 实例类型（pyodide.d.ts 存在，但动态 import 的 URL 模块无类型，按实际用法最小声明）。 */
export interface PyInstance {
  version: string;
  loadPackage(pkgs: string | string[]): Promise<void>;
  runPythonAsync(code: string): Promise<unknown>;
  runPython(code: string): unknown;
  globals: {
    set(key: string, value: unknown): void;
    get(key: string): unknown;
  };
}

/** 已就绪的 Pyodide 运行时句柄。 */
export interface PyodideHandle {
  py: PyInstance;
  /** 初始化 + sklearn 就绪的耗时（毫秒），仅供首屏诊断。 */
  initMs: number;
  /** scikit-learn 是否成功从本地 wheel 加载（失败时仍可用 numpy 等基础包）。 */
  sklearnLoaded: boolean;
  /** statsmodels（ARIMA 时间序列）是否成功从本地 wheel 加载。 */
  statsmodelsLoaded: boolean;
  /**
   * 按需加载一个 Python 包（如 'statsmodels'）。已在缓存则立即返回。
   * 幂等：重复调用不重复加载。失败抛错（调用方可 catch 提示用户）。
   */
  loadPackage(pkg: string): Promise<void>;
  /**
   * 跑一段 Python 代码并解析其返回的 JSON 字符串。
   * 约定：代码须以 `json.dumps(...)` 结尾（见坑 2）。
   */
  runJson<T = unknown>(code: string): Promise<T>;
  /** 跑一段无返回值副作用代码（如 set_seed / import）。 */
  runVoid(code: string): Promise<void>;
  /** 跑一段代码，返回其 str 形式（调试用）。 */
  runStr(code: string): Promise<string>;
}

let singleton: PyodideHandle | null = null;
/** in-flight 初始化 promise：防并发多次 init（Pyodide 重复实例会撑爆内存）。 */
let singletonPromise: Promise<PyodideHandle> | null = null;

/**
 * 惰性创建（并复用）浏览器 Pyodide 运行时。预测建模的 Python 计算都经此单例。
 *
 * 并发安全：与 getWebR 同一约定 —— 重复调用返回已建好的单例。
 * webR 与 Pyodide 是两个独立单例，按需各自加载（未用 Py 的页面不付 34MB 代价）。
 */
export function getPyodide(): Promise<PyodideHandle> {
  if (singleton) return Promise.resolve(singleton);
  if (singletonPromise) return singletonPromise;

  singletonPromise = (async () => {
    const t0 = performance.now();

    // 惰性动态 import：pyodide 本体 + wasm 约 12MB，不进主 bundle，按需加载。
    // 坑 5（Vite dev，e2e_predict 发现）：`import('/pyodide/pyodide.mjs')` 的路径被
    // esbuild 折叠成字面量后，Vite import-analysis 会追加 `?import` 后缀，把 public/
    // 静态文件送进转换管道 → "Failed to fetch"。`@vite-ignore` 对可静态分析的拼接失效。
    // 正解：用依赖 window.location 的运行时 URL，Vite 无法静态求值，绝不加 `?import`。
    const modulePath = new URL('pyodide.mjs', `${window.location.origin}/pyodide/`).href;
    const { loadPyodide } = (await import(/* @vite-ignore */ modulePath)) as {
      loadPyodide: (opts: { indexURL: string }) => Promise<PyInstance>;
    };

    // indexURL 指向 /pyodide/：pyodide.asm.wasm、python_stdlib.zip、pyodide-lock.json
    // 与全部 .whl 都在这里，因此 loadPackage 不会回源 CDN（P1 已验证零外网请求）。
    const py = await loadPyodide({ indexURL: '/pyodide/' });

    // sklearn 依赖链（numpy/scipy/scikit-learn/joblib/threadpoolctl）
    let sklearnLoaded = false;
    try {
      await py.loadPackage('scikit-learn');
      sklearnLoaded = true;
    } catch (e) {
      // 失败不致命：numpy 等基础包仍可用。
      console.warn('[pyodideRuntime] scikit-learn 本地 wheel 加载失败：', e);
    }

    // statsmodels（时间序列 ARIMA）按需加载，不进初始化热路径。
    // 首次 TimeSeriesPanel 调用 loadPackage('statsmodels') 才加载（约 +13MB wheel）。
    let statsmodelsLoaded = false;
    const loadedSet = new Set<string>(['scikit-learn']);

    const initMs = performance.now() - t0;

    const handle: PyodideHandle = {
      py,
      initMs,
      sklearnLoaded,
      statsmodelsLoaded,
      async loadPackage(pkg: string) {
        if (loadedSet.has(pkg)) return;
        await py.loadPackage(pkg);
        loadedSet.add(pkg);
        if (pkg === 'statsmodels') {
          statsmodelsLoaded = true;
          // 更新句柄上的标志（对象引用不变，字段就地改）。
          handle.statsmodelsLoaded = true;
        }
      },
      async runJson<T>(code: string) {
        const out = await py.runPythonAsync(code);
        const s = typeof out === 'string' ? out : String(out);
        // Python json.dumps 默认允许 NaN/Infinity（扩展合法），JSON.parse 直接 SyntaxError，
        // 面板里表现为看不懂的「unexpected token」。退化数据（常量列 / 全删失 / 不收敛）会触发。
        // 统一在此拦成可读错误；调用方 catch 后走各自的 setStatus('error')。
        if (/\b(?:NaN|Infinity|-Infinity)\b/.test(s)) {
          throw new Error('模型结果包含 NaN/Infinity：数据可能退化（常量列、全删失或拟合不收敛），请更换列或数据后重试');
        }
        return JSON.parse(s) as T;
      },
      async runVoid(code: string) {
        await py.runPythonAsync(code);
      },
      async runStr(code: string) {
        const out = await py.runPythonAsync(code);
        return String(out);
      },
    };

    singleton = handle;
    return singleton;
  })();

  return singletonPromise;
}

/** 是否已有就绪的 Pyodide 单例（不触发创建）。 */
export function hasPyodide(): boolean {
  return singleton !== null;
}

/**
 * 把 JS 二维/一维数组安全地注入 Python 代码。
 *
 * 做法：序列化为 JSON 字符串并内联到代码里（`json.loads` 还原），
 * 避开 PyProxy 的类型擦除与浮点精度损失；同时彻底绕开坑 2。
 * 返回可直接拼接进 Python 源码的表达式文本。
 */
export function pyLiteral(value: unknown): string {
  // JSON.stringify 产出的字面量对 Python json.loads 完全兼容
  // （JS 的 null/true/false 与 Python 的 None/True/False 经 json.loads 正确映射）。
  return `json.loads(${JSON.stringify(JSON.stringify(value))})`;
}