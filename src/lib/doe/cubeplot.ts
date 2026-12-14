// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 立方体图（Cube Plot）内核 —— 纯 JS，零依赖。
// 对应 DEVELOPMENT_PLAN.md §Phase 2「DOE 设计诊断」剩余：三因子联合效应立方体图
// （JMP DOE 平台的 Cube Plot 对应物：2³ 顶点均值着色 + 棱效应）。
//
// 输入任意三列（±1 编码或任意两水平值，取列最小/最大为 low/high）+ 响应 y。
// 非两水平行的中间值（如 DSD 的 0 平面）不参与顶点，单独计数供提示。

export interface CubeVertex {
  /** 顶点编码：3 字符，如 "010" = A低 B高 C低 */
  key: string;
  /** 该角响应均值；无数据 = null */
  mean: number | null;
  count: number;
}

export interface CubeEdge {
  /** 两端顶点 key */
  from: string;
  to: string;
  /** 沿变化轴的棱效应 = mean(to) − mean(from)；任一缺数据 = null */
  effect: number | null;
}

export interface CubeData {
  names: [string, string, string];
  /** 8 顶点（含空角） */
  vertices: CubeVertex[];
  /** 12 棱 */
  edges: CubeEdge[];
  /** 参与顶点行的均值范围（着色标尺）；无数据 = null */
  range: { min: number; max: number } | null;
  /** 三个主效应 = mean(高水平) − mean(低水平)（平行棱平均差）；null = 缺角算不出。
   *  与 DoEAnalysis 面板同约定：数值 = ±1 编码回归系数的 2 倍 */
  mainEffects: (number | null)[];
  /** 三个 2FI（AB/AC/BC 顺序）= 1/4·Σ_c(m11−m01−m10+m00)，= 回归系数 2 倍 */
  interactions: (number | null)[];
  /** 被跳过的中间水平行数（如 DSD 中心平面） */
  skippedMid: number;
}

/** 把一列分成 low(0)/high(1)/mid(null)：取该列出现的 min 与 max。 */
function classifyColumn(col: number[]): { idx: (number | null)[]; min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (const v of col) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const tol = Math.max(Math.abs(max - min), 1) * 1e-9;
  const idx = col.map((v) => (Math.abs(v - min) <= tol ? 0 : Math.abs(v - max) <= tol ? 1 : null));
  return { idx, min, max };
}

/**
 * 计算立方体图数据。
 * @param names 三因子显示名
 * @param cols  三列编码值（等长）
 * @param y     响应
 */
