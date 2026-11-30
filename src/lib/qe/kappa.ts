// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Kappa 属性一致性分析（Attribute Agreement Analysis，AIAG MSA 4th ed. §4）。
// 对应 docs/QUALITY_ENGINEERING_GUIDE.md §7「Kappa 属性一致性」。
//
// 场景：多个评价者（appraiser）对多个零件（part）做多次重复判定（trial），
// 判定是**类别**（如 通过/不通过、OK/NG、或多种缺陷类别）。需要回答：
//   ① 每个评价者自己重复判定是否一致（内部一致性 / within appraiser）；
//   ② 评价者之间对同一零件判定是否一致（评价者间 / between appraisers）；
//   ③ 每个评价者与标准/参考判定是否一致（vs standard，可选）。
//
// 统计量（与 Minitab「Attribute Agreement Analysis」同口径）：
//   · Cohen's Kappa（2 个评分者）：κ = (Po − Pe)/(1 − Pe)
//       Po = 观测一致比例 = Σ对角 / N；Pe = 期望一致比例 = Σ(row_i·col_i)/N²
//   · Fleiss' Kappa（≥3 个评分者）：κ = (P̄ − P̄e)/(1 − P̄e)
//       P̄ = 各 subject 观测一致度均值；P̄e = Σ p_j²（p_j = 类别 j 的总比例）
//   · %一致 = 完全一致的评价对数 / 总评价对数（或逐零件全同比例）
//   · 判定阈值（Landis & Koch 1977 / AIAG 惯例）：
//       κ ≥ 0.75 很好；0.4 ≤ κ < 0.75 尚可；κ < 0.4 差（需改进）
//
// 数据形态约定：每行 = 一条判定记录（一个评价者对一个零件的一次重复判定）。
// 内核不做分布假设，纯计数（列联表）驱动，零依赖、可被 Node 22 类型擦除执行。
//
// 不使用 enum / namespace / 参数属性 / private。

/** 一条判定记录：一个评价者对某个零件的一次重复判定。 */
export interface AgreementJudgment {
  /** 零件标识（分组键） */
  part: string | number;
  /** 评价者标识 */
  appraiser: string | number;
  /** 重复试验序号（1-based；同一零件同评价者内去重） */
  trial: number;
  /** 判定类别（字符串或数字，均视为名义类别） */
  judgment: string | number;
}

/** 单个评价者的内部一致性（重复试验间）。 */
export interface WithinAgreement {
  appraiser: string | number;
  /** 判定总数 */
  n: number;
  /** 内部一致 %（该评价者对每个零件的重复判定完全一致的零件比例） */
  percentAgreement: number;
  /** 内部一致性 Kappa（同一人重复试验按 Fleiss' Kappa 算；<2 次重复为 null） */
  kappa: number | null;
}

/** 单个评价者与标准判定的一致性。 */
export interface VsStandardAgreement {
  appraiser: string | number;
  /** 与标准一致的 % */
  percentAgreement: number;
  /** Cohen's Kappa vs 标准 */
  kappa: number | null;
}

/** 评价者间一致性（对同一零件的判定是否一致）。 */
export interface BetweenAgreement {
  /** 各评价者代表判定全同的零件比例 */
  percentAgreement: number;
  /** Fleiss' Kappa（用各评价者对每个零件的代表判定） */
  kappa: number;
}

export interface KappaResult {
  nParts: number;
  nAppraisers: number;
  nTrials: number;
  /** 出现的类别集合（排序） */
  categories: (string | number)[];
  /** 评价者间一致性 */
  between: BetweenAgreement;
  /** 每个评价者的内部一致性 */
  within: WithinAgreement[];
  /** 每个评价者 vs 标准（仅当提供 standard 时非 null） */
  vsStandard: VsStandardAgreement[] | null;
  /** 数据是否满足至少 2 评价者 × 2 零件 */
  ok: boolean;
}

/** 判定阈值分级（AIAG / Landis-Koch 惯例）。 */
export function kappaGrade(k: number | null): { label: string; ok: boolean } {
  if (k == null) return { label: '无法判定', ok: false };
  if (k >= 0.75) return { label: '很好', ok: true };
  if (k >= 0.4) return { label: '尚可', ok: true };
  return { label: '差（需改进）', ok: false };
}

// ---------------------------------------------------------------------------
// Cohen's Kappa（2 个评分者）
// ---------------------------------------------------------------------------

