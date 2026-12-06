// SPDX-License-Identifier: AGPL-3.0-or-later
// probe_ts_arima.mjs —— Phase 3 时间序列：Pyodide + statsmodels ARIMA 可行性探针。
import { loadPyodide } from 'pyodide';
let pass = 0, fail = 0;
const check = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

console.log('=== 时间序列 ARIMA：Pyodide + statsmodels ===');
const t0 = performance.now();
const py = await loadPyodide();
check('Pyodide 加载', py.version.length > 0, `python=${py.version}`);
const t1 = performance.now();
await py.loadPackage('statsmodels');
check('statsmodels 加载', true, `${((performance.now() - t1) / 1000).toFixed(1)}s`);

// 合成 ARIMA(1,1,1) 序列：确定性 + 可验证
const r = JSON.parse(await py.runPythonAsync(`
import json, numpy as np
from statsmodels.tsa.arima.model import ARIMA
from statsmodels.tsa.holtwinters import ExponentialSmoothing

np.random.seed(42)
n = 200
# ARIMA(1,1,1): AR=0.6, MA=0.3, 差分阶数 d=1
ar = np.array([0.6]); ma = np.array([0.3])
y = np.zeros(n)
for t in range(1, n):
    y[t] = 0.6 * y[t - 1] + np.random.normal(0, 1) + 0.3 * np.random.normal(0, 1)

# ARIMA(1,1,1) 拟合
model = ARIMA(y, order=(1, 1, 1))
fit = model.fit()
forecast = fit.forecast(steps=10)

result = {
    "aic": float(fit.aic),
    "bic": float(fit.bic),
    "nobs": int(fit.nobs),
    "forecast_len": len(forecast),
    "forecast_head": [float(x) for x in forecast[:5]],
    "ar_param": float(fit.params[0]),
    "ma_param": float(fit.params[1]),
}
json.dumps(result)
`));

check('ARIMA 拟合成功', r.aic !== undefined, `AIC=${r.aic?.toFixed(2)} nobs=${r.nobs}`);
check('预测 10 步', r.forecast_len === 10, `forecast_len=${r.forecast_len}`);
check('AR 参数合理 (0~1)', r.ar_param >= 0 && r.ar_param <= 1, `ar=${r.ar_param?.toFixed(4)}`);
check('MA 参数合理 (-1~1)', Math.abs(r.ma_param) <= 1, `ma=${r.ma_param?.toFixed(4)}`);
check('预测值有限', r.forecast_head.every(Number.isFinite), `head=${r.forecast_head.map(x => x.toFixed(2)).join(',')}`);

console.log(`\n=== ts_arima: ${pass} 通过 / ${fail} 失败 / 共 ${pass + fail} ===`);
process.exit(fail > 0 ? 1 : 0);