export function computeCube(names: [string, string, string], cols: number[][], y: number[]): CubeData {
  if (cols.length !== 3) throw new Error('立方体图：需要恰好 3 列');
  const n = cols[0].length;
  if (y.length !== n) throw new Error('立方体图：响应长度与列不一致');
  const cls = cols.map(classifyColumn);
  const sums = new Map<string, { s: number; c: number }>();
  let skippedMid = 0;
  for (let r = 0; r < n; r++) {
    const a = cls[0].idx[r];
    const b = cls[1].idx[r];
    const c = cls[2].idx[r];
    if (a === null || b === null || c === null) {
      skippedMid++;
      continue;
    }
    const key = `${a}${b}${c}`;
    const cur = sums.get(key) ?? { s: 0, c: 0 };
    cur.s += y[r];
    cur.c += 1;
    sums.set(key, cur);
  }
  const vertices: CubeVertex[] = [];
  for (let t = 0; t < 8; t++) {
    const key = `${(t >> 2) & 1}${(t >> 1) & 1}${t & 1}`;
    const g = sums.get(key);
    vertices.push({ key, mean: g ? g.s / g.c : null, count: g?.c ?? 0 });
  }
  const vmap = new Map(vertices.map((v) => [v.key, v]));

  // 12 棱：每个 0 端顶点 × 3 轴 → from(该位=0) → to(该位=1)
  const edges: CubeEdge[] = [];
  for (let t = 0; t < 8; t++) {
    for (const bit of [4, 2, 1]) {
      if ((t & bit) !== 0) continue;
      const from = t.toString(2).padStart(3, '0');
      const to = (t | bit).toString(2).padStart(3, '0');
      const f = vmap.get(from);
      const g = vmap.get(to);
      edges.push({
        from,
        to,
        effect: f?.mean != null && g?.mean != null ? g.mean - f.mean : null,
      });
    }
  }

  const means = vertices.map((v) => v.mean).filter((v): v is number => v !== null);
  const range = means.length > 0 ? { min: Math.min(...means), max: Math.max(...means) } : null;

  // 主效应：A（位4）/B（位2）/C（位1），对各自 4 条平行棱求平均
  function mainEffect(bit: number): number | null {
    const diffs: number[] = [];
    for (let t = 0; t < 8; t++) {
      if ((t & bit) !== 0) continue;
      const v0 = vmap.get(t.toString(2).padStart(3, '0'));
      const v1 = vmap.get((t | bit).toString(2).padStart(3, '0'));
      if (!v0 || v0.mean === null || !v1 || v1.mean === null) return null;
      diffs.push(v1.mean - v0.mean);
    }
    return diffs.length ? diffs.reduce((p, d) => p + d, 0) / diffs.length : null;
  }
  // 2FI（标准 2^3 定义）：AB = 1/4 Σ_c ( m[1,1,c] − m[0,1,c] − m[1,0,c] + m[0,0,c] )，
  // 第三轴每层一项（cnt=2 ⇒ total/4）。缺任一 involved 角 → null。
  function interaction2(bitA: number, bitB: number): number | null {
    let total = 0;
    let cnt = 0;
    for (let t = 0; t < 8; t++) {
      if ((t & bitA) !== 0 || (t & bitB) !== 0) continue; // t = 第三轴位（A=B=0 基）
      const m00 = vmap.get(t.toString(2).padStart(3, '0'));
      const m01 = vmap.get((t | bitB).toString(2).padStart(3, '0'));
      const m10 = vmap.get((t | bitA).toString(2).padStart(3, '0'));
      const m11 = vmap.get((t | bitA | bitB).toString(2).padStart(3, '0'));
      if (!m00 || !m01 || !m10 || !m11) return null;
      if (m00.mean === null || m01.mean === null || m10.mean === null || m11.mean === null) return null;
      total += m11.mean - m01.mean - m10.mean + m00.mean;
      cnt++;
    }
    return cnt === 2 ? total / 4 : null;
  }

  const mainEffects = [mainEffect(4), mainEffect(2), mainEffect(1)];
  const interactions = [interaction2(4, 2), interaction2(4, 1), interaction2(2, 1)];

  return { names, vertices, edges, range, mainEffects, interactions, skippedMid };
}

/** 顶点着色调色板：t∈[0,1] 蓝 → 灰 → 红（与热/冷响应直觉一致，明度中段保持可读） */
export function cubeColor(t: number): string {
  const x = Math.max(0, Math.min(1, t));
  // 蓝 (66,120,215) → 浅 (245,240,230) → 红 (220,70,60)
  const lerp = (a: number, b: number, u: number) => Math.round(a + (b - a) * u);
  if (x <= 0.5) {
    const u = x / 0.5;
    return `rgb(${lerp(66, 245, u)},${lerp(120, 240, u)},${lerp(215, 230, u)})`;
  }
  const u = (x - 0.5) / 0.5;
  return `rgb(${lerp(245, 220, u)},${lerp(240, 70, u)},${lerp(230, 60, u)})`;
}

/** 文本前景色：根据底色亮度选深/浅 */
export function cubeTextColor(t: number): string {
  const x = Math.max(0, Math.min(1, t));
  const mid = x <= 0.5;
  const lum = mid ? 130 + 110 * (x / 0.5) : 240 - 110 * ((x - 0.5) / 0.5);
  return lum > 150 ? '#1e2229' : '#f5f6f8';
}
