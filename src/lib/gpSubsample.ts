// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 精确高斯过程（GP）的浏览器端训练点上限与子采样。
//
// 为什么需要（QC buyoff 2026-12-15 定位）：
//   · sklearn GaussianProcessRegressor 的 fit 需求逆 n×n 协方差矩阵，复杂度 O(n³)，
//     再乘 n_restarts_optimizer 次优化。全量喂大表（demo 2000 点）在浏览器 Pyodide
//     的 WASM 线性内存（默认上限约 2–4 GB，且需连续分配 n² doubles）里会触发堆溢出
//     → 渲染进程 abort（Playwright 侧表现为 "Target crashed"）。
//   · 同算法在 Node 侧 Pyodide（堆配置宽松）14/14 通过、corr 0.988，证明是资源问题
//     而非算法问题；精确 GP 对 >1000 点本就不是单页浏览器该做的事。
//   · 标准解法：训练点确定性子采样。等间隔（stride）保序、可复现，覆盖全 x 范围，
//     对平滑 1D GP 预测带的质量损失可忽略。

/** GP 浏览器训练点上限（精确 GP 实践上限；500 点足够平滑 1D 预测带）。 */
export const GP_MAX_POINTS = 500;

/**
 * 等间隔（stride）子采样到 maxN：保留首尾、保序、确定可复现。
 * 长度 ≤ maxN 时原样返回（同一引用）。输入须等长（x/y 成对）。
 */
export function subsamplePair(
  x: number[],
  y: number[],
  maxN: number,
): { x: number[]; y: number[] } {
  if (x.length !== y.length) throw new Error(`子采样：x/y 长度不一致（${x.length} vs ${y.length}）`);
  if (maxN < 1) throw new Error(`子采样：maxN 必须 ≥ 1（收到 ${maxN}）`);
  if (x.length <= maxN) return { x, y };
  const stride = x.length / maxN;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < maxN; i++) {
    const idx = Math.min(x.length - 1, Math.floor(i * stride));
    xs.push(x[idx]);
    ys.push(y[idx]);
  }
  return { x: xs, y: ys };
}