/**
 * Cohen's Kappa：两个等长评分向量间的一致性（控制随机一致，非简单 % 一致）。
 * 返回 null 若两向量长度 < 2 或类别退化（所有评分同一类 → Pe=1，κ 无定义）。
 */
export function cohensKappa(a: (string | number)[], b: (string | number)[]): number | null {
  if (a.length !== b.length || a.length < 2) return null;
  const cats = new Set<(string | number)>([...a, ...b]);
  if (cats.size < 2) return null; // 全同类别，Kappa 无定义（Po=Pe=1）
  const keys = [...cats];
  const idx = new Map(keys.map((k, i) => [k, i]));
  const n = a.length;
  // 列联表
  const m = keys.length;
  const table: number[][] = Array.from({ length: m }, () => new Array(m).fill(0));
  for (let i = 0; i < n; i++) table[idx.get(a[i])!][idx.get(b[i])!]++;
  let po = 0;
  const row = new Array(m).fill(0);
  const col = new Array(m).fill(0);
  for (let i = 0; i < m; i++) {
    po += table[i][i];
    for (let j = 0; j < m; j++) { row[i] += table[i][j]; col[j] += table[i][j]; }
  }
  po /= n;
  let pe = 0;
  for (let i = 0; i < m; i++) pe += (row[i] * col[i]) / (n * n);
  if (pe >= 1) return null;
  return (po - pe) / (1 - pe);
}

// ---------------------------------------------------------------------------
// Fleiss' Kappa（≥3 个评分者，多分类）
// ---------------------------------------------------------------------------

/**
 * Fleiss' Kappa：k 个评分者对 N 个 subject 的一致性。
 * @param ratings 每行 = 一个 subject 的 k 个评分（行间长度须一致，= 评分者数）。
 *                评分是类别。k 可为 2（此时与 Cohen 不同定义，但为多评分者推广）。
 */
export function fleissKappa(ratings: (string | number)[][]): number {
  const n = ratings.length;
  if (n < 2) throw new Error('Fleiss Kappa 至少需要 2 个 subject');
  const k = ratings[0].length;
  if (k < 2) throw new Error('Fleiss Kappa 至少需要 2 个评分者');
  for (const r of ratings) {
    if (r.length !== k) throw new Error('所有 subject 的评分者数必须一致');
  }
  const cats = new Set<(string | number)>();
  for (const r of ratings) for (const v of r) cats.add(v);
  const keys = [...cats];
  const idx = new Map(keys.map((c, i) => [c, i]));
  const m = keys.length;
  // 每行计数 + 类别总比例
  let pBar = 0; // P̄：各 subject 观测一致度均值
  const catTotal = new Array(m).fill(0);
  for (const r of ratings) {
    const cnt = new Array(m).fill(0);
    for (const v of r) { cnt[idx.get(v)!]++; catTotal[idx.get(v)!]++; }
    // P_i = [Σ_j n_ij(n_ij−1)] / [k(k−1)]
    let sum = 0;
    for (let j = 0; j < m; j++) sum += cnt[j] * (cnt[j] - 1);
    pBar += sum / (k * (k - 1));
  }
  pBar /= n;
  // P̄e = Σ p_j²
  const total = n * k;
  let pBarE = 0;
  for (let j = 0; j < m; j++) { const pj = catTotal[j] / total; pBarE += pj * pj; }
  const denom = 1 - pBarE;
  if (denom <= 0) throw new Error('Fleiss Kappa 退化：所有评分同一类');
  return (pBar - pBarE) / denom;
}

// ---------------------------------------------------------------------------
// 属性一致性分析（编排层）
// ---------------------------------------------------------------------------

/** 众数类别（平局取首个出现）。 */
function modeOf(vals: (string | number)[]): string | number {
  const cnt = new Map<string | number, number>();
  for (const v of vals) cnt.set(v, (cnt.get(v) ?? 0) + 1);
  let best = vals[0], bestN = -1;
  for (const [v, c] of cnt) { if (c > bestN) { bestN = c; best = v; } }
  return best;
}

