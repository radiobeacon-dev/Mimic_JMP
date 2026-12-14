// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 浏览器端 webR 运行时单例：真实 R 解释器 + 预置 33 个 R 包（DOE / 质量工程），
// 零运行时联网（Phase 0「禁止联网装包」红线的 Web 版本）。
//
// 资源（由 `npm run gen:webr` 生成到 public/，构建前须先生成）：
//   /webr/webr.mjs          剥离 Node 兼容头的 webr 0.6.1 本体
//   /webr/vfs/...           webR 内置 R 库（base/stats 等 16 包，26MB）
//   /rlib/rlib.data         预置包镜像数据（FrF2/rsm/qcc/AlgDesign/DoE.base 等，25MB）
//   /rlib/rlib.js.metadata  镜像文件索引（WORKERFS 挂载用）
//
// 接入依据：docs/PHASE2_DOE_BROWSER_SPIKE.md（11/11 断言，浏览器与 Node 数值逐位一致）。
// 三个已知坑（均在本模块处理）：
//   坑 1 WORKERFS metadata.files[].filename 必须带前导 `/`（build_r_image.mjs 已处理）
//   坑 2 webr.mjs 的 Node 兼容头需剥离（gen-webr-assets.mjs 已处理）
//   坑 3 metadata.gzip 时须用 DecompressionStream 解压 rlib.data（本模块处理）

/** webR 实例类型（webr 无官方 .d.ts，按实际用法最小声明）。 */
export interface WebRInstance {
  init(): Promise<void>;
  evalRString(code: string): Promise<string>;
  evalRVoid(code: string): Promise<void>;
  /** webR 0.6.1 可能未暴露 close，按可选处理。 */
  close?(): Promise<void> | void;
  FS: {
    mkdir(path: string): Promise<void>;
    mount(
      type: string,
      options: { packages: { blob: Blob; metadata: unknown }[] },
      mountpoint: string,
    ): Promise<void>;
  };
}

/** 已就绪的 webR 运行时句柄。 */
export interface WebRHandle {
  webR: WebRInstance;
  /** 初始化 + 挂载 + 预置包就绪的耗时（毫秒），仅供首屏诊断。 */
  initMs: number;
  /** 是否已成功挂载 /rlib 预置包（失败时仍可用内置 base/stats，但无 DOE 包）。 */
  rlibMounted: boolean;
  /** 内置 + 预置包总数（installed.packages() 行数），诊断用。 */
  pkgCount: number;
}

let singleton: WebRHandle | null = null;
/** in-flight 初始化 promise：防并发多次 init（webR worker 重复创建）。 */
let singletonPromise: Promise<WebRHandle> | null = null;

/**
 * 惰性创建（并复用）浏览器 webR 运行时。DOE / 质量工程的 R 计算都经此单例，
 * 同一时刻只应存在一个 worker。重复调用返回已建好的单例。
 *
 * 并发安全：多个组件同时调用时，第二次看到 singletonPromise 非空即复用，
 * 避免创建多个 webR worker（约 70MB，重复创建会拖垮内存）。
 */
export function getWebR(): Promise<WebRHandle> {
  if (singleton) return Promise.resolve(singleton);
  if (singletonPromise) return singletonPromise;

  singletonPromise = (async () => {
    const t0 = performance.now();

    // 惰性动态 import：webr 本体 + vfs 约 46MB，不进主 bundle，按需加载。
    // 坑（ml.md 坑 5 同源，pyodideRuntime 已踩）：常量路径会被 esbuild 折叠成字面量，
    // Vite import-analysis 追加 `?import` 把 public/ 静态文件拖进转换管道 → 500。
    // @vite-ignore 对可静态求值的拼接失效；正解 = 依赖 window.location 的运行时 URL。
    const webrModulePath = new URL('webr.mjs', `${window.location.origin}/webr/`).href;
    const { WebR } = (await import(/* @vite-ignore */ webrModulePath)) as {
      WebR: new (opts: { baseUrl: string }) => WebRInstance;
    };
    // baseUrl 指向 /webr/，让 R.js 用 locateFile 从这里取 R.wasm / vfs 等。
    const webR = new WebR({ baseUrl: '/webr/' });
    await webR.init();

    // 挂载预置 33 包到 /rlib（浏览器无 NODEFS，WORKERFS 是唯一正解）。
    let rlibMounted = false;
    let pkgCount = 0;
    try {
      const metaRes = await fetch('/rlib/rlib.js.metadata');
      const metadata = await metaRes.json();
      const dataRes = await fetch('/rlib/rlib.data');
      let dataBuf = await dataRes.arrayBuffer();
      // 坑 3：镜像 gzip 压缩，浏览器须用 DecompressionStream 解压后再传 Blob。
      if (metadata.gzip) {
        dataBuf = await new Response(
          new Blob([dataBuf]).stream().pipeThrough(new DecompressionStream('gzip')),
        ).arrayBuffer();
      }
      const blob = new Blob([dataBuf]);
      await webR.FS.mkdir('/rlib');
      await webR.FS.mount('WORKERFS', { packages: [{ blob, metadata }] }, '/rlib');
      await webR.evalRVoid('.libPaths(c("/rlib", .libPaths()))');
      rlibMounted = true;
    } catch (e) {
      // 预置包挂载失败不致命：内置 base/stats 仍可用于简单 lm 等。
      console.warn('[webrRuntime] /rlib 挂载失败，仅内置包可用：', e);
    }

    const initMs = performance.now() - t0;
    try {
      const n = await webR.evalRString('as.character(length(installed.packages()[, "Package"]))');
      pkgCount = parseInt(n, 10) || 0;
    } catch {
      pkgCount = 0;
    }

    singleton = { webR, initMs, rlibMounted, pkgCount };
    return singleton;
  })();

  return singletonPromise;
}

/** 是否已有就绪的 webR 单例（不触发创建）。 */
export function hasWebR(): boolean {
  return singleton !== null;
}

/** 释放 webR worker（一般无需调用；单例生命周期与页面相同）。 */
export async function closeWebR(): Promise<void> {
  if (singleton) {
    try {
      singleton.webR.close?.();
    } catch {
      // webR 0.6.1 可能无 close 方法，忽略
    }
    singleton = null;
    singletonPromise = null;
  }
}
