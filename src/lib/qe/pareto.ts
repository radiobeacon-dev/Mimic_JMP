// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pareto 图（帕累托图）—— 缺陷/问题分类的频次降序 + 累计百分比折线。
// 对应 docs/QUALITY_ENGINEERING_GUIDE.md「图形增强：Pareto 图」。
//
// 场景：制造业质量改进中最常用的「优先级排序」工具。把各种缺陷按频次
// 从高到低排列，叠加累计百分比折线，直观看出「哪些少数类别贡献了大部分问题」。
// 经典 80/20 法则：通常 20% 的类别贡献 80% 的问题。
//
// 方法（与 Minitab / JMP「Pareto Chart」同口径）：
//   1) 类别按频次降序排序（同频次按类别名字母序稳定排序，保证输出确定性）；
//   2) 累计频次 = 前缀和；累计百分比 = 累计频次 / 总频次 × 100；
//   3) 「关键少数」分界：从上往下累计百分比首次 ≥ 80% 的位置（含该点）。
//
// 设计约定：
//   · 频次非负整数，至少一个非零（全零抛错，无法排序）；
//   · 类别名可为任意字符串（空串视为「未分类」但允许存在）；
//   · 输出含排序后的类别数组、累计百分比数组、关键少数索引，
//     UI 据此绘制条形图 + 累计折线 + 80% 水平参考线。
//
// 不使用 enum / namespace / 参数属性 / private，可被 Node 22 类型擦除直接执行。

export interface ParetoItem {
  /** 类别名 */
  category: string;
  /** 频次 */
  count: number;
  /** 该类占总频次的百分比 */
  percent: number;
  /** 累计百分比（含本类） */
  cumulativePercent: number;
}

export interface ParetoResult {
  /** 排序后的类别列表（含逐项累计百分比） */
  items: ParetoItem[];
  /** 总频次 */
  total: number;
  /** 「关键少数」分界索引（0-based；从 0 到该索引的类别累计 ≥80%）。 */
  vitalFewIndex: number;
  /** 关键少数覆盖的累计百分比 */
  vitalFewCumPercent: number;
}

/**
 * 构建 Pareto 分析结果。
 *
 * @param categories 类别名数组（与 counts 等长）
 * @param counts     频次数组（非负整数）
 */
export function paretoChart(categories: string[], counts: number[]): ParetoResult {
  if (categories.length === 0) throw new Error('Pareto 至少需要 1 个类别');
  if (categories.length !== counts.length) {
    throw new Error(`categories 长度（${categories.length}）与 counts 长度（${counts.length}）不一致`);
  }
  let total = 0;
  for (let i = 0; i < counts.length; i++) {
    const c = counts[i];
    if (!Number.isInteger(c) || c < 0) {
      throw new Error(`第 ${i + 1} 个频次必须是非负整数，got ${c}`);
    }
    total += c;
  }
  if (total === 0) throw new Error('Pareto 全零频次：无法排序（总频次为 0）');

  // 稳定排序：频次降序，同频次按类别名字母序升序（保证输出确定性）
  const idx = counts.map((_, i) => i);
  idx.sort((a, b) => {
    if (counts[b] !== counts[a]) return counts[b] - counts[a];
    return categories[a] < categories[b] ? -1 : categories[a] > categories[b] ? 1 : 0;
  });

  const items: ParetoItem[] = [];
  let cum = 0;
  for (const i of idx) {
    cum += counts[i];
    items.push({
      category: categories[i],
      count: counts[i],
      percent: (counts[i] / total) * 100,
      cumulativePercent: (cum / total) * 100,
    });
  }

  // 「关键少数」：从上往下累计首次 ≥80% 的位置
  let vitalFewIndex = items.length - 1;
  for (let i = 0; i < items.length; i++) {
    if (items[i].cumulativePercent >= 80) { vitalFewIndex = i; break; }
  }

  return {
    items,
    total,
    vitalFewIndex,
    vitalFewCumPercent: items[vitalFewIndex].cumulativePercent,
  };
}

/**
 * 直接对**明细行的分类值**计数后构建 Pareto（免预聚合）。
 *
 * 为什么需要：真实质检数据通常是「一行一个缺陷」的明细表（缺陷代码 / 不良模式 /
 * 工站名），而不是已经 GROUP BY 好的频次表。要求用户先在数据表里做聚合，
 * 等于把工具最常用的一步推回给用户手工完成。
 *
 * 计数语义：
 *  · 按值**原样**分组（不做 trim / 大小写折叠——「裂纹」与「裂纹 」是两类，
 *    静默合并会掩盖数据录入问题；需要清洗请先用数据清理面板）；
 *  · `null` / `undefined` / 空串归入 `missingLabel`（默认「（缺失）」），
 *    与已有同名类别合并；整体传空数组抛错；
 *  · 数值分类值转字符串（`1` 与 `'1'` 同类）。
 *
 * 后续排序 / 累计百分比 / 80% 关键少数与 `paretoChart` 完全一致（直接复用）。
 *
 * @param values       明细分类值（每行一个观测/缺陷）
 * @param missingLabel 缺失类别名，默认「（缺失）」；传 `null` 则丢弃缺失行
 */
export function paretoFromCategories(
  values: (string | number | boolean | null | undefined)[],
  missingLabel: string | null = '（缺失）',
): ParetoResult {
  if (!Array.isArray(values)) throw new Error('paretoFromCategories 需要数组');
  const counts = new Map<string, number>();
  let missing = 0;
  for (const v of values) {
    const isMissing = v === null || v === undefined || v === '';
    if (isMissing) {
      if (missingLabel === null) continue;
      missing++;
      continue;
    }
    const key = String(v);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (missing > 0 && missingLabel !== null) counts.set(missingLabel, missing);
  if (counts.size === 0) throw new Error('Pareto 明细计数为空：没有可用类别（全部缺失？）');
  return paretoChart([...counts.keys()], [...counts.values()]);
}
