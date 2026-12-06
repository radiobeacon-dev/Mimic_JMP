// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Phase 3 时间序列浏览器 spike —— 在真实 Chromium 里验证 Pyodide + statsmodels
 * 的零联网分发路径（ARIMA / 指数平滑）。
 *
 * 回答的问题（决定 Phase 3 时间序列线）：
 *   T1 浏览器里 statsmodels 能否从本地 wheel（indexURL）加载，零外网？
 *   T2 ARIMA(p,d,q) 拟合 + 预测 + 置信区间数值是否合理？
 *   T3 Ljung-Box 残差检验是否可跑？
 *   T4 指数平滑（Holt 线性趋势）能否作为对照？
 *
 * 运行：node spike/scripts/probe_ts_browser.mjs
 * 依赖：public/pyodide/*（npm run gen:pyodide，须含 statsmodels 链）+ 本机 Edge/Chrome
 */
import { chromium } from 'playwright-core';
import { existsSync, createReadStream, statSync, readdirSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
// 服务 public/pyodide/（与真实应用同源），确保探针验证的正是 app 用的资产。
const PYODIDE_DIR = join(ROOT, 'public', 'pyodide');
const PORT = 18431;

// ---- 前置检查 ----
const core = ['pyodide.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
for (const f of core) {
  if (!existsSync(join(PYODIDE_DIR, f))) {
    console.error(`[FAIL] 缺核心资产 ${f}。先跑 node spike/scripts/prepare_pyodide_assets.mjs`);
    process.exit(1);
  }
}
const wheels = readdirSync(PYODIDE_DIR).filter((f) => f.endsWith('.whl'));
// statsmodels 链须已纳入
const needWheels = ['statsmodels', 'pandas', 'patsy', 'pytz'];
for (const w of needWheels) {
  if (!wheels.some((f) => f.toLowerCase().includes(w.toLowerCase().replace('-', '_')))) {
    console.error(`[FAIL] 缺 ${w} wheel。先跑 prepare_pyodide_assets.mjs（已更新 WHEELS 含 statsmodels 链）`);
    process.exit(1);
  }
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

// 合成 ARIMA(1,1,1) 序列：确定性 AR=0.6，噪声固定 seed，供两端交叉验证。
const SERIES = `
import numpy as np
np.random.seed(42)
n = 200
y = np.zeros(n)
for t in range(1, n):
    y[t] = 0.6 * y[t-1] + np.random.normal(0, 1) + 0.3 * np.random.normal(0, 1)
`;

const INDEX_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>ts spike</title></head>
<body><div id="status">loading</div>
<script type="module">
import { loadPyodide } from '/pyodide.mjs';
const status = document.getElementById('status');
const log = [];
function out(s){ log.push(s); status.textContent = s; window.__log = log; }

// 断网探测：记录任何对外网请求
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
    const pyLoadMs = performance.now() - t0;

    const t1 = performance.now();
    await py.loadPackage('statsmodels');
    out('statsmodels loaded');
    const smLoadMs = performance.now() - t1;

    // T2/T3：ARIMA(1,1,1) 拟合 + 预测 + CI + Ljung-Box
    const arima = JSON.parse(await py.runPythonAsync(
\`
import json, numpy as np
from statsmodels.tsa.arima.model import ARIMA
from statsmodels.stats.diagnostic import acorr_ljungbox
${SERIES}
model = ARIMA(y, order=(1,1,1))
fit = model.fit()
fc = fit.get_forecast(steps=10)
mean = fc.predicted_mean
ci = np.asarray(fc.conf_int(alpha=0.05))
resid = np.asarray(fit.resid)
lb = acorr_ljungbox(resid, lags=[10], return_df=True)
lb_p = float(lb["lb_pvalue"].iloc[0]) if "lb_pvalue" in lb.columns else float(lb.iloc[0, 1])
params = [{"name": str(n), "value": float(v)} for n, v in zip(fit.param_names, fit.params)]
json.dumps({
  "aic": float(fit.aic), "bic": float(fit.bic), "nobs": int(fit.nobs),
  "params": params,
  "forecast_len": len(mean),
  "forecast_head": [float(x) for x in mean[:5]],
  "ci_width_first": float(ci[0,1] - ci[0,0]),
  "ci_nested": bool(all(ci[i,0] <= mean[i] <= ci[i,1] for i in range(len(mean)))),
  "residMean": float(resid.mean()), "residStd": float(resid.std()),
  "ljungBoxP": lb_p,
})
\`
    ));

    // T4：Holt 指数平滑（线性趋势）作为对照
    const holt = JSON.parse(await py.runPythonAsync(
\`
import json, numpy as np
from statsmodels.tsa.holtwinters import ExponentialSmoothing
${SERIES}
fit = ExponentialSmoothing(y, trend="add", seasonal=None, initialization_method="estimated").fit()
f = fit.forecast(10)
json.dumps({
  "fitted_ok": bool(np.all(np.isfinite(np.asarray(f)))),
  "sse": float(fit.sse),
  "forecast_head": [float(x) for x in np.asarray(f)[:3]],
  "level": float(fit.params["smoothing_level"]),
})
\`
    ));

    window.__results = { pyLoadMs, smLoadMs, externalFetches, arima, holt };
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
  page.on('pageerror', (err) => { console.log('  page-err:', err.message); });

  console.log('[spike] 加载页面 + 自动跑 statsmodels ARIMA…');
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => !!window.__results, { timeout: 300000 });
  await page.waitForFunction(
    () => (window.__log || []).some((l) => l.startsWith('ALL DONE') || l.startsWith('FATAL')),
    { timeout: 300000 },
  );

  const results = await page.evaluate(() => window.__results);

  console.log('\n=== 断言 ===');
  check('Pyodide 加载成功', !!results && !results.fatal, results?.fatal ? results.fatal : `${(results?.pyLoadMs / 1000).toFixed(1)}s`);
  check('statsmodels 从本地 wheel 加载', (results?.smLoadMs ?? 0) > 0, `${((results?.smLoadMs ?? 0) / 1000).toFixed(1)}s`);

  // 关键：零外网请求
  const allExternal = [...(results?.externalFetches ?? []), ...externalRequests]
    .filter((u) => !u.includes('127.0.0.1') && !u.includes('localhost'));
  check('零外网请求（T1 离线分发）', allExternal.length === 0, allExternal.length > 0 ? allExternal.slice(0, 3).join(', ') : '无外网请求');

  // T2 ARIMA
  const a = results?.arima;
  check('ARIMA 拟合成功', a?.aic !== undefined, `AIC=${a?.aic?.toFixed(2)} nobs=${a?.nobs}`);
  check('预测 10 步', a?.forecast_len === 10, `len=${a?.forecast_len}`);
  check('AR 参数合理 (0~1)', a?.params?.[0]?.value >= 0 && a?.params?.[0]?.value <= 1, `ar=${a?.params?.[0]?.value?.toFixed(4)}`);
  check('预测值有限', a?.forecast_head?.every(Number.isFinite), `head=${a?.forecast_head?.map((x) => x.toFixed(2)).join(',')}`);
  check('置信区间含均值（嵌套）', a?.ci_nested === true, `首步带宽=${a?.ci_width_first?.toFixed(3)}`);
  // T3 Ljung-Box
  check('Ljung-Box p ∈ [0,1]', a?.ljungBoxP >= 0 && a?.ljungBoxP <= 1, `p=${a?.ljungBoxP?.toFixed(4)}`);
  check('残差均值近 0', Math.abs(a?.residMean ?? 1) < 0.5, `mean=${a?.residMean?.toFixed(4)}`);

  // T4 Holt
  const h = results?.holt;
  check('Holt 指数平滑预测有限', h?.fitted_ok === true, `level=${h?.level?.toFixed(4)} head=${h?.forecast_head?.map((x) => x.toFixed(2)).join(',')}`);

  console.log(`\n=== ts_browser: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
} catch (e) {
  console.error('[FAIL]', e.message);
  fail++;
} finally {
  try { await browser?.close(); } catch {}
  try { server?.close(); } catch {}
}
process.exit(fail > 0 ? 1 : 0);
