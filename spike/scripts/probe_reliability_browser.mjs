// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Phase 3 可靠性浏览器 spike —— 真实 Chromium 里验证 Pyodide + statsmodels.duration
 * + scipy Weibull 的零联网分发路径。
 *
 * 问题：R1 statsmodels.duration 能否从本地 wheel 零外网加载？
 *       R2 Weibull MLE（右删失）+ KM + Nelson-Aalen 数值是否与 Node 侧一致？
 *
 * 运行：node spike/scripts/probe_reliability_browser.mjs
 */
import { chromium } from 'playwright-core';
import { existsSync, createReadStream, statSync, readdirSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
const PYODIDE_DIR = join(ROOT, 'public', 'pyodide');
const PORT = 18432;

const core = ['pyodide.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
for (const f of core) {
  if (!existsSync(join(PYODIDE_DIR, f))) {
    console.error(`[FAIL] 缺核心资产 ${f}。先跑 prepare_pyodide_assets.mjs`);
    process.exit(1);
  }
}
const wheels = readdirSync(PYODIDE_DIR).filter((f) => f.endsWith('.whl'));
if (!wheels.some((f) => f.includes('statsmodels'))) {
  console.error('[FAIL] 缺 statsmodels wheel');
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

// 关键：Python 代码作为顶层常量（含 \n 与单引号），经 JSON.stringify 注入 HTML 模板，
// 避免模板字符串嵌套反引号/转义错乱（此前 `missing ) after argument list` 的根因）。
const PY_CODE = `import json, numpy as np
from scipy import stats
from scipy.optimize import minimize
from statsmodels.duration.survfunc import SurvfuncRight
np.random.seed(7)
n = 200
shape, scale = 1.5, 100.0
u = np.random.uniform(0, 1, n)
t = scale * (-np.log(1 - u)) ** (1 / shape)
censor_at = stats.weibull_min.ppf(0.9, shape, scale=scale)
event = (t <= censor_at).astype(int)
t_obs = np.minimum(t, censor_at)
def weibull_neg_ll(params, t, event):
    shape_p, scale_p = params
    if shape_p <= 0 or scale_p <= 0: return 1e12
    logf = np.log(shape_p) - np.log(scale_p) + (shape_p - 1) * np.log(t / scale_p) - (t / scale_p) ** shape_p
    logS = -(t / scale_p) ** shape_p
    ll = np.sum(event * logf + (1 - event) * logS)
    return -ll
res = minimize(weibull_neg_ll, [1.2, 90.0], args=(t_obs, event), method='Nelder-Mead')
shape_hat, scale_hat = res.x
km = SurvfuncRight(t_obs, event)
km_times = np.asarray(km.surv_times); km_surv = np.asarray(km.surv_prob)
try: km_median = float(km.quantile(0.5))
except Exception: km_median = None
n_risk = np.asarray(km.n_risk); n_events = np.asarray(km.n_events)
cumhaz = np.cumsum(n_events / np.maximum(n_risk, 1))
t_check = np.linspace(1, censor_at, 10)
s_weibull = np.exp(-(t_check / scale_hat) ** shape_hat)
km_at = np.array([km_surv[np.searchsorted(km_times, tv, side='right') - 1] if np.any(km_times <= tv) else 1.0 for tv in t_check])
mse = float(np.mean((s_weibull - km_at) ** 2))
json.dumps({"shape_hat": float(shape_hat), "scale_hat": float(scale_hat),
  "km_median": km_median, "km_n": len(km_times), "km_surv_last": float(km_surv[-1]),
  "cumhaz_last": float(cumhaz[-1]), "mse": mse})`;

const PY_CODE_JSON = JSON.stringify(PY_CODE);

const INDEX_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>reliability spike</title></head>
<body><div id="status">loading</div>
<script type="module">
import { loadPyodide } from '/pyodide.mjs';
const PY_CODE = ${PY_CODE_JSON};
const status = document.getElementById('status');
const log = [];
function out(s){ log.push(s); status.textContent = s; window.__log = log; }
const externalFetches = [];
const origFetch = window.fetch;
window.fetch = function(url, ...args) {
  try {
    const u = typeof url === 'string' ? url : (url instanceof Request ? url.url : String(url ?? ''));
    if (u && !u.startsWith('http://127.0.0.1') && !u.startsWith('http://localhost') && !u.startsWith('/') && !u.startsWith('data:') && !u.startsWith('blob:')) {
      externalFetches.push(u);
    }
  } catch { /* ignore */ }
  return origFetch.call(this, url, ...args);
};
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
    const t0 = performance.now();
    const py = await loadPyodide({ indexURL: 'http://127.0.0.1:${PORT}/' });
    out('pyodide loaded ' + py.version);
    const t1 = performance.now();
    await py.loadPackage('statsmodels');
    out('statsmodels loaded');
    const smLoadMs = performance.now() - t1;

    const r = JSON.parse(await py.runPythonAsync(PY_CODE));

    window.__results = { smLoadMs, externalFetches, r };
    out('ALL DONE');
  } catch (e) {
    out('FATAL: ' + e.message);
    window.__results = { fatal: e.message, externalFetches };
  }
};
window.addEventListener('load', () => setTimeout(() => window.__run(), 100));
</script></body></html>`;

let server, browser;
try {
  server = await startServer();
  console.log(`[spike] 静态服务器 http://127.0.0.1:${PORT}/`);
  browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const externalRequests = [];
  page.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith(`http://127.0.0.1:${PORT}`) && !u.startsWith('data:') && !u.startsWith('blob:')) {
      externalRequests.push(u);
    }
  });
  page.on('pageerror', (err) => console.log('  page-err:', err.message));

  console.log('[spike] 加载页面 + 自动跑可靠性…');
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => !!window.__results, { timeout: 300000 });
  await page.waitForFunction(() => (window.__log || []).some((l) => l.startsWith('ALL DONE') || l.startsWith('FATAL')), { timeout: 300000 });

  const results = await page.evaluate(() => window.__results);
  console.log('\n=== 断言 ===');
  check('Pyodide 加载成功', !!results && !results.fatal, results?.fatal ? results.fatal : 'ok');
  check('statsmodels 从本地 wheel 加载', (results?.smLoadMs ?? 0) > 0, `${((results?.smLoadMs ?? 0) / 1000).toFixed(1)}s`);
  const allExternal = [...(results?.externalFetches ?? []), ...externalRequests].filter((u) => !u.includes('127.0.0.1') && !u.includes('localhost'));
  check('零外网请求（R1 离线分发）', allExternal.length === 0, allExternal.length > 0 ? allExternal.slice(0, 3).join(', ') : '无外网请求');

  const r = results?.r;
  check('Weibull shape≈1.5', Math.abs((r?.shape_hat ?? 0) - 1.5) < 0.2, `shape=${r?.shape_hat?.toFixed(4)}`);
  check('Weibull scale≈100', Math.abs((r?.scale_hat ?? 0) - 100) < 10, `scale=${r?.scale_hat?.toFixed(2)}`);
  check('KM 中位生存合理', (r?.km_median ?? 0) > 0, `median=${r?.km_median?.toFixed(2)}`);
  check('KM 末尾生存概率低', (r?.km_surv_last ?? 1) < 0.3, `S(last)=${r?.km_surv_last?.toFixed(3)}`);
  check('Nelson-Aalen 累积风险递增', (r?.cumhaz_last ?? 0) > 0, `cumhaz=${r?.cumhaz_last?.toFixed(3)}`);
  check('Weibull 拟合与 KM 吻合', (r?.mse ?? 1) < 0.02, `MSE=${r?.mse?.toFixed(5)}`);

  console.log(`\n=== reliability_browser: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
} catch (e) {
  console.error('[FAIL]', e.message);
  fail++;
} finally {
  try { await browser?.close(); } catch {}
  try { server?.close(); } catch {}
}
process.exit(fail > 0 ? 1 : 0);
