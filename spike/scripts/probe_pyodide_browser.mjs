// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Phase 3 预测建模浏览器 spike —— 在真实 Chromium 里验证 Pyodide + scikit-learn
 * 的零联网分发路径。
 *
 * 回答的问题（决定 Phase 3 架构）：
 *   P1 浏览器里 Pyodide + sklearn 能否从本地 wheel（indexURL）启动，不触外网？
 *   P2 数据能否从 JS 侧（Array）进 Python（numpy）建模？
 *   P3 各模型能否跑通且数值合理？（LR/树/森林/KNN/朴素贝叶斯/MLP）
 *   P4 分类指标（混淆矩阵/accuracy）是否正确？
 *
 * 运行：node spike/scripts/probe_pyodide_browser.mjs
 * 依赖：spike/dist/pyodide/*（npm run gen:pyodide）+ 本机 Edge/Chrome（playwright-core）
 */
import { chromium } from 'playwright-core';
import { existsSync, createReadStream, statSync, readdirSync, readFileSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
// 服务 public/pyodide/（与真实应用同源），确保探针验证的正是 app 用的资产。
const PYODIDE_DIR = join(ROOT, 'public', 'pyodide');
const PORT = 18430;

// ---- 前置检查 ----
const core = ['pyodide.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
for (const f of core) {
  if (!existsSync(join(PYODIDE_DIR, f))) {
    console.error(`[FAIL] 缺核心资产 ${f}。先跑 node spike/scripts/prepare_pyodide_assets.mjs`);
    process.exit(1);
  }
}
const wheels = readdirSync(PYODIDE_DIR).filter((f) => f.endsWith('.whl'));
if (wheels.length < 5) {
  console.error(`[FAIL] 仅 ${wheels.length} 个 wheel，预期 ≥5。先跑 prepare_pyodide_assets.mjs`);
  process.exit(1);
}

const CANDIDATES = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const browserPath = CANDIDATES.find((p) => existsSync(p));
if (!browserPath) {
  console.error('[FAIL] 未找到 Edge/Chrome');
  process.exit(1);
}

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

// ---- 静态服务器 ----
const MIME = { '.mjs': 'application/javascript', '.js': 'application/javascript', '.wasm': 'application/wasm', '.whl': 'application/zip', '.json': 'application/json', '.zip': 'application/zip', '.html': 'text/html' };
function startServer() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const path = req.url.replace(/^\//, '').split('?')[0];
      const file = join(PYODIDE_DIR, path);
      if (existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
        createReadStream(file).pipe(res);
        return;
      }
      if (path === '' || path === 'index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(INDEX_HTML);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(PORT, () => resolve(server));
  });
}

const INDEX_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>pyodide spike</title></head>
<body><div id="status">loading</div>
<script type="module">
import { loadPyodide } from '/pyodide.mjs';
const status = document.getElementById('status');
const log = [];
function out(s){ log.push(s); status.textContent = s; window.__log = log; }

// 断网探测：记录任何对外网请求（fetch 拦截）
const externalFetches = [];
const origFetch = window.fetch;
window.fetch = function(url, ...args) {
  try {
    const u = typeof url === 'string' ? url : (url instanceof Request ? url.url : String(url ?? ''));
    if (u && !u.startsWith('http://127.0.0.1') && !u.startsWith('http://localhost') && !u.startsWith('/') && !u.startsWith('data:') && !u.startsWith('blob:')) {
      externalFetches.push(u);
    }
  } catch { /* ignore interceptor errors */ }
  return origFetch.call(this, url, ...args);
};
// XHR 同样拦截（Pyodide 老代码可能用 XHR）
const origOpen = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function(method, url, ...args) {
  try {
    const u = typeof url === 'string' ? url : String(url ?? '');
    if (u && !u.startsWith('http://127.0.0.1') && !u.startsWith('http://localhost') && !u.startsWith('/')) {
      externalFetches.push('XHR:' + u);
    }
  } catch { /* ignore */ }
  return origOpen.call(this, method, url, ...args);
};

window.__results = null;
window.__run = async () => {
  try {
    // 关键：indexURL 指向本地服务器根目录，wheel 均在此处，零 CDN 回源
    const t0 = performance.now();
    const py = await loadPyodide({ indexURL: 'http://127.0.0.1:${PORT}/' });
    out('pyodide loaded ' + py.version);
    const pyLoadMs = performance.now() - t0;

    const t1 = performance.now();
    await py.loadPackage('scikit-learn');
    out('sklearn loaded');
    const sklearnLoadMs = performance.now() - t1;

    // P2/P3：JS 侧数据 → Python 建模 → JS 侧拿结果
    // 回归：y = 2x + noise，预期 coef≈2, intercept≈0
    // 关键：Python dict 是 PyProxy（不是 JS 对象），必须用 json.dumps 跨边界传字符串。
    const regResult = JSON.parse(await py.runPythonAsync(
\`
import numpy as np, json
from sklearn.linear_model import LinearRegression
from sklearn.tree import DecisionTreeRegressor
from sklearn.ensemble import RandomForestRegressor

X = np.array([[1],[2],[3],[4],[5],[6],[7],[8]]).astype(float)
y = np.array([2.1,3.9,6.2,7.8,10.1,12.0,13.9,16.2])
m = LinearRegression().fit(X, y)
coef = float(m.coef_[0]); intercept = float(m.intercept_)
r2 = float(m.score(X, y))
pred5 = float(m.predict(np.array([[5.0]]))[0])

dt = DecisionTreeRegressor(random_state=0).fit(X, y)
dt_r2 = float(dt.score(X, y))

rf = RandomForestRegressor(n_estimators=10, random_state=0).fit(X, y)
rf_r2 = float(rf.score(X, y))

json.dumps({"coef": coef, "intercept": intercept, "r2": r2, "pred5": pred5, "dt_r2": dt_r2, "rf_r2": rf_r2})
\`
    ));

    // 分类：Iris 风格（两团），测 accuracy + 混淆矩阵 + KNN + NB
    const clsResult = JSON.parse(await py.runPythonAsync(
\`
import numpy as np, json
from sklearn.neighbors import KNeighborsClassifier
from sklearn.naive_bayes import GaussianNB
from sklearn.metrics import confusion_matrix, accuracy_score

X = np.array([[1,1],[1.5,1.5],[2,2],[3,3],[3.5,3.5],[4,4]]).astype(float)
y = np.array([0,0,0,1,1,1])
knn = KNeighborsClassifier(n_neighbors=1).fit(X,y)
nb = GaussianNB().fit(X,y)
knn_acc = float(accuracy_score(y, knn.predict(X)))
nb_acc = float(accuracy_score(y, nb.predict(X)))
cm = confusion_matrix(y, nb.predict(X)).tolist()
json.dumps({"knn_acc": knn_acc, "nb_acc": nb_acc, "confusion_matrix": cm})
\`
    ));

    // MLP（小规模，快速收敛）
    const mlpResult = JSON.parse(await py.runPythonAsync(
\`
import numpy as np, json
from sklearn.neural_network import MLPRegressor
X = np.array([[1],[2],[3],[4]]).astype(float)
y = np.array([2,4,6,8]).astype(float)
mlp = MLPRegressor(hidden_layer_sizes=(8,), max_iter=2000, tol=1e-6, random_state=0).fit(X,y)
pred5 = float(mlp.predict(np.array([[5.0]]))[0])
json.dumps({"mlp_pred5": pred5, "converged": mlp.n_iter_ < 2000})
\`
    ));

    // 汇总
    window.__results = {
      pyLoadMs, sklearnLoadMs,
      externalFetches,
      regResult, clsResult, mlpResult,
    };
    out('ALL DONE');
  } catch (e) {
    out('FATAL: ' + e.message);
    window.__results = { fatal: e.message, externalFetches };
  }
};

// 自动触发
window.addEventListener('load', () => setTimeout(() => window.__run(), 100));
</script></body></html>`;

let server, browser, page;
try {
  server = await startServer();
  console.log(`[spike] 静态服务器 http://127.0.0.1:${PORT}/`);

  browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const context = await browser.newContext();
  page = await context.newPage();

  // 网络监控（补充 JS 侧 fetch 拦截）
  const externalRequests = [];
  page.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith(`http://127.0.0.1:${PORT}`) && !u.startsWith('data:') && !u.startsWith('blob:')) {
      externalRequests.push(u);
    }
  });
  page.on('pageerror', (err) => { console.log('  page-err:', err.message); });

  console.log('[spike] 加载页面 + 自动跑 Pyodide…');
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => !!window.__results, { timeout: 180000 });
  await page.waitForFunction(() => (window.__log || []).some(l => l.startsWith('ALL DONE') || l.startsWith('FATAL')), { timeout: 180000 });

  const results = await page.evaluate(() => window.__results);
  const log = await page.evaluate(() => window.__log);

  console.log('\n=== 断言 ===');
  check('Pyodide 加载成功', !!results && !results.fatal, results?.fatal ? results.fatal : `${(results?.pyLoadMs / 1000).toFixed(1)}s`);
  check('sklearn 从本地 wheel 加载', (results?.sklearnLoadMs ?? 0) > 0, `${((results?.sklearnLoadMs ?? 0) / 1000).toFixed(1)}s`);

  // 关键：零外网请求
  const allExternal = [...(results?.externalFetches ?? []), ...externalRequests].filter((u) => !u.includes('127.0.0.1') && !u.includes('localhost'));
  check('零外网请求（P1 离线分发）', allExternal.length === 0, allExternal.length > 0 ? allExternal.slice(0, 3).join(', ') : '无外网请求');

  // P3 回归
  const reg = results?.regResult;
  check('线性回归 coef≈2 intercept≈0', Math.abs(reg?.coef - 2) < 0.2 && Math.abs(reg?.intercept) < 0.3, `coef=${reg?.coef?.toFixed(4)} intercept=${reg?.intercept?.toFixed(4)} r2=${reg?.r2?.toFixed(4)}`);
  check('线性回归 predict(5)≈10', Math.abs(reg?.pred5 - 10) < 0.5, `pred5=${reg?.pred5?.toFixed(4)}`);
  check('决策树 in-sample r2', (reg?.dt_r2 ?? 0) > 0.9, `r2=${reg?.dt_r2?.toFixed(4)}`);
  check('随机森林 in-sample r2', (reg?.rf_r2 ?? 0) > 0.9, `r2=${reg?.rf_r2?.toFixed(4)}`);

  // P4 分类
  const cls = results?.clsResult;
  check('KNN accuracy=1（可分数据）', cls?.knn_acc === 1, `acc=${cls?.knn_acc}`);
  check('朴素贝叶斯 accuracy=1', cls?.nb_acc === 1, `acc=${cls?.nb_acc}`);
  check('混淆矩阵对角化', JSON.stringify(cls?.confusion_matrix) === '[[3,0],[0,3]]', JSON.stringify(cls?.confusion_matrix));

  // MLP
  const mlp = results?.mlpResult;
  check('MLP 收敛 + 预测合理', (mlp?.mlp_pred5 ?? 0) > 7 && (mlp?.mlp_pred5 ?? 0) < 13, `pred5=${mlp?.mlp_pred5?.toFixed(3)} converged=${mlp?.converged}`);

  console.log(`\n=== ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
} catch (e) {
  console.error('[FAIL]', e.message);
  fail++;
} finally {
  try { await browser?.close(); } catch {}
  try { server?.close(); } catch {}
}
process.exit(fail > 0 ? 1 : 0);
