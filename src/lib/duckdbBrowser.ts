// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 浏览器端 DuckDB-Wasm 数据层：AsyncDuckDB + Web Worker + 零外网。
// 对应架构原则 ①「数据不进 WASM」：表格数据常驻 DuckDB（WASM），React 只接收
// 查询结果的轻量 JSON，绕开 WASM 4GB 上限。
//
// 资源通过 Vite 的 `?worker` / `?url` 导入，构建期由 Vite 打包进 dist/assets，
// 运行时**不联网**（Phase 0「运行时禁止联网装包」红线的 Web 版本）。
// mvp bundle 即可满足 S5 的全部查询；coi（跨域隔离）变体留给多线程场景。

import * as duckdb from '@duckdb/duckdb-wasm';
import DuckDBWorker from '@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js?worker';
import duckdbWasmUrl from '@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm?url';
import { createAndLoad } from './dataLayer';
import { makeDemoData } from './demoData';

/** 浏览器 AsyncDuckDB 连接句柄（异步 query 返回 Arrow Table）。 */
export interface BrowserDuckDb {
  conn: duckdb.AsyncDuckDBConnection;
  /** AsyncDuckDB 实例（供 registerFileText / registerFileBuffer，数据导入用）。 */
  db: duckdb.AsyncDuckDB;
  /** 实例化耗时（毫秒），仅供首屏诊断。 */
  instantiateMs: number;
  close(): Promise<void>;
}

let singleton: BrowserDuckDb | null = null;

/** in-flight DuckDB 实例创建 promise：防并发 new DuckDBWorker()（触发 `_setThrew`）。 */
let singletonPromise: Promise<BrowserDuckDb> | null = null;

/** demo_runs 表建表 in-flight promise：防并发重复建表（触发 DuckDB worker `_setThrew`）。 */
let demoTablePromise: Promise<void> | null = null;

/**
 * 共享 demo_runs 表初始化：DataTable 与 StatsPanel 复用同一张表，
 * 避免并发 createAndLoad 到同一 conn（DuckDB worker 冲突 → `_setThrew`）。
 */
export async function ensureDemoTable(): Promise<void> {
  const db = await getBrowserDuckDb();
  if (demoTablePromise) return demoTablePromise;
  demoTablePromise = (async () => {
    const rows = makeDemoData(2000).map((p) => [p.id, p.temp, p.yield, p.tool]);
    await createAndLoad(db.conn, 'demo_runs', [
      { name: 'id', type: 'INTEGER' },
      { name: 'temp', type: 'DOUBLE' },
      { name: 'yield', type: 'DOUBLE' },
      { name: 'tool', type: 'INTEGER' },
    ], rows);
  })();
  return demoTablePromise;
}

/**
 * 惰性创建（并复用）浏览器 DuckDB 实例。同一时刻只应存在一个 ——
 * 它是全局数据层，所有视图共享。重复调用返回已建好的单例。
 *
 * 并发安全：多个组件同时调用时，第二次看到 singletonPromise 非空就复用，
 * 避免创建多个 Worker 实例（触发 `_setThrew`）。
 */
export function getBrowserDuckDb(): Promise<BrowserDuckDb> {
  if (singleton) return Promise.resolve(singleton);
  if (singletonPromise) return singletonPromise;

  singletonPromise = (async () => {
    const t0 = performance.now();
    // mvp bundle + 本机 worker，零外网。Vite `?worker` 导入产出一个 Worker 构造器。
    const worker = new DuckDBWorker();
    const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
    await db.instantiate(duckdbWasmUrl);
    const conn = await db.connect();
    const instantiateMs = performance.now() - t0;

    singleton = {
      conn,
      db,
      instantiateMs,
      close: async () => {
        await conn.close();
        await db.terminate();
        await worker.terminate();
        singleton = null;
        singletonPromise = null;
      },
    };
    return singleton;
  })();

  return singletonPromise;
}