/**
 * 属性一致性分析。
 *
 * @param rows      判定记录（每行 = 一个评价者对零件的一次重复判定）
 * @param standard  可选：零件 → 标准判定 的 Map。提供则计算「评价者 vs 标准」。
 *
 * 约定：
 *   · 评价者间：每个评价者对每个零件取**众数判定**（多次重复折中）作为代表，
 *     再对所有评价者的代表判定做 Fleiss' Kappa；
 *   · 内部一致性：每个评价者，把每个零件的重复判定视为对该零件的多次评分，
 *     用 Fleiss' Kappa（k = 重复次数）。
 */
export function attributeAgreement(
  rows: AgreementJudgment[],
  standard?: Map<string | number, string | number>,
): KappaResult {
  if (rows.length === 0) throw new Error('至少需要 1 条判定记录');
  // 分组：appraiser → part → 判定列表
  const byAppraiser = new Map<string | number, Map<string | number, (string | number)[]>>();
  const parts = new Set<string | number>();
  const appraisers = new Set<string | number>();
  const allCats = new Set<string | number>();
  for (const r of rows) {
    parts.add(r.part);
    appraisers.add(r.appraiser);
    allCats.add(r.judgment);
    if (!byAppraiser.has(r.appraiser)) byAppraiser.set(r.appraiser, new Map());
    const pm = byAppraiser.get(r.appraiser)!;
    if (!pm.has(r.part)) pm.set(r.part, []);
    pm.get(r.part)!.push(r.judgment);
  }
  const partArr = [...parts];
  const apprArr = [...appraisers];
  const cats = [...allCats].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const nTrials = Math.max(...[...byAppraiser.values()].flatMap((pm) => [...pm.values()].map((v) => v.length)));

  // ── 评价者间：各评价者对每零件的众数判定 ──
  const betweenRows: (string | number)[][] = partArr.map((part) =>
    apprArr.map((appr) => modeOf(byAppraiser.get(appr)!.get(part) ?? [])),
  );
  // 不足 2 零件时 Fleiss 无定义 → 给 0（单零件/单评价者的退化场景，不做统计推断）
  let betweenKappa: number;
  try { betweenKappa = fleissKappa(betweenRows); } catch { betweenKappa = 0; }
  // 逐零件全同比例
  let betweenFull = 0;
  for (const row of betweenRows) {
    if (row.every((v) => v === row[0])) betweenFull++;
  }
  const between: BetweenAgreement = {
    percentAgreement: (betweenFull / partArr.length) * 100,
    kappa: betweenKappa,
  };

  // ── 内部一致性（每个评价者）──
  const within: WithinAgreement[] = apprArr.map((appr) => {
    const pm = byAppraiser.get(appr)!;
    let n = 0;
    let full = 0;
    const trialsRows: (string | number)[][] = [];
    for (const judgments of pm.values()) {
      n += judgments.length;
      // 每个零件：重复判定是否全同
      if (judgments.every((j) => j === judgments[0])) full++;
      // Fleiss' Kappa 数据：该零件的重复判定（多个"评分者"= 同一人重复）
      if (judgments.length >= 2) trialsRows.push(judgments);
    }
    let kappa: number | null = null;
    if (trialsRows.length >= 2 && trialsRows[0].length >= 2) {
      try { kappa = fleissKappa(trialsRows); } catch { kappa = null; }
    }
    return { appraiser: appr, n, percentAgreement: (full / pm.size) * 100, kappa };
  });

  // ── 评价者 vs 标准（可选）──
  let vsStandard: VsStandardAgreement[] | null = null;
  if (standard) {
    vsStandard = apprArr.map((appr) => {
      let agree = 0;
      let total = 0;
      const stdJudgments: (string | number)[] = [];
      const apprJudgments: (string | number)[] = [];
      for (const part of partArr) {
        const std = standard.get(part);
        if (std == null) continue;
        // 用该评价者对该零件的代表判定（众数）vs 标准
        const rep = modeOf(byAppraiser.get(appr)!.get(part) ?? []);
        total++;
        if (rep === std) agree++;
        stdJudgments.push(std);
        apprJudgments.push(rep);
      }
      const kappa = total >= 2 ? cohensKappa(apprJudgments, stdJudgments) : null;
      return { appraiser: appr, percentAgreement: total > 0 ? (agree / total) * 100 : 0, kappa };
    });
  }

  return {
    nParts: partArr.length,
    nAppraisers: apprArr.length,
    nTrials,
    categories: cats,
    between,
    within,
    vsStandard,
    ok: apprArr.length >= 2 && partArr.length >= 2,
  };
}
