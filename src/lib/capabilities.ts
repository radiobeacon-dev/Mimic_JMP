// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * 运行时能力探针 —— 对应 Phase 0 遗留的「S1 Tauri WebView2 变体」。
 *
 * 这里只做**能力是否存在**的轻量探测，不是 Phase 1 的 S5 性能验收：
 * S5 要求「100 万行数据框选后全视图刷新 < 100ms」，需要 DuckDB-Wasm +
 * Vega-Lite 联动真正接起来之后才能测。本探针用于尽早发现 WebView2 缺少
 * WASM / SharedArrayBuffer 这类会导致架构返工的问题。
 */

export interface RuntimeCapabilities {
  /** WebAssembly 能否编译一个最小合法模块 */
  wasm: boolean;
  /** 编译该最小模块的耗时（毫秒），仅作纵向对比基线 */
  wasmCompileMs: number | null;
  /** DuckDB-Wasm 多线程需要 SharedArrayBuffer */
  sharedArrayBuffer: boolean;
  /** 跨域隔离状态，影响 SharedArrayBuffer 可用性 */
  crossOriginIsolated: boolean;
  /** Plotly 3D / WebGL 图表需要 */
  webgl2: boolean;
  /** 基于 UA 的 WebView2 提示（非权威判定） */
  webView2Hint: boolean;
  userAgent: string;
  /**
   * memory64 提案：WASM 内存可用 BigInt 索引、突破 4GB 上限（S1 Phase 0 需求）。
   * 检测方式：尝试编译一个用 memory64 的最小模块（memory section flags=0x04）。
   */
  memory64: boolean;
  /** bulk memory（memory.copy/fill）—— DuckDB 高效内存操作依赖 */
  bulkMemory: boolean;
  /** multi-value —— 多返回值（部分编译型 R 库用到） */
  multiValue: boolean;
  /** SIMD (128-bit) —— 数值计算密集路径的关键优化 */
  simd: boolean;
}

// 最小合法 WASM 模块：magic(\0asm) + version(1)，无 section。
const EMPTY_WASM_MODULE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

export async function probeRuntime(): Promise<RuntimeCapabilities> {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  let wasm = false;
  let wasmCompileMs: number | null = null;

  if (typeof WebAssembly !== 'undefined') {
    try {
      const t0 = performance.now();
      await WebAssembly.compile(EMPTY_WASM_MODULE);
      wasmCompileMs = Math.round((performance.now() - t0) * 100) / 100;
      wasm = true;
    } catch {
      wasm = false;
    }
  }

  // S1 Phase 0 关键 feature 探测（全部用 WebAssembly.validate 判定，只校验
  // 字节码合法性、不实例化，代价可忽略，且能在无 GPU/沙箱限制下工作）。
  //  · memory64：memory section flags=0x04（memory64 位）。这是 S1 核心需求
  //    （WASM 内存突破 4GB 上限），必须精确探测。
  //  · bulk-memory：函数体里放一条真 memory.copy（0xFC 0x0A）指令；
  //    multi-value / SIMD：type section 里声明多返回值 / v128 参数类型。
  //    四者模块字节均已在 V8 引擎下 validate 通过。
  const memory64 = typeof WebAssembly !== 'undefined'
    && WebAssembly.validate(memory64Module());
  const bulkMemory = typeof WebAssembly !== 'undefined'
    && WebAssembly.validate(bulkMemoryModule());
  const multiValue = typeof WebAssembly !== 'undefined'
    && WebAssembly.validate(multiValueModule());
  const simd = typeof WebAssembly !== 'undefined'
    && WebAssembly.validate(simdModule());
  let webgl2 = false;
  try {
    const canvas = document.createElement('canvas');
    webgl2 = canvas.getContext('webgl2') !== null;
  } catch {
    webgl2 = false;
  }

  return {
    wasm,
    wasmCompileMs,
    sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
    crossOriginIsolated: typeof globalThis.crossOriginIsolated === 'boolean'
      ? globalThis.crossOriginIsolated
      : false,
    webgl2,
    webView2Hint: /Edg\//.test(ua),
    userAgent: ua,
    memory64: memory64,
    bulkMemory: bulkMemory,
    multiValue: multiValue,
    simd: simd,
  };
}

/**
 * memory64 最小模块：memory section flags=0x04（memory64 位），min=0 无 max。
 * 已验证：validate=true。若引擎不支持 memory64，validate 返回 false。
 * 格式：magic + version + [section id=0x05, size=0x03, count=0x01, flags=0x04, min=0x00]
 */
function memory64Module(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x03, 0x01, 0x04, 0x00]);
}

/**
 * bulk-memory 探测模块：函数体里放一条 memory.copy 指令。
 *
 * 关键编码要点（实测踩坑）：
 *  - memory.copy 是 `0xFC` 前缀指令：`0xFC 0x0A <mem1:u32> <mem2:u32>`，共 4 字节；
 *    memory.fill 是 `0xFC 0x0B <mem:u32>`。
 *  - **三个 i32 参数（dst、src、len）必须从操作数栈取，因此 `i32.const` 必须写在
 *    memory.copy 之前**。顺序写反（指令在前、常量在后）会让栈不平衡，
 *    validate 恒 false，从而**误报引擎不支持 bulk-memory**——这是 S1 实测的真实坑。
 *  - section 必须按 id 升序：type(0x01) < function(0x03) < memory(0x05) < code(0x0a)。
 *  - code section 自身编码：`0x0a <size> 0x01 <body_size> <body>`，
 *    body 以 `0x00`（无 local 声明）开头、`0x0b`（end）结尾。
 */
function bulkMemoryModule(): Uint8Array<ArrayBuffer> {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const typeSec = [0x01, 0x04, 0x01, 0x60, 0x00, 0x00]; // 1 func, ()->()
  const funcSec = [0x03, 0x02, 0x01, 0x00];             // 1 func, type 0
  const memSec = [0x05, 0x03, 0x01, 0x00, 0x00];        // 1 memory, flags=0x00 min=0
  // 顺序：3 个 i32.const 0（压栈 dst/src/len），再 memory.copy，最后 end。
  const body = [0x00, 0x41, 0x00, 0x41, 0x00, 0x41, 0x00, 0xfc, 0x0a, 0x00, 0x00, 0x0b];
  const codeSec = [0x0a, body.length + 2, 0x01, body.length, ...body];
  return new Uint8Array([...header, ...typeSec, ...funcSec, ...memSec, ...codeSec]);
}

/**
 * multi-value（多返回值）最小模块：type section 里一个函数返回 2 个 i32。
 * validate 通过即支持多返回值。已验证：validate=true。
 */
function multiValueModule(): Uint8Array<ArrayBuffer> {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const typeSec = [0x01, 0x06, 0x01, 0x60, 0x00, 0x02, 0x7f, 0x7f]; // 1 func, ()->(i32,i32)
  return new Uint8Array([...header, ...typeSec]);
}

/**
 * SIMD（128-bit，v128 类型）最小模块：type section 里一个函数参数含 v128。
 * validate 通过即支持 SIMD。v128 类型码 = 0x7b。已验证：validate=true。
 */
function simdModule(): Uint8Array<ArrayBuffer> {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const typeSec = [0x01, 0x05, 0x01, 0x60, 0x01, 0x7b, 0x00]; // 1 func, (v128)->()
  return new Uint8Array([...header, ...typeSec]);
}
