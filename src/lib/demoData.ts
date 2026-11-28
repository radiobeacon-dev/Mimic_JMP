// SPDX-License-Identifier: AGPL-3.0-or-later
// 前端联动演示用的确定性模拟数据（半导体封装工艺参数 vs 良率）。
// 与 S5 基准的生成公式一致，便于肉眼核对交互结果；不依赖 DuckDB。

export interface DemoPoint {
  id: number;
  temp: number;
  pressure: number;
  yield: number;
  tool: number;
}

export const X_DOMAIN: [number, number] = [120, 180];
export const Y_DOMAIN: [number, number] = [40, 105];
export const PRESSURE_DOMAIN: [number, number] = [2, 10];

/** 线性同余伪随机，保证每次渲染数据完全一致（可复现）。 */
export function makeDemoData(n = 2000): DemoPoint[] {
  let seed = 20261127;
  const rnd = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const out: DemoPoint[] = [];
  for (let i = 0; i < n; i++) {
    const temp = 120 + rnd() * 60;
    const pressure = 2 + rnd() * 8;
    const u = rnd();
    out.push({
      id: i,
      temp,
      pressure,
      yield: 72 + 0.18 * (temp - 150) - 1.6 * (pressure - 6) + (u - 0.5) * 12,
      tool: i % 8,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Graph Builder 变量模型：可拖拽变量的元数据（名称 / 标签 / Vega-Lite 类型）
// ---------------------------------------------------------------------------

export interface GraphVariable {
  /** 数据字段名 */
  field: string;
  /** 显示标签 */
  label: string;
  /** Vega-Lite 类型：quantitative / nominal / ordinal */
  type: 'quantitative' | 'nominal' | 'ordinal';
  /** 是否类别字段（用于分组/着色语义） */
  categorical: boolean;
  /** 数值域（定量字段可选） */
  domain?: [number, number];
}

/** Graph Builder 可用的变量清单（demo 数据字段）。 */
export const GRAPH_VARIABLES: GraphVariable[] = [
  { field: 'temp', label: '温度', type: 'quantitative', categorical: false, domain: X_DOMAIN },
  { field: 'pressure', label: '压力', type: 'quantitative', categorical: false, domain: PRESSURE_DOMAIN },
  { field: 'yield', label: '良率', type: 'quantitative', categorical: false, domain: Y_DOMAIN },
  { field: 'tool', label: '机台', type: 'nominal', categorical: true },
];

/** 把 demo 数据行投影成 Graph Builder 图表用的字段子集。 */
export function toGraphRows(data: DemoPoint[]): Record<string, number | string>[] {
  return data.map((p) => ({
    id: p.id,
    temp: p.temp,
    pressure: p.pressure,
    yield: p.yield,
    tool: String(p.tool), // 类别字段转字符串，Vega-Lite nominal 更稳定
  }));
}

export interface HistBin {
  label: number;
  all: number;
  hit: number;
}

/** 全量淡色柱 + 选中深色柱（JMP Distribution 的典型画法）。 */
export function buildHistogram(points: DemoPoint[], hits: Set<number>, binWidth = 5): HistBin[] {
  const count = Math.round((X_DOMAIN[1] - X_DOMAIN[0]) / binWidth);
  const bins: HistBin[] = Array.from({ length: count }, (_, i) => ({
    label: X_DOMAIN[0] + i * binWidth, all: 0, hit: 0,
  }));
  for (const p of points) {
    const idx = Math.min(count - 1, Math.max(0, Math.floor((p.temp - X_DOMAIN[0]) / binWidth)));
    bins[idx].all += 1;
    if (hits.has(p.id)) bins[idx].hit += 1;
  }
  return bins;
}
