// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 因果图（鱼骨图 / Ishikawa diagram）—— 根因分析的结构化呈现。
// 对应 docs/QUALITY_ENGINEERING_GUIDE.md「图形增强：因果(鱼骨)图」。
//
// 场景：质量问题发生后的头脑风暴工具，把可能的根本原因归类到几个大分支下，
// 用「鱼骨」结构直观展示。经典 6M 类别：
//   人（Man）/ 机（Machine）/ 料（Material）/ 法（Method）/ 测（Measurement）/ 环（Environment）。
//
// 设计约定：
//   · 默认 6M 类别；允许自定义类别（制造业常见补充：设计 Design、管理 Management）；
//   · 每个类别下是一组原因（叶子），原因本身可再带子原因（二级分支）；
//   · 纯数据结构，不做任何假设（UI 负责 SVG 布局渲染）；
//   · 输出为树形结构，供 UI 遍历绘制鱼骨图的「主刺 + 分支 + 子分支」。
//
// 不使用 enum / namespace / 参数属性 / private，可被 Node 22 类型擦除直接执行。

/** 因果图类别（一个主分支）。 */
export interface FishboneCategory {
  /** 类别名（如 人/机/料/法/测/环） */
  name: string;
  /** 该类别的子原因列表（叶子或二级分支） */
  causes: FishboneCause[];
}

/** 一个原因（可带子原因形成二级分支）。 */
export interface FishboneCause {
  /** 原因名 */
  name: string;
  /** 可选的子原因（二级分支） */
  subCauses?: string[];
}

export interface FishboneResult {
  /** 类别列表（保持传入顺序，默认 6M） */
  categories: FishboneCategory[];
  /** 类别总数 */
  categoryCount: number;
  /** 原因总数（不含二级） */
  causeCount: number;
  /** 是否含二级分支 */
  hasSubCauses: boolean;
}

/** 默认 6M 类别（空原因，供 UI 填充）。 */
export const DEFAULT_6M: FishboneCategory[] = [
  { name: '人（Man）', causes: [] },
  { name: '机（Machine）', causes: [] },
  { name: '料（Material）', causes: [] },
  { name: '法（Method）', causes: [] },
  { name: '测（Measurement）', causes: [] },
  { name: '环（Environment）', causes: [] },
];

/**
 * 构建因果图。
 *
 * @param categories 类别列表（可为 DEFAULT_6M 或自定义）
 */
export function fishbone(categories: FishboneCategory[] = DEFAULT_6M): FishboneResult {
  if (categories.length === 0) throw new Error('因果图至少需要 1 个类别');
  let causeCount = 0;
  let hasSubCauses = false;
  for (const cat of categories) {
    if (!cat.name || cat.name.trim() === '') throw new Error('类别名不能为空');
    for (const cause of cat.causes) {
      if (!cause.name || cause.name.trim() === '') throw new Error('原因名不能为空');
      causeCount++;
      if (cause.subCauses && cause.subCauses.length > 0) hasSubCauses = true;
    }
  }
  return {
    categories,
    categoryCount: categories.length,
    causeCount,
    hasSubCauses,
  };
}
