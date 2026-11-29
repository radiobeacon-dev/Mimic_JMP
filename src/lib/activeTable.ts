// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 全局「活动表」状态（Phase 1 数据导入联动）。
// 数据导入成功后 broadcast，各分析面板（数据表 / Profiler / 统计 / 清洗）订阅切表。
// 与 selection.ts 同一轻量 pub/sub 风格，前端可被 Node 类型擦除直接执行。
//
// 注意：本 store 只持有表名（字符串），不持有 DuckDB 连接 —— 实际查询仍走
// getBrowserDuckDb() 单例。面板负责在表名变化时重新 describeTable / 重查。

export type ActiveTableListener = (table: string) => void;

export class ActiveTableStore {
  private table = 'demo_runs';
  private listeners = new Set<ActiveTableListener>();

  /** 当前活动表名（默认 demo_runs）。 */
  get(): string {
    return this.table;
  }

  /** 设置活动表并广播（幂等：同名不广播）。 */
  set(table: string): void {
    if (table === this.table) return;
    this.table = table;
    for (const l of this.listeners) l(table);
  }

  /** 订阅表名变化，返回取消函数。 */
  subscribe(listener: ActiveTableListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** 全局单例（与 selection store 同层级，App 里创建并下发）。 */
export const activeTableStore = new ActiveTableStore();
