/*
 * Token Radar v6 model, written in-session.
 *
 * Everything below is computed offline from the sealed snapshot at run
 * time: a nested-validated peer-record propensity, a conditional market
 * cap proxy chosen by nested validation, coupled bootstrap rank ranges,
 * and break-even farm scenarios. A peer-record propensity estimates how
 * often similar peers have token fields recorded in this snapshot; it is
 * not a forecast that a protocol will launch a token, and the implied
 * value is a ranking key, not a price.
 */

export interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  age_days: number | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

const BOOTSTRAP_DRAWS = 256;
const BOOTSTRAP_SEED = 7312026;
/* Four outer repeats: the board propensity averages four honest OOF
 * predictions per row, which stabilizes both the score and the reported
 * metrics against any single fold assignment. */
const OUTER_SEEDS = [20261213, 8675309, 424242, 1357911];
const LAMBDAS = [0.01, 0.03, 0.1, 0.3, 1, 3, 10];

const EXCLUDED_CATEGORIES = new Set([
  "Bridge",
  "Canonical Bridge",
  "Liquid Staking",
  "Liquid Restaking",
  "Restaked BTC",
  "CEX",
]);
const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX =
  /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

const FARM_BASE = {
  capital_usd: 500,
  holding_days: 30,
  annual_capital_hurdle_rate: 0.05,
  labor_value_usd_per_hour: 15,
  gas_usd_per_transaction: 2.5,
  protocol_fee_usd_per_transaction: 0.5,
  capital_risk_reserve_fraction: 0.02,
  assumed_reward_pool_usd: 1_000_000,
  assumed_unlock_fraction: 0.5,
  assumed_eligible_wallets: 20_000,
  assumed_eligibility_probability: 0.5,
  assumed_launch_probability_for_scenario: 0.15,
  hypothetical_launch_fdv_usd: 100_000_000,
  net_per_hour_hurdle_usd: 0,
};

/* ------------------------- small numeric helpers ------------------------ */

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function rounded(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function median(values: number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function quantile(values: number[], q: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = clamp(q, 0, 1) * (sorted.length - 1);
  const low = Math.floor(pos);
  const high = Math.ceil(pos);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (pos - low);
}

/* Code-unit text order. localeCompare depends on the runtime locale and
 * ICU data, so it must never decide a tie that reaches the output bytes. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/* Deterministic PRNG so reruns are byte-identical. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffledIndices(count: number, seed: number): number[] {
  const order = Array.from({ length: count }, (_, i) => i);
  const random = mulberry32(seed);
  for (let i = count - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

function foldsOf(count: number, foldCount: number, seed: number): number[][] {
  const order = shuffledIndices(count, seed);
  const folds: number[][] = Array.from({ length: foldCount }, () => []);
  order.forEach((index, position) => folds[position % foldCount].push(index));
  return folds;
}

/* --------------------------- snapshot parsing --------------------------- */

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function nullableString(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  return requireString(value, label);
}

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function nullableNumber(value: unknown, label: string): number | null {
  if (value === null || value === undefined) return null;
  return requireNumber(value, label);
}

export function parseSnapshot(raw: unknown): Snapshot {
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  const root = asRecord(parsed, "snapshot");
  const asOf = requireString(root.as_of, "snapshot.as_of");
  const source = requireString(root.source, "snapshot.source");
  const floorUsd = requireNumber(root.floor_usd, "snapshot.floor_usd");
  if (!Array.isArray(root.protocols)) {
    throw new Error("snapshot.protocols must be an array");
  }
  if (!Array.isArray(root.watchlist)) {
    throw new Error("snapshot.watchlist must be an array");
  }
  const watchlist = root.watchlist.map((slug, i) =>
    requireString(slug, `snapshot.watchlist[${i}]`),
  );
  const asOfMs = Date.parse(asOf);
  const protocols = root.protocols.map((entry, i): Protocol => {
    const label = `snapshot.protocols[${i}]`;
    const row = asRecord(entry, label);
    const chainsRaw = row.chains;
    if (
      !Array.isArray(chainsRaw) ||
      chainsRaw.some((chain) => typeof chain !== "string")
    ) {
      throw new Error(`${label}.chains must be an array of strings`);
    }
    const tvl = requireNumber(row.tvl_usd, `${label}.tvl_usd`);
    if (tvl < 0) throw new Error(`${label}.tvl_usd cannot be negative`);
    const rawMcap = nullableNumber(row.mcap_usd, `${label}.mcap_usd`);
    // The sealed snapshot uses -1 as a sentinel for a token whose market
    // cap the source does not carry; keep the token record, drop it.
    const mcap = rawMcap !== null && rawMcap < 0 ? null : rawMcap;
    const listedAt = nullableString(row.listed_at, `${label}.listed_at`);
    const listedMs = listedAt === null ? Number.NaN : Date.parse(listedAt);
    const ageDays =
      Number.isFinite(asOfMs) && Number.isFinite(listedMs)
        ? Math.max(0, Math.floor((asOfMs - listedMs) / 86_400_000))
        : null;
    return {
      slug: requireString(row.slug, `${label}.slug`),
      name: requireString(row.name, `${label}.name`),
      category: nullableString(row.category, `${label}.category`),
      chains: chainsRaw as string[],
      tvl_usd: tvl,
      change_7d: nullableNumber(row.change_7d, `${label}.change_7d`),
      mcap_usd: mcap,
      listed_at: listedAt,
      gecko_id: nullableString(row.gecko_id, `${label}.gecko_id`),
      symbol: nullableString(row.symbol, `${label}.symbol`),
      age_days: ageDays,
    };
  });
  return {
    as_of: asOf,
    source,
    floor_usd: floorUsd,
    protocols,
    watchlist,
  };
}

/* --------------------- universe and accounting rules -------------------- */

function hasTokenRecord(protocol: Protocol): boolean {
  return (
    protocol.mcap_usd !== null ||
    protocol.gecko_id !== null ||
    protocol.symbol !== null
  );
}

type ExclusionReason =
  | "excluded_category"
  | "version_suffix"
  | "wrapped_or_staked_name"
  | "exchange_name_prefix";

function exclusionReason(protocol: Protocol): ExclusionReason | null {
  if (protocol.category !== null && EXCLUDED_CATEGORIES.has(protocol.category)) {
    return "excluded_category";
  }
  if (VERSION_SUFFIX.test(protocol.name)) return "version_suffix";
  if (WRAPPED_WORD.test(protocol.name)) return "wrapped_or_staked_name";
  if (EXCHANGE_PREFIX.test(protocol.name)) return "exchange_name_prefix";
  return null;
}

/* --------------------- peer-record propensity model --------------------- */

interface FeatureSpec {
  names: string[];
  topCategories: string[];
  topChains: string[];
  // Lookup indexes over the two lists above, built once per spec so
  // featureRow (called hundreds of thousands of times across nested
  // selection and bootstrap refits) marks indicators by index instead
  // of rescanning the lists for every row. Same 0/1 values.
  categoryIndex: Map<string, number>;
  chainIndex: Map<string, number>;
}

function topCounted(counts: Map<string, number>, limit: number): string[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
    .slice(0, limit)
    .map(([value]) => value);
}

function featureSpec(peerPool: Protocol[]): FeatureSpec {
  // Count in first-occurrence order, exactly as a per-protocol pick
  // would, but without allocating a throwaway array per protocol.
  const categoryCounts = new Map<string, number>();
  const chainCounts = new Map<string, number>();
  for (const protocol of peerPool) {
    if (protocol.category !== null) {
      categoryCounts.set(
        protocol.category,
        (categoryCounts.get(protocol.category) ?? 0) + 1,
      );
    }
    for (const chain of protocol.chains) {
      chainCounts.set(chain, (chainCounts.get(chain) ?? 0) + 1);
    }
  }
  const topCategories = topCounted(categoryCounts, 8);
  const topChains = topCounted(chainCounts, 8);
  const names = [
    "log_tvl",
    "centered_log_tvl_squared",
    "log_tracking_age_days",
    "tracking_age_missing",
    "change_7d_clipped_fraction",
    "change_7d_missing",
    "log_chain_count",
    "tvl_at_or_above_floor",
    // Tracking age enters as thresholds as well as a log term: in the
    // peer pool the recorded-token rate steps up after roughly one,
    // two and three years on the tracker instead of rising smoothly
    // in log age, and a pure log term understates that step. The two
    // interactions let the age and chain-count slopes differ for
    // large protocols. All six are fixed transforms of snapshot
    // fields, chosen before validation and refit inside every fold;
    // none of them uses the label.
    "tracking_age_at_least_1y",
    "tracking_age_at_least_2y",
    "tracking_age_at_least_3y",
    "log_tracking_age_squared",
    "log_tracking_age_x_centered_log_tvl",
    "log_chain_count_x_centered_log_tvl",
    ...topCategories.map((category) => `category:${category}`),
    "category:other",
    "category:missing",
    ...topChains.map((chain) => `chain:${chain}`),
  ];
  return {
    names,
    topCategories,
    topChains,
    categoryIndex: new Map<string, number>(
      topCategories.map((category, i): [string, number] => [category, i]),
    ),
    chainIndex: new Map<string, number>(
      topChains.map((chain, i): [string, number] => [chain, i]),
    ),
  };
}

function featureRow(
  protocol: Protocol,
  spec: FeatureSpec,
  floorUsd: number,
): number[] {
  const logTvl = Math.log10(Math.max(protocol.tvl_usd, 1));
  const centered = logTvl - 7.5;
  const logAge =
    protocol.age_days === null ? 0 : Math.log10(protocol.age_days + 1);
  const logChains = Math.log10(protocol.chains.length + 1);
  const ageDays = protocol.age_days ?? -1;
  const row = [
    logTvl,
    centered * centered,
    logAge,
    protocol.age_days === null ? 1 : 0,
    protocol.change_7d === null
      ? 0
      : clamp(protocol.change_7d / 100, -0.9, 2),
    protocol.change_7d === null ? 1 : 0,
    logChains,
    protocol.tvl_usd >= floorUsd ? 1 : 0,
    ageDays >= 365 ? 1 : 0,
    ageDays >= 730 ? 1 : 0,
    ageDays >= 1095 ? 1 : 0,
    logAge * logAge,
    logAge * centered,
    logChains * centered,
  ];
  const categoryFlags = new Array<number>(spec.topCategories.length).fill(0);
  let categoryOther = 0;
  if (protocol.category !== null) {
    const categoryAt = spec.categoryIndex.get(protocol.category);
    if (categoryAt === undefined) categoryOther = 1;
    else categoryFlags[categoryAt] = 1;
  }
  for (const flag of categoryFlags) row.push(flag);
  row.push(categoryOther);
  row.push(protocol.category === null ? 1 : 0);
  const chainFlags = new Array<number>(spec.topChains.length).fill(0);
  for (const chain of protocol.chains) {
    const chainAt = spec.chainIndex.get(chain);
    if (chainAt !== undefined) chainFlags[chainAt] = 1;
  }
  for (const flag of chainFlags) row.push(flag);
  return row;
}

interface LogisticModel {
  weights: number[];
  means: number[];
  scales: number[];
}

function sigmoid(z: number): number {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

function fitLogistic(
  features: number[][],
  labels: number[],
  lambda: number,
): LogisticModel {
  const width = features[0].length;
  const n = features.length;
  const means = new Array<number>(width).fill(0);
  const scales = new Array<number>(width).fill(1);
  for (let j = 0; j < width; j += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) sum += features[i][j];
    const mean = sum / n;
    let squared = 0;
    for (let i = 0; i < n; i += 1) squared += (features[i][j] - mean) ** 2;
    const variance = squared / n;
    means[j] = mean;
    scales[j] = Math.sqrt(variance) || 1;
  }
  // Flat row-major design (intercept in column 0). This solver runs
  // about a thousand times per board (nested selection plus bootstrap
  // refits) and dominates the runtime, so the Newton loop below works
  // on typed arrays instead of nested number arrays and closures. The
  // flattening is purely representational: every accumulation keeps
  // its original order and expression shape (rows in order, z summed
  // from 0 across columns, gradient and Hessian accumulated row by
  // row), so the fitted weights are bit-identical to the nested-array
  // version and the board bytes do not change.
  const stride = width + 1;
  const design = new Float64Array(n * stride);
  for (let i = 0; i < n; i += 1) {
    const rowOffset = i * stride;
    design[rowOffset] = 1;
    const row = features[i];
    for (let j = 0; j < width; j += 1) {
      design[rowOffset + j + 1] = (row[j] - means[j]) / scales[j];
    }
  }
  const weights = new Float64Array(stride);
  let labelSum = 0;
  for (let i = 0; i < n; i += 1) labelSum += labels[i];
  const prevalence = clamp(labelSum / labels.length, 0.01, 0.99);
  weights[0] = Math.log(prevalence / (1 - prevalence));
  // Damped Newton (IRLS) on mean log-loss + lambda/(2n) * ||w[1:]||^2.
  // The problem is small (hundreds of rows, ~27 features) and convex, so
  // a second-order solver reaches a verifiable optimum instead of
  // depending on a fixed gradient-descent step budget; lambda selection
  // then compares penalties, not optimizer error. Backtracking line
  // search guarantees the objective never increases.
  //
  // The objective at the current weights is accumulated during the
  // gradient pass from the same z values, and an accepted line-search
  // candidate hands its objective and its z vector to the next
  // iteration, so each iteration evaluates the objective once (for
  // the candidate) instead of twice. Reused values are the exact
  // floats the recomputation would produce.
  const zBuffer = new Float64Array(n);
  let haveCachedZ = false;
  let cachedObjective: number | null = null;
  const candidateObjective = (w: Float64Array): number => {
    let total = 0;
    for (let i = 0; i < n; i += 1) {
      const rowOffset = i * stride;
      let z = 0;
      for (let j = 0; j < stride; j += 1) z += design[rowOffset + j] * w[j];
      zBuffer[i] = z;
      total += Math.log1p(Math.exp(-Math.abs(z))) + Math.max(z, 0) - labels[i] * z;
    }
    let penalty = 0;
    for (let j = 1; j <= width; j += 1) penalty += w[j] * w[j];
    return total / n + (lambda / (2 * n)) * penalty;
  };
  const gradient = new Float64Array(stride);
  const hessian = new Float64Array(stride * stride);
  for (let iteration = 0; iteration < 50; iteration += 1) {
    gradient.fill(0);
    hessian.fill(0);
    let objectiveTotal = 0;
    for (let i = 0; i < n; i += 1) {
      const rowOffset = i * stride;
      let z: number;
      if (haveCachedZ) {
        z = zBuffer[i];
      } else {
        z = 0;
        for (let j = 0; j < stride; j += 1) {
          z += design[rowOffset + j] * weights[j];
        }
      }
      if (cachedObjective === null) {
        objectiveTotal +=
          Math.log1p(Math.exp(-Math.abs(z))) + Math.max(z, 0) - labels[i] * z;
      }
      const p = sigmoid(z);
      const error = p - labels[i];
      const curvature = Math.max(p * (1 - p), 1e-9) / n;
      for (let j = 0; j <= width; j += 1) {
        const designJ = design[rowOffset + j];
        gradient[j] += (error * designJ) / n;
        const curvatureJ = curvature * designJ;
        const hessianRow = j * stride;
        for (let k = j; k <= width; k += 1) {
          hessian[hessianRow + k] += curvatureJ * design[rowOffset + k];
        }
      }
    }
    for (let j = 1; j <= width; j += 1) {
      gradient[j] += (lambda / n) * weights[j];
      hessian[j * stride + j] += lambda / n;
    }
    for (let j = 0; j <= width; j += 1) {
      for (let k = 0; k < j; k += 1) {
        hessian[j * stride + k] = hessian[k * stride + j];
      }
      hessian[j * stride + j] += 1e-10;
    }
    let gradNorm = 0;
    for (let j = 0; j < stride; j += 1) {
      gradNorm = Math.max(gradNorm, Math.abs(gradient[j]));
    }
    if (gradNorm < 1e-7) break;
    const step = solveLinearInPlace(hessian, gradient, stride);
    if (step === null) break;
    let current: number;
    if (cachedObjective !== null) {
      current = cachedObjective;
    } else {
      let penalty = 0;
      for (let j = 1; j <= width; j += 1) penalty += weights[j] * weights[j];
      current = objectiveTotal / n + (lambda / (2 * n)) * penalty;
    }
    let scale = 1;
    let accepted = false;
    for (let halvings = 0; halvings < 30; halvings += 1) {
      const candidate = new Float64Array(stride);
      for (let j = 0; j < stride; j += 1) {
        candidate[j] = weights[j] - scale * step[j];
      }
      const candidateValue = candidateObjective(candidate);
      if (candidateValue <= current) {
        weights.set(candidate);
        cachedObjective = candidateValue;
        haveCachedZ = true;
        accepted = true;
        break;
      }
      scale /= 2;
    }
    if (!accepted) break;
  }
  return { weights: [...weights], means, scales };
}

/* Gaussian elimination with partial pivoting on a flat row-major
 * matrix; null when singular. Pivot choice (strictly greater wins),
 * elimination and back-substitution order match the original nested
 * augmented-matrix version exactly, so solutions are bit-identical;
 * each right-hand-side entry is updated with the same expression the
 * augmented column received. Both inputs are mutated, which is safe
 * at both call sites because the caller rebuilds them from zero on
 * every solver iteration. */
function solveLinearInPlace(
  matrix: Float64Array,
  rhs: Float64Array,
  size: number,
): Float64Array | null {
  for (let col = 0; col < size; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < size; row += 1) {
      if (Math.abs(matrix[row * size + col]) > Math.abs(matrix[pivot * size + col])) {
        pivot = row;
      }
    }
    if (Math.abs(matrix[pivot * size + col]) < 1e-12) return null;
    if (pivot !== col) {
      const colRow = col * size;
      const pivotRow = pivot * size;
      for (let k = 0; k < size; k += 1) {
        const held = matrix[colRow + k];
        matrix[colRow + k] = matrix[pivotRow + k];
        matrix[pivotRow + k] = held;
      }
      const heldRhs = rhs[col];
      rhs[col] = rhs[pivot];
      rhs[pivot] = heldRhs;
    }
    const pivotRow = col * size;
    for (let row = col + 1; row < size; row += 1) {
      const rowOffset = row * size;
      const factor = matrix[rowOffset + col] / matrix[pivotRow + col];
      for (let k = col; k < size; k += 1) {
        matrix[rowOffset + k] -= factor * matrix[pivotRow + k];
      }
      rhs[row] -= factor * rhs[col];
    }
  }
  const solution = new Float64Array(size);
  for (let row = size - 1; row >= 0; row -= 1) {
    const rowOffset = row * size;
    let sum = rhs[row];
    for (let k = row + 1; k < size; k += 1) {
      sum -= matrix[rowOffset + k] * solution[k];
    }
    solution[row] = sum / matrix[rowOffset + row];
  }
  return solution;
}

function predictLogistic(model: LogisticModel, row: number[]): number {
  let z = model.weights[0];
  for (let j = 0; j < row.length; j += 1) {
    z += (model.weights[j + 1] * (row[j] - model.means[j])) / model.scales[j];
  }
  return clamp(sigmoid(z), 0.001, 0.999);
}

interface BinaryMetrics {
  n_predictions: number;
  positive_records: number;
  negative_records: number;
  auc: number;
  brier: number;
  log_loss: number;
}

function binaryMetrics(labels: number[], scores: number[]): BinaryMetrics {
  const positives = labels.filter((v) => v === 1).length;
  const negatives = labels.length - positives;
  let wins = 0;
  let pairs = 0;
  for (let i = 0; i < labels.length; i += 1) {
    if (labels[i] !== 1) continue;
    for (let j = 0; j < labels.length; j += 1) {
      if (labels[j] !== 0) continue;
      pairs += 1;
      if (scores[i] > scores[j]) wins += 1;
      else if (scores[i] === scores[j]) wins += 0.5;
    }
  }
  let brier = 0;
  let logLoss = 0;
  for (let i = 0; i < labels.length; i += 1) {
    const p = clamp(scores[i], 1e-9, 1 - 1e-9);
    brier += (p - labels[i]) ** 2;
    logLoss += -(labels[i] * Math.log(p) + (1 - labels[i]) * Math.log(1 - p));
  }
  return {
    n_predictions: labels.length,
    positive_records: positives,
    negative_records: negatives,
    auc: rounded(pairs === 0 ? 0.5 : wins / pairs, 4),
    brier: rounded(brier / labels.length, 4),
    log_loss: rounded(logLoss / labels.length, 4),
  };
}

/* Inner-fold penalty selection. The top-category and top-chain
 * indicators are reselected from each inner training fold alone, so no
 * held-out row influences which features exist; selection compares the
 * unrounded Brier score and only the reported values are rounded. */
function selectLambda(
  protocols: Protocol[],
  floorUsd: number,
  seed: number,
): { lambda: number; candidate_brier: { lambda: number; brier: number }[] } {
  const labels = protocols.map((protocol) =>
    hasTokenRecord(protocol) ? 1 : 0,
  );
  const folds = foldsOf(protocols.length, 5, seed);
  // Each inner fold's spec, training features and held-out rows are
  // pure functions of the fold, identical for all seven penalties, so
  // they are built once and reused; fitLogistic only reads them. The
  // fold-internal indicator reselection above is unchanged.
  const foldData = folds.map((fold) => {
    const held = new Set(fold);
    const train = protocols.filter((_, i) => !held.has(i));
    const spec = featureSpec(train);
    return {
      fold,
      trainFeatures: train.map((protocol) =>
        featureRow(protocol, spec, floorUsd),
      ),
      trainLabels: train.map((protocol) =>
        hasTokenRecord(protocol) ? 1 : 0,
      ),
      heldRows: fold.map((i) => featureRow(protocols[i], spec, floorUsd)),
    };
  });
  const raw = LAMBDAS.map((lambda) => {
    const scores = new Array<number>(protocols.length).fill(0);
    for (const data of foldData) {
      const model = fitLogistic(data.trainFeatures, data.trainLabels, lambda);
      data.fold.forEach((i, position) => {
        scores[i] = predictLogistic(model, data.heldRows[position]);
      });
    }
    let brier = 0;
    for (let i = 0; i < labels.length; i += 1) {
      brier += (scores[i] - labels[i]) ** 2;
    }
    return { lambda, brierRaw: brier / labels.length };
  });
  const best = [...raw].sort(
    (a, b) => a.brierRaw - b.brierRaw || a.lambda - b.lambda,
  )[0];
  return {
    lambda: best.lambda,
    candidate_brier: raw.map((entry) => ({
      lambda: entry.lambda,
      brier: rounded(entry.brierRaw, 4),
    })),
  };
}

interface PeerValidation {
  oofBySlug: Map<string, number>;
  fullModel: LogisticModel;
  fullSpec: FeatureSpec;
  selectedLambda: number;
  evidence: Record<string, unknown>;
}

function validatePeerModel(
  peerPool: Protocol[],
  floorUsd: number,
): PeerValidation {
  const labels = peerPool.map((protocol) =>
    hasTokenRecord(protocol) ? 1 : 0,
  );
  const oofSum = new Array<number>(peerPool.length).fill(0);
  const pooledLabels: number[] = [];
  const pooledScores: number[] = [];
  const pooledBaseline: number[] = [];
  const bySeed: Record<string, unknown>[] = [];
  for (const seed of OUTER_SEEDS) {
    const folds = foldsOf(peerPool.length, 5, seed);
    const scores = new Array<number>(peerPool.length).fill(0);
    const baseline = new Array<number>(peerPool.length).fill(0);
    const lambdaCounts: Record<string, number> = {};
    for (const fold of folds) {
      const held = new Set(fold);
      const trainIdx = labels.map((_, i) => i).filter((i) => !held.has(i));
      const train = trainIdx.map((i) => peerPool[i]);
      const { lambda } = selectLambda(train, floorUsd, seed + fold[0]);
      lambdaCounts[String(lambda)] = (lambdaCounts[String(lambda)] ?? 0) + 1;
      // Feature indicators come from this outer training fold only.
      const spec = featureSpec(train);
      const model = fitLogistic(
        train.map((protocol) => featureRow(protocol, spec, floorUsd)),
        trainIdx.map((i) => labels[i]),
        lambda,
      );
      const prevalence =
        trainIdx.reduce((sum, i) => sum + labels[i], 0) / trainIdx.length;
      for (const i of fold) {
        scores[i] = predictLogistic(
          model,
          featureRow(peerPool[i], spec, floorUsd),
        );
        baseline[i] = prevalence;
      }
    }
    for (let i = 0; i < peerPool.length; i += 1) {
      oofSum[i] += scores[i];
      pooledLabels.push(labels[i]);
      pooledScores.push(scores[i]);
      pooledBaseline.push(baseline[i]);
    }
    bySeed.push({
      seed,
      outer_folds: 5,
      metrics: binaryMetrics(labels, scores),
      constant_training_prevalence_baseline: binaryMetrics(labels, baseline),
      selected_lambda_counts: lambdaCounts,
    });
  }
  const fullSelection = selectLambda(peerPool, floorUsd, OUTER_SEEDS[0] + 7);
  const fullSpec = featureSpec(peerPool);
  const fullModel = fitLogistic(
    peerPool.map((protocol) => featureRow(protocol, fullSpec, floorUsd)),
    labels,
    fullSelection.lambda,
  );
  const oofBySlug = new Map<string, number>();
  peerPool.forEach((protocol, i) => {
    oofBySlug.set(protocol.slug, oofSum[i] / OUTER_SEEDS.length);
  });
  const positives = labels.filter((v) => v === 1).length;
  return {
    oofBySlug,
    fullModel,
    fullSpec,
    selectedLambda: fullSelection.lambda,
    evidence: {
      label: "Any non-null mcap_usd, gecko_id, or symbol in the snapshot.",
      interpretation:
        "Cross-sectional peer-record propensity only; the snapshot cannot identify a future 12-month launch probability.",
      peer_pool_n: peerPool.length,
      positive_record_rows: positives,
      negative_record_rows: peerPool.length - positives,
      full_pool_feature_names: fullSpec.names,
      full_pool_top_category_indicators: fullSpec.topCategories,
      full_pool_top_chain_indicators: fullSpec.topChains,
      model:
        "L2-regularized logistic regression solved by damped Newton iterations to a gradient tolerance; top-category and top-chain indicators reselected inside every training fold (outer and inner), fold-specific standardization, inner-fold Brier selection across seven fixed penalties (mean log-loss plus lambda/(2n) squared-norm penalty, intercept unpenalized). Tracking age enters as a log term plus fixed one-, two- and three-year threshold indicators and age/size interactions, because the recorded-token rate in the peer pool steps up with years on the tracker rather than rising smoothly in log age; the thresholds are fixed transforms chosen before validation, refit inside every fold, and use no label information.",
      outer_validation: {
        folds_per_seed: 5,
        seeds: OUTER_SEEDS,
        repeated_oof_predictions: OUTER_SEEDS.length,
        metrics: binaryMetrics(pooledLabels, pooledScores),
        // The board scores each row with the mean of its honest OOF
        // predictions, so report that exact quantity on unique rows
        // too. Averaging helps Brier by construction; this is a
        // reporting-definition match, not a separate model improvement.
        unique_row_averaged_oof_metrics: binaryMetrics(
          labels,
          peerPool.map(
            (protocol) => oofBySlug.get(protocol.slug) as number,
          ),
        ),
        constant_training_prevalence_baseline: binaryMetrics(
          pooledLabels,
          pooledBaseline,
        ),
        baseline_note:
          "The constant baseline predicts each outer training fold's prevalence. Its AUC sits below 0.5 by finite-population construction (a high training prevalence implies a low held-out prevalence in the same pool), so only its Brier and log-loss are meaningful comparators.",
        by_seed: bySeed,
      },
      full_pool_model_selection: {
        lambda: fullSelection.lambda,
        candidate_brier: fullSelection.candidate_brier,
      },
    },
  };
}

/* --------------------- conditional cap proxy model ---------------------- */

type ValueKind =
  | "median_ratio"
  | "huber_size_curve"
  | "huber_category_curve"
  | "huber_category_curve_tight"
  | "huber_category_curve_loose"
  | "huber_category_curve_age_growth";
const VALUE_KINDS: ValueKind[] = [
  "median_ratio",
  "huber_size_curve",
  "huber_category_curve",
  "huber_category_curve_tight",
  "huber_category_curve_loose",
  "huber_category_curve_age_growth",
];

/* Huber tuning constant per candidate; tighter delta downweights
 * large log residuals sooner. Selection between deltas happens in the
 * inner folds, never on outer results. */
function huberDelta(kind: ValueKind): number {
  if (kind === "huber_category_curve_tight") return 0.25;
  if (kind === "huber_category_curve_loose") return 1;
  return 0.5;
}

function hasCategoryEffects(kind: ValueKind): boolean {
  return kind.startsWith("huber_category_curve");
}

interface ValueModel {
  kind: ValueKind;
  coefficients: number[];
  categoryEffects: Map<string, number>;
  categoryCounts: Map<string, number>;
  trainingRows: number;
  trainingTvlMin: number;
  trainingTvlMax: number;
}

function logTvlOf(protocol: Protocol): number {
  return Math.log10(Math.max(protocol.tvl_usd, 1));
}

/* Value design row. The age/growth candidate lets tracking age and the
 * seven-day TVL change enter the conditional cap directly, with missing
 * indicators, instead of only through the peer-record propensity; the
 * inner folds decide whether that candidate earns its place. */
function valueDesign(protocol: Protocol, kind: ValueKind): number[] {
  const row = [1, logTvlOf(protocol)];
  if (kind === "huber_category_curve_age_growth") {
    row.push(
      protocol.age_days === null ? 0 : Math.log10(protocol.age_days + 1),
      protocol.age_days === null ? 1 : 0,
      protocol.change_7d === null
        ? 0
        : clamp(protocol.change_7d / 100, -0.9, 2),
      protocol.change_7d === null ? 1 : 0,
    );
  }
  return row;
}

function fitValueModel(rows: Protocol[], kind: ValueKind): ValueModel {
  const usable = rows.filter(
    (protocol) =>
      protocol.mcap_usd !== null && protocol.mcap_usd > 0 && protocol.tvl_usd > 0,
  );
  // Flat row-major design, as in fitLogistic: this fit runs thousands
  // of times (nested selection, the listed_at stress windows and
  // bootstrap refits). Accumulation order and expression shapes are
  // unchanged, so coefficients are bit-identical.
  const width =
    usable.length === 0
      ? 2
      : kind === "huber_category_curve_age_growth"
        ? 6
        : 2;
  const ys = new Float64Array(usable.length);
  const design = new Float64Array(usable.length * width);
  const categoryCounts = new Map<string, number>();
  let trainingTvlMin = 0;
  let trainingTvlMax = 0;
  for (let i = 0; i < usable.length; i += 1) {
    const protocol = usable[i];
    ys[i] = Math.log10(protocol.mcap_usd as number);
    const rowOffset = i * width;
    design[rowOffset] = 1;
    design[rowOffset + 1] = logTvlOf(protocol);
    if (width === 6) {
      design[rowOffset + 2] =
        protocol.age_days === null ? 0 : Math.log10(protocol.age_days + 1);
      design[rowOffset + 3] = protocol.age_days === null ? 1 : 0;
      design[rowOffset + 4] =
        protocol.change_7d === null
          ? 0
          : clamp(protocol.change_7d / 100, -0.9, 2);
      design[rowOffset + 5] = protocol.change_7d === null ? 1 : 0;
    }
    if (protocol.category !== null) {
      categoryCounts.set(
        protocol.category,
        (categoryCounts.get(protocol.category) ?? 0) + 1,
      );
    }
    if (i === 0) {
      trainingTvlMin = protocol.tvl_usd;
      trainingTvlMax = protocol.tvl_usd;
    } else {
      trainingTvlMin = Math.min(trainingTvlMin, protocol.tvl_usd);
      trainingTvlMax = Math.max(trainingTvlMax, protocol.tvl_usd);
    }
  }
  let coefficients: Float64Array;
  if (kind === "median_ratio") {
    const differences = new Array<number>(usable.length);
    for (let i = 0; i < usable.length; i += 1) {
      differences[i] = ys[i] - design[i * width + 1];
    }
    coefficients = Float64Array.from([median(differences), 1]);
  } else {
    // Huber IRLS on the log-cap design; deterministic iterations. The
    // weighted normal equations carry a tiny ridge so a constant or
    // collinear column can never make the solve singular.
    const delta = huberDelta(kind);
    coefficients = new Float64Array(width);
    coefficients[0] = median([...ys]);
    coefficients[1] = 0.5;
    const normal = new Float64Array(width * width);
    const rhs = new Float64Array(width);
    for (let iteration = 0; iteration < 60; iteration += 1) {
      normal.fill(0);
      rhs.fill(0);
      for (let i = 0; i < usable.length; i += 1) {
        const rowOffset = i * width;
        let fitted = 0;
        for (let j = 0; j < width; j += 1) {
          fitted += design[rowOffset + j] * coefficients[j];
        }
        const residual = ys[i] - fitted;
        const weight =
          Math.abs(residual) <= delta ? 1 : delta / Math.abs(residual);
        for (let j = 0; j < width; j += 1) {
          const weightedJ = weight * design[rowOffset + j];
          rhs[j] += weightedJ * ys[i];
          const normalRow = j * width;
          for (let k = 0; k < width; k += 1) {
            normal[normalRow + k] += weightedJ * design[rowOffset + k];
          }
        }
      }
      for (let j = 0; j < width; j += 1) normal[j * width + j] += 1e-8;
      const next = solveLinearInPlace(normal, rhs, width);
      if (next === null) break;
      let shift = 0;
      for (let j = 0; j < width; j += 1) {
        shift = Math.max(shift, Math.abs(next[j] - coefficients[j]));
      }
      coefficients = next;
      if (shift < 1e-10) break;
    }
  }
  const categoryEffects = new Map<string, number>();
  if (hasCategoryEffects(kind)) {
    const residualsByCategory = new Map<string, number[]>();
    usable.forEach((protocol, i) => {
      if (protocol.category === null) return;
      const rowOffset = i * width;
      let fitted = 0;
      for (let j = 0; j < width; j += 1) {
        fitted += design[rowOffset + j] * coefficients[j];
      }
      const residual = ys[i] - fitted;
      const list = residualsByCategory.get(protocol.category) ?? [];
      list.push(residual);
      residualsByCategory.set(protocol.category, list);
    });
    for (const [category, residuals] of residualsByCategory) {
      if (residuals.length < 5) continue;
      // Ridge-style shrinkage toward zero for small categories.
      const shrink = residuals.length / (residuals.length + 8);
      categoryEffects.set(category, median(residuals) * shrink);
    }
  }
  return {
    kind,
    coefficients: [...coefficients],
    categoryEffects,
    categoryCounts,
    trainingRows: usable.length,
    trainingTvlMin,
    trainingTvlMax,
  };
}

function predictCap(model: ValueModel, protocol: Protocol): number {
  const effect =
    protocol.category === null
      ? 0
      : (model.categoryEffects.get(protocol.category) ?? 0);
  const logCap =
    valueDesign(protocol, model.kind).reduce(
      (sum, value, j) => sum + value * model.coefficients[j],
      0,
    ) + effect;
  return clamp(10 ** logCap, 1_000, 5e11);
}

interface ValueMetrics {
  n: number;
  median_absolute_log_error: number;
  median_multiplicative_factor: number;
  within_2x_rate: number;
  median_ratio_bias: number;
}

function valueMetrics(rows: Protocol[], predictions: number[]): ValueMetrics {
  const logErrors: number[] = [];
  const ratios: number[] = [];
  rows.forEach((protocol, i) => {
    const actual = protocol.mcap_usd as number;
    logErrors.push(Math.abs(Math.log10(predictions[i] / actual)));
    ratios.push(predictions[i] / actual);
  });
  const medianLogError = median(logErrors);
  return {
    n: rows.length,
    median_absolute_log_error: rounded(medianLogError, 4),
    median_multiplicative_factor: rounded(10 ** medianLogError, 2),
    within_2x_rate: rounded(
      ratios.filter((ratio) => ratio >= 0.5 && ratio <= 2).length / rows.length,
      4,
    ),
    median_ratio_bias: rounded(median(ratios), 4),
  };
}

function selectValueKind(
  rows: Protocol[],
  seed: number,
): { kind: ValueKind; candidate_error: { kind: ValueKind; median_absolute_log_error: number }[] } {
  const folds = foldsOf(rows.length, 5, seed);
  // Fold training sets are identical for all six candidates and
  // fitValueModel never mutates them, so build them once.
  const foldTrains = folds.map((fold) => {
    const held = new Set(fold);
    return rows.filter((_, i) => !held.has(i));
  });
  // Selection compares the unrounded median log error; rounding is a
  // reporting step and must not create artificial ties.
  const raw = VALUE_KINDS.map((kind) => {
    const predictions = new Array<number>(rows.length).fill(0);
    folds.forEach((fold, foldIndex) => {
      const model = fitValueModel(foldTrains[foldIndex], kind);
      for (const i of fold) predictions[i] = predictCap(model, rows[i]);
    });
    const logErrors = rows.map((protocol, i) =>
      Math.abs(Math.log10(predictions[i] / (protocol.mcap_usd as number))),
    );
    return { kind, errorRaw: median(logErrors) };
  });
  const best = [...raw].sort(
    (a, b) =>
      a.errorRaw - b.errorRaw ||
      VALUE_KINDS.indexOf(a.kind) - VALUE_KINDS.indexOf(b.kind),
  )[0];
  return {
    kind: best.kind,
    candidate_error: raw.map((entry) => ({
      kind: entry.kind,
      median_absolute_log_error: rounded(entry.errorRaw, 4),
    })),
  };
}

interface ValueValidation {
  model: ValueModel;
  kind: ValueKind;
  medianFactor: number;
  evidence: Record<string, unknown>;
}

function validateValueModel(all: Protocol[]): ValueValidation {
  const rows = all.filter(
    (protocol) =>
      protocol.mcap_usd !== null && protocol.mcap_usd > 0 && protocol.tvl_usd > 0,
  );
  const pooledRows: Protocol[] = [];
  const pooledPredictions: number[] = [];
  const bySeed: Record<string, unknown>[] = [];
  const kindCounts: Record<string, number> = {};
  for (const seed of OUTER_SEEDS) {
    const folds = foldsOf(rows.length, 5, seed);
    const predictions = new Array<number>(rows.length).fill(0);
    for (const fold of folds) {
      const held = new Set(fold);
      const train = rows.filter((_, i) => !held.has(i));
      const { kind } = selectValueKind(train, seed + fold[0]);
      kindCounts[kind] = (kindCounts[kind] ?? 0) + 1;
      const model = fitValueModel(train, kind);
      for (const i of fold) predictions[i] = predictCap(model, rows[i]);
    }
    pooledRows.push(...rows);
    pooledPredictions.push(...predictions);
    bySeed.push({
      seed,
      outer_folds: 5,
      metrics: valueMetrics(rows, predictions),
    });
  }
  const fullSelection = selectValueKind(rows, OUTER_SEEDS[0] + 11);
  const model = fitValueModel(rows, fullSelection.kind);
  const pooled = valueMetrics(pooledRows, pooledPredictions);
  // Expanding-window stress test ordered by tracker date. Outcomes are
  // same-snapshot values, so this is a stability check, not a backtest.
  const dated = rows
    .filter((protocol) => protocol.listed_at !== null)
    .sort((a, b) => compareText(a.listed_at as string, b.listed_at as string));
  let stress: Record<string, unknown> = {
    note: "listed_at-ordered expanding window; the model kind is reselected by inner folds inside each window, so no later row chooses the model that predicts it; same-snapshot outcomes, not a historical backtest",
    evaluated: 0,
  };
  if (dated.length >= 40) {
    const stressRows: Protocol[] = [];
    const stressPredictions: number[] = [];
    const stressKindCounts: Record<string, number> = {};
    const start = Math.floor(dated.length * 0.5);
    for (let i = start; i < dated.length; i += 1) {
      const train = dated.slice(0, i);
      const { kind } = selectValueKind(train, OUTER_SEEDS[0] + i);
      stressKindCounts[kind] = (stressKindCounts[kind] ?? 0) + 1;
      const trainModel = fitValueModel(train, kind);
      stressRows.push(dated[i]);
      stressPredictions.push(predictCap(trainModel, dated[i]));
    }
    stress = {
      ...stress,
      evaluated: stressRows.length,
      selected_kind_counts: stressKindCounts,
      metrics: valueMetrics(stressRows, stressPredictions),
    };
  }
  return {
    model,
    kind: fullSelection.kind,
    medianFactor: pooled.median_multiplicative_factor,
    evidence: {
      outcome:
        "Positive mcap_usd records; fitting and validation use snapshot TVL, category, tracking-age and seven-day-change fields.",
      training_rows: rows.length,
      model_candidates: [
        { kind: "median_ratio", description: "Median of log(mcap / TVL), applied as a constant size ratio." },
        { kind: "huber_size_curve", description: "Huber regression of log market cap on log TVL." },
        { kind: "huber_category_curve", description: "Huber log-log size curve (delta 0.5) plus category effects with ridge shrinkage; category effects require at least five training rows." },
        { kind: "huber_category_curve_tight", description: "Same category curve with a tighter Huber delta of 0.25, downweighting large log residuals sooner." },
        { kind: "huber_category_curve_loose", description: "Same category curve with a looser Huber delta of 1.0, closer to least squares." },
        { kind: "huber_category_curve_age_growth", description: "Category curve plus log tracking age and clipped seven-day TVL change, each with a missing indicator, fitted by multivariate Huber IRLS (delta 0.5)." },
      ],
      selection:
        "Nested outer five-fold evaluation repeated with four fixed seeds; inner five-fold selection minimizes the unrounded median absolute log error.",
      outer_validation: {
        folds_per_seed: 5,
        seeds: OUTER_SEEDS,
        repeated_oof_predictions: OUTER_SEEDS.length,
        metrics: pooled,
        by_seed: bySeed,
        selected_kind_counts: kindCounts,
      },
      full_pool_model_selection: {
        kind: fullSelection.kind,
        candidate_error: fullSelection.candidate_error,
      },
      listed_at_stress_test: stress,
    },
  };
}

/* ----------------------- coupled bootstrap ranges ----------------------- */

interface RankRange {
  p10: number;
  median: number;
  p90: number;
  draws: number;
}

function bootstrapRankRanges(
  snapshot: Snapshot,
  boardProtocols: Protocol[],
  lambda: number,
  valueKind: ValueKind,
): { bySlug: Map<string, RankRange>; summary: Record<string, unknown> } {
  const random = mulberry32(BOOTSTRAP_SEED);
  const samples = new Map<string, number[]>(
    boardProtocols.map((protocol) => [protocol.slug, []]),
  );
  const all = snapshot.protocols;
  // Exclusion and token-record status are pure functions of each
  // snapshot row, so resolve them once instead of re-running the
  // name-pattern checks on every resampled copy in every draw.
  const excluded = new Set(
    all.filter((protocol) => exclusionReason(protocol) !== null),
  );
  const tokenRecorded = new Set(all.filter(hasTokenRecord));
  let completedDraws = 0;
  for (let draw = 0; draw < BOOTSTRAP_DRAWS; draw += 1) {
    const resampled: Protocol[] = [];
    for (let i = 0; i < all.length; i += 1) {
      resampled.push(all[Math.floor(random() * all.length)]);
    }
    const peerSample = resampled.filter((protocol) => !excluded.has(protocol));
    // Feature indicators are reselected from this draw's peer sample,
    // matching the fold-internal selection in validation.
    const spec = featureSpec(peerSample);
    const features = peerSample.map((protocol) =>
      featureRow(protocol, spec, snapshot.floor_usd),
    );
    const labels = peerSample.map((protocol) =>
      tokenRecorded.has(protocol) ? 1 : 0,
    );
    if (labels.every((v) => v === labels[0])) continue;
    const valueModel = fitValueModel(resampled, valueKind);
    // A draw with no positive-mcap support would fit NaN coefficients
    // and rank by slug order; skip it instead of recording fake ranks.
    if (valueModel.trainingRows === 0) continue;
    completedDraws += 1;
    const classifier = fitLogistic(features, labels, lambda);
    const scores = boardProtocols
      .map((protocol) => ({
        slug: protocol.slug,
        score:
          predictCap(valueModel, protocol) *
          predictLogistic(
            classifier,
            featureRow(protocol, spec, snapshot.floor_usd),
          ),
      }))
      .sort((a, b) => b.score - a.score || compareText(a.slug, b.slug));
    scores.forEach((entry, position) => {
      samples.get(entry.slug)?.push(position + 1);
    });
  }
  const bySlug = new Map<string, RankRange>();
  for (const [slug, ranks] of samples) {
    bySlug.set(slug, {
      p10: Math.max(1, Math.round(quantile(ranks, 0.1))),
      median: Math.max(1, Math.round(quantile(ranks, 0.5))),
      p90: Math.max(1, Math.round(quantile(ranks, 0.9))),
      draws: ranks.length,
    });
  }
  return {
    bySlug,
    summary: {
      draws: completedDraws,
      requested_draws: BOOTSTRAP_DRAWS,
      seed: BOOTSTRAP_SEED,
      resampling_unit: "full snapshot protocol rows, with replacement",
      coupling: `The same resampled ${all.length}-row draw supplies the peer-record and market-cap training samples.`,
      refit_scope:
        "Each draw reselects the top-category and top-chain indicators and refits scaling, logistic coefficients, and the selected value-model coefficients. Model families and the selected full-data lambda are held fixed.",
      interpretation:
        "Conditional refit rank ranges under fixed model families and the selected full-data lambda, scored with full-fit refits; they measure resampling stability of the scoring procedure, not future-rank confidence intervals. A resampled fit may contain a ranked pre-token row with its snapshot label.",
      rank_interval: "10th to 90th percentile, with median",
    },
  };
}

/* --------------------------- farm scenarios ----------------------------- */

function categoryAction(category: string | null): string {
  const value = (category ?? "").toLowerCase();
  if (/lend|borrow|credit/.test(value)) {
    return "If the product offers a genuine lending path, test only a small, understood deposit; check liquidation and withdrawal terms first.";
  }
  if (/dex|exchange|trading|derivative|perpetual/.test(value)) {
    return "If a real product route exists, make one small swap or liquidity test after checking slippage, fees, and impermanent-loss risk.";
  }
  if (/yield|vault|asset management/.test(value)) {
    return "If a real product route exists, inspect the strategy and withdrawal terms, then consider only a small, reversible deposit.";
  }
  if (/bridge/.test(value)) {
    return "Use a route only when needed for a real product test; verify the destination, fees, and bridge risk before any transfer.";
  }
  if (/gaming|nft|social/.test(value)) {
    return "Use one ordinary product feature if available, and record whether it creates genuine usage rather than repeated low-value actions.";
  }
  return "Test one ordinary, low-risk product workflow only if it is available and useful; do not treat interaction as evidence of a reward program.";
}

function buildFarmPlan(protocol: Protocol): {
  steps: string[];
  economics: Record<string, unknown>;
} {
  const chainCount = Math.max(1, protocol.chains.length);
  const category = (protocol.category ?? "").toLowerCase();
  const txPerWorkflow = /dex|exchange|trading|derivative|perpetual/.test(category)
    ? 3
    : /lend|borrow|credit|yield|vault/.test(category)
      ? 2
      : 1;
  // Per-row scenario inputs tiered by the protocol's own snapshot fields,
  // so verdicts differentiate instead of repeating one template. These
  // remain explicit scenario assumptions, not measured farm results.
  const assumptions = {
    ...FARM_BASE,
    capital_usd:
      protocol.tvl_usd >= 1_000_000_000
        ? 2_000
        : protocol.tvl_usd >= 100_000_000
          ? 1_000
          : protocol.tvl_usd >= 50_000_000
            ? 500
            : 250,
    holding_days:
      protocol.age_days === null
        ? 30
        : protocol.age_days < 180
          ? 14
          : protocol.age_days < 730
            ? 30
            : 45,
    gas_usd_per_transaction:
      FARM_BASE.gas_usd_per_transaction *
      (protocol.chains.includes("Ethereum") ? 1 : 0.3),
    assumed_eligible_wallets:
      protocol.tvl_usd >= 1_000_000_000
        ? 100_000
        : protocol.tvl_usd >= 100_000_000
          ? 50_000
          : protocol.tvl_usd >= 50_000_000
            ? 20_000
            : 10_000,
    row_inputs: {
      capital_tier_basis: "snapshot TVL",
      holding_basis: "snapshot tracking age",
      chain_count: chainCount,
      category_transactions_per_workflow: txPerWorkflow,
    },
  };
  const definitions = [
    { label: "Verify", action: "Read the official documentation and verify the domain, chain, and withdrawal route before connecting a wallet.", hours: 0.75, transactions: 0 },
    { label: "Set limits", action: "Use a separate wallet and a capped test budget; do not borrow or bridge funds solely to pursue a possible incentive.", hours: 0.5, transactions: 0 },
    { label: "Test one real workflow", action: categoryAction(protocol.category), hours: 1.5, transactions: txPerWorkflow },
    { label: "Repeat selectively", action: "Repeat only a useful, low-risk workflow after checking fees and prior results; stop if activity becomes uneconomic.", hours: 1.5, transactions: txPerWorkflow },
    { label: "Check public participation", action: "Check public governance, testnet, or feedback paths only if available; do not infer that an incentive program exists.", hours: 0.75, transactions: 0 },
    { label: "Record and reassess", action: "Record dates, transaction counts, fees, and exit conditions, then reassess after the stated scenario window.", hours: 0.5, transactions: 0 },
  ];
  let directCost = 0;
  let hours = 0;
  let transactions = 0;
  const steps = definitions.map((step) => {
    const stepHours =
      Math.round((step.hours + Math.min(chainCount - 1, 3) * 0.05) * 100) / 100;
    const stepCost =
      step.transactions *
      (assumptions.gas_usd_per_transaction +
        assumptions.protocol_fee_usd_per_transaction);
    directCost += stepCost;
    hours += stepHours;
    transactions += step.transactions;
    return `${step.label}: ${step.action} Estimated time ${stepHours.toFixed(2)} h; direct cost $${stepCost.toFixed(2)} (${step.transactions} assumed transactions).`;
  });
  const laborCost = hours * assumptions.labor_value_usd_per_hour;
  const capitalOpportunityCost =
    (assumptions.capital_usd *
      assumptions.annual_capital_hurdle_rate *
      assumptions.holding_days) /
    365;
  const riskReserve =
    assumptions.capital_usd * assumptions.capital_risk_reserve_fraction;
  const totalEconomicCost =
    directCost + laborCost + capitalOpportunityCost + riskReserve;
  const expectedRewardIfLaunch =
    (assumptions.assumed_reward_pool_usd *
      assumptions.assumed_unlock_fraction *
      assumptions.assumed_eligibility_probability) /
    assumptions.assumed_eligible_wallets;
  const expectedReward =
    expectedRewardIfLaunch *
    assumptions.assumed_launch_probability_for_scenario;
  const expectedNet = expectedReward - totalEconomicCost;
  const netPerHour = hours > 0 ? expectedNet / hours : null;
  const breakeven =
    expectedRewardIfLaunch > 0
      ? totalEconomicCost / expectedRewardIfLaunch
      : null;
  const requiredRewardPool =
    (totalEconomicCost * assumptions.assumed_eligible_wallets) /
    (assumptions.assumed_unlock_fraction *
      assumptions.assumed_eligibility_probability);
  // Graded by how far the stated scenario is from clearing its own costs.
  const verdict =
    breakeven !== null && breakeven <= 1
      ? "CLEARS STATED SCENARIO; NOT A REWARD FORECAST"
      : breakeven !== null && breakeven <= 5
        ? "WATCH"
        : "NO EDGE";
  return {
    steps,
    economics: {
      verdict,
      scenario_only: true,
      scenario_launch_probability:
        assumptions.assumed_launch_probability_for_scenario,
      expected_reward_if_scenario_occurs_usd: rounded(expectedRewardIfLaunch, 2),
      expected_reward_usd: rounded(expectedReward, 2),
      direct_transaction_cost_usd: rounded(directCost, 2),
      labor_opportunity_cost_usd: rounded(laborCost, 2),
      capital_opportunity_cost_usd: rounded(capitalOpportunityCost, 2),
      capital_risk_reserve_usd: rounded(riskReserve, 2),
      total_economic_cost_usd: rounded(totalEconomicCost, 2),
      estimated_hours: rounded(hours, 2),
      assumed_transactions: transactions,
      expected_net_usd: rounded(expectedNet, 2),
      expected_net_per_hour_usd: rounded(netPerHour ?? Number.NaN, 2),
      net_per_hour_hurdle_usd: assumptions.net_per_hour_hurdle_usd,
      breakeven_launch_probability: finiteOrNull(breakeven ?? Number.NaN),
      required_reward_pool_usd: finiteOrNull(requiredRewardPool),
      required_reward_pool_conditioning:
        "Pool at which the expected reward conditional on the launch scenario occurring equals total scenario cost; it does not include the scenario launch probability, so it is not an unconditional break-even pool.",
      hypothetical_launch_fdv_usd: assumptions.hypothetical_launch_fdv_usd,
      required_pool_share_of_hypothetical_fdv: finiteOrNull(
        requiredRewardPool / assumptions.hypothetical_launch_fdv_usd,
      ),
      reward_pool_and_eligibility_are_scenario_inputs: true,
      assumptions,
    },
  };
}

/* ------------------------------ board build ----------------------------- */

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: "pre-token";
  age_days: number | null;
  implied_value_usd: number;
  board_source: string;
  model: Record<string, unknown>;
  farm_steps: string[];
}

export function buildRadar(snapshot: Snapshot): {
  board: BoardRow[];
  radar: Record<string, unknown>;
} {
  const watchlist = new Set(snapshot.watchlist);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const peerPool = snapshot.protocols.filter(
    (protocol) => exclusionReason(protocol) === null,
  );
  const boardProtocols = snapshot.protocols.filter((protocol) => {
    if (watchlist.has(protocol.slug)) return true;
    return !hasTokenRecord(protocol) && exclusionReason(protocol) === null;
  });
  const peer = validatePeerModel(peerPool, snapshot.floor_usd);
  const spec = peer.fullSpec;
  const value = validateValueModel(snapshot.protocols);
  const bootstrap = bootstrapRankRanges(
    snapshot,
    boardProtocols,
    peer.selectedLambda,
    value.kind,
  );

  const drafts = boardProtocols.map((protocol) => {
    const propensity =
      peer.oofBySlug.get(protocol.slug) ??
      predictLogistic(
        peer.fullModel,
        featureRow(protocol, spec, snapshot.floor_usd),
      );
    const fullFit = predictLogistic(
      peer.fullModel,
      featureRow(protocol, spec, snapshot.floor_usd),
    );
    const cap = predictCap(value.model, protocol);
    // What moves this row's propensity, from the full-pool fit: each
    // feature's weight times its standardized value, largest first.
    // The board propensity itself stays the cross-fitted estimate.
    const row = featureRow(protocol, spec, snapshot.floor_usd);
    const drivers = row
      .map((featureValue, j) => ({
        feature: spec.names[j],
        contribution:
          (peer.fullModel.weights[j + 1] *
            (featureValue - peer.fullModel.means[j])) /
          peer.fullModel.scales[j],
      }))
      .sort(
        (a, b) =>
          Math.abs(b.contribution) - Math.abs(a.contribution) ||
          compareText(a.feature, b.feature),
      )
      .slice(0, 4)
      .map((entry) => ({
        feature: entry.feature,
        log_odds_contribution: rounded(entry.contribution, 4),
      }));
    return { protocol, propensity, fullFit, cap, raw: cap * propensity, drivers };
  });
  const valueRank = new Map<string, number>();
  [...drafts]
    .sort((a, b) => b.cap - a.cap || compareText(a.protocol.slug, b.protocol.slug))
    .forEach((draft, position) => valueRank.set(draft.protocol.slug, position + 1));
  drafts.sort(
    (a, b) => b.raw - a.raw || compareText(a.protocol.slug, b.protocol.slug),
  );

  // Strictly descending positive integers, enforced from the bottom up:
  // a rounded collision raises the earlier row by the smallest amount
  // that restores order, so the tail can never be pushed to zero or
  // below the way a top-down decrement chain could.
  const impliedValues = drafts.map((draft) =>
    Math.max(1, Math.round(draft.raw)),
  );
  for (let i = impliedValues.length - 2; i >= 0; i -= 1) {
    if (impliedValues[i] <= impliedValues[i + 1]) {
      impliedValues[i] = impliedValues[i + 1] + 1;
    }
  }
  const board: BoardRow[] = drafts.map((draft, position) => {
    const protocol = draft.protocol;
    const implied = impliedValues[position];
    const adjustment = implied - Math.max(1, Math.round(draft.raw));
    const farm = buildFarmPlan(protocol);
    const categoryRows =
      protocol.category === null
        ? 0
        : (value.model.categoryCounts.get(protocol.category) ?? 0);
    return {
      rank: position + 1,
      slug: protocol.slug,
      name: protocol.name,
      category: protocol.category,
      chains: protocol.chains,
      tvl_usd: protocol.tvl_usd,
      change_7d: protocol.change_7d,
      mcap_usd: protocol.mcap_usd,
      listed_at: protocol.listed_at,
      gecko_id: protocol.gecko_id,
      symbol: protocol.symbol,
      token_status: "pre-token" as const,
      age_days: protocol.age_days,
      implied_value_usd: implied,
      board_source: watchlist.has(protocol.slug)
        ? "watchlist"
        : "eligible_pre_token",
      model: {
        score_definition:
          "conditional_cap_proxy_usd × cross_fitted_peer_record_propensity",
        peer_record_propensity: rounded(draft.propensity, 6),
        full_fit_peer_record_propensity: rounded(draft.fullFit, 6),
        propensity_label:
          "Snapshot peer-record propensity; not a future launch probability.",
        conditional_cap_proxy_usd: rounded(draft.cap, 2),
        conditional_cap_model: value.kind,
        value_rank: valueRank.get(protocol.slug),
        implied_value_raw_usd: rounded(draft.raw, 4),
        integer_order_adjustment_usd: adjustment,
        top_propensity_drivers: draft.drivers,
        top_propensity_drivers_note:
          "Largest full-pool-fit log-odds contributions for this row; the board propensity is the cross-fitted estimate, so drivers explain direction, not the exact board score.",
        bootstrap_rank_range: bootstrap.bySlug.get(protocol.slug),
        value_support: {
          positive_mcap_training_rows: value.model.trainingRows,
          category_training_rows: categoryRows,
          category_effect_used:
            protocol.category !== null &&
            value.model.categoryEffects.has(protocol.category),
          tvl_outside_training_range:
            protocol.tvl_usd < value.model.trainingTvlMin ||
            protocol.tvl_usd > value.model.trainingTvlMax,
          training_tvl_min_usd: value.model.trainingTvlMin,
          training_tvl_max_usd: value.model.trainingTvlMax,
        },
        farm_economics: farm.economics,
        interpretation:
          "Implied value is a ranking key formed from a conditional market-cap proxy and a cross-fitted peer-record propensity. It is not a price, a launch forecast, or an expected future market cap.",
      },
      farm_steps: farm.steps,
    };
  });

  const rankBySlug = new Map(board.map((row) => [row.slug, row.rank]));
  const exclusionCounts: Record<ExclusionReason, number> = {
    excluded_category: 0,
    version_suffix: 0,
    wrapped_or_staked_name: 0,
    exchange_name_prefix: 0,
  };
  let tokenRecorded = 0;
  let mcapRecorded = 0;
  let noTokenFields = 0;
  const auditRows = snapshot.protocols.map((protocol) => {
    const recorded = hasTokenRecord(protocol);
    const reason = recorded ? null : exclusionReason(protocol);
    if (recorded) {
      tokenRecorded += 1;
      if (protocol.mcap_usd !== null) mcapRecorded += 1;
    } else {
      noTokenFields += 1;
      if (reason !== null) exclusionCounts[reason] += 1;
    }
    const boardRank = rankBySlug.get(protocol.slug) ?? null;
    return {
      slug: protocol.slug,
      name: protocol.name,
      category: protocol.category,
      chains: protocol.chains,
      tvl_usd: protocol.tvl_usd,
      change_7d: protocol.change_7d,
      mcap_usd: protocol.mcap_usd,
      listed_at: protocol.listed_at,
      gecko_id: protocol.gecko_id,
      symbol: protocol.symbol,
      recorded_any_token_field: recorded,
      token_record_class: recorded
        ? "token_fields_recorded"
        : "records_no_token_fields",
      primary_exclusion_reason: reason,
      audit_status: recorded
        ? "token_fields_recorded"
        : boardRank !== null
          ? "ranked_pre_token"
          : "excluded_pre_token",
      board_rank: boardRank,
      board_source: watchlist.has(protocol.slug)
        ? "watchlist"
        : boardRank !== null
          ? "eligible_pre_token"
          : null,
    };
  });
  const excludedTotal = Object.values(exclusionCounts).reduce(
    (sum, v) => sum + v,
    0,
  );
  const watchlistRanked = board.filter(
    (row) => row.board_source === "watchlist",
  ).length;
  const atOrAboveFloor = board.filter(
    (row) => row.tvl_usd >= snapshot.floor_usd,
  ).length;
  // A watchlist row is ranked even if it records token fields or hits a
  // structural exclusion, so those overlaps are counted once, not twice.
  const boardOverlap = boardProtocols.filter(
    (protocol) =>
      hasTokenRecord(protocol) ||
      (!hasTokenRecord(protocol) && exclusionReason(protocol) !== null),
  ).length;
  const accounting = {
    accounted_protocols: snapshot.protocols.length,
    snapshot_protocols: snapshot.protocols.length,
    complete:
      tokenRecorded + excludedTotal + board.length - boardOverlap ===
      snapshot.protocols.length,
    ranked_rows_also_in_token_or_excluded_counts: boardOverlap,
    token_records: {
      any_token_field_recorded: tokenRecorded,
      mcap_field_recorded: mcapRecorded,
      other_token_fields_without_mcap: tokenRecorded - mcapRecorded,
    },
    records_no_token_fields: noTokenFields,
    pre_token_primary_exclusion_counts: exclusionCounts,
    pre_token_primary_excluded_total: excludedTotal,
    ranked: {
      total: board.length,
      watchlist: watchlistRanked,
      other_structurally_eligible_pre_token: board.length - watchlistRanked,
      at_or_above_floor: atOrAboveFloor,
      below_floor: board.length - atOrAboveFloor,
      floor_applies_to: "supplied watchlist membership only",
    },
    peer_pool: {
      total: peerPool.length,
      token_fields_recorded: peerPool.filter(hasTokenRecord).length,
      records_no_token_fields: peerPool.filter((p) => !hasTokenRecord(p)).length,
      structural_exclusions_applied_to_both_labels: true,
    },
    accounting_note:
      "Each protocol is counted once: token fields recorded; otherwise the first structural exclusion; otherwise ranked. A watchlist row forced onto the board from the first two groups is reported in ranked_rows_also_in_token_or_excluded_counts and subtracted from the sum. 'Records no token fields' describes this snapshot only.",
  };
  // Title metrics are the unique-row averaged-OOF figures: the exact
  // propensity quantity the board ranks by, not the pooled repeats.
  const peerMetrics = (
    peer.evidence.outer_validation as Record<string, unknown>
  ).unique_row_averaged_oof_metrics as BinaryMetrics;
  const verdictCounts: Record<string, number> = {};
  for (const row of board) {
    const verdict = String(
      (row.model.farm_economics as Record<string, unknown>).verdict,
    );
    verdictCounts[verdict] = (verdictCounts[verdict] ?? 0) + 1;
  }
  const clearsCount = Object.entries(verdictCounts)
    .filter(([verdict]) => verdict.startsWith("CLEARS"))
    .reduce((sum, [, count]) => sum + count, 0);
  const radar: Record<string, unknown> = {
    schema_version: "token-radar-v6",
    title:
      `Token Radar v6 | ${snapshot.protocols.length} accounted, ${board.length} ranked | ` +
      `nested peer-record AUC ${peerMetrics.auc.toFixed(3)} / Brier ${peerMetrics.brier.toFixed(3)} | ` +
      `value median factor x${value.medianFactor.toFixed(2)}`,
    subtitle:
      "A reproducible offline ranking of protocols whose snapshot records no token fields. Implied value is a research-priority proxy, not a price or a launch prediction.",
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    evidence: {
      snapshot_integrity: {
        source: snapshot.source,
        as_of: snapshot.as_of,
        snapshot_protocols: snapshot.protocols.length,
        watchlist_slugs: snapshot.watchlist.length,
        board_rows: board.length,
        accounting_complete: accounting.complete,
        audit_rows: auditRows.length,
      },
      peer_record_validation: peer.evidence,
      conditional_cap_validation: value.evidence,
      rank_uncertainty: bootstrap.summary,
      farm_scenario: {
        verdict_counts: verdictCounts,
        verdict_meaning:
          "Breakeven is total scenario cost divided by the expected reward if the stated launch scenario occurs, so it reads as the launch probability the scenario would need. At or below 1 the scenario could cover its costs; WATCH (above 1, at most 5) means the conditional reward would need to improve up to fivefold before even a certain launch covered costs; NO EDGE is beyond that. No verdict is a positive-expectation claim.",
        note:
          clearsCount === 0
            ? "Farm verdicts grade explicit scenario assumptions; the snapshot does not establish that a reward or launch will occur. Under the stated base scenario no ranked row covers its costs even conditional on launch, which is reported as-is rather than tuned away."
            : `Farm verdicts grade explicit scenario assumptions; the snapshot does not establish that a reward or launch will occur. Under the stated base scenario ${clearsCount} ranked row(s) cover their costs conditional on the scenario occurring, which is still not a positive-expectation claim.`,
      },
      validation_reproducibility: {
        outer_seeds: OUTER_SEEDS,
        bootstrap_seed: BOOTSTRAP_SEED,
        deterministic: true,
        note: "Fixed seeds throughout; rerunning on the same snapshot produces byte-identical board and data files.",
      },
    },
    accounting,
    farm_assumptions: {
      ...FARM_BASE,
      note: "Base scenario inputs; per-row capital, holding window, gas, and eligible-wallet tiers are derived from snapshot TVL, tracking age, and chains, and recorded on each row.",
      calculation:
        "expected reward = pool × unlock × eligibility probability / eligible wallets × scenario launch probability; costs = direct transactions + labor + capital opportunity + risk reserve; breakeven = total cost / expected reward if the scenario occurs.",
    },
    methodology: [
      "The board universe is every pre-token protocol that passes the stated structural exclusions, plus the supplied 40-row watchlist; the floor is not applied to non-watchlist eligible rows.",
      "A protocol is treated as having token fields recorded if any of mcap_usd, gecko_id, or symbol is non-null. That is a snapshot-record label, not proof of token issuance or future issuance.",
      "The peer pool applies the structural exclusions to all protocols, whether token fields are recorded or not. The fitted propensity is evaluated with nested, repeated out-of-fold predictions, with top-category and top-chain indicators reselected inside every training fold.",
      "The conditional cap proxy is fitted only to positive recorded mcap_usd rows; one inner-selected candidate also uses tracking age and seven-day TVL change. Nested outer validation reports median multiplicative error, two-times coverage, and ratio bias.",
      "The board score is the conditional cap proxy multiplied by the cross-fitted peer-record propensity; a watchlist row outside the peer pool, if any, is scored with the full-pool fit instead. Integer adjustments only preserve strict descending board order where rounded scores collide.",
      "Bootstrap rank ranges come from 256 deterministic coupled full-snapshot resamples with feature indicators reselected per draw, and are conditional refit stability ranges under fixed model families, not forecasts or confidence intervals for future ranks.",
      "Farm costs, eligibility, launch chance, unlock, reward-pool size, and participant count are explicit scenario assumptions. The snapshot does not establish that a reward or launch will occur.",
      "The listed_at stress test orders tracker dates but uses same-snapshot outcomes; it must not be read as a historical backtest.",
      "Rows and audit entries preserve snapshot values. Missing token fields mean only that this snapshot records no token fields.",
    ],
    rows: board,
    audit_rows: auditRows,
  };
  void bySlug;
  return { board, radar };
}

/* --------------------------- board validation --------------------------- */

export function boardIssue(board: unknown, snapshot: Snapshot): string | null {
  if (!Array.isArray(board)) return "board must be an array";
  if (snapshot.protocols.length !== 758) {
    return `expected 758 snapshot protocols, found ${snapshot.protocols.length}`;
  }
  if (snapshot.watchlist.length !== 40) {
    return `expected 40 watchlist slugs, found ${snapshot.watchlist.length}`;
  }
  if (board.length < 100) {
    return `board must contain at least 100 rows, found ${board.length}`;
  }
  const watchlist = new Set(snapshot.watchlist);
  const seen = new Set<string>();
  let previousValue = Number.POSITIVE_INFINITY;
  for (let index = 0; index < board.length; index += 1) {
    const row = board[index] as Partial<BoardRow> | null;
    if (!row || typeof row !== "object") {
      return `board row ${index + 1} is not an object`;
    }
    if (row.rank !== index + 1) {
      return `board rank at position ${index + 1} must be ${index + 1}`;
    }
    if (typeof row.slug !== "string" || row.slug.length === 0) {
      return `board row ${index + 1} has no slug`;
    }
    if (seen.has(row.slug)) return `duplicate board slug "${row.slug}"`;
    seen.add(row.slug);
    if (row.token_status !== "pre-token") {
      return `board row ${row.slug} token_status must be "pre-token"`;
    }
    const implied = row.implied_value_usd;
    if (
      typeof implied !== "number" ||
      !Number.isSafeInteger(implied) ||
      implied <= 0
    ) {
      return `board row ${row.slug} implied_value_usd must be a positive safe integer`;
    }
    if (implied >= previousValue) {
      return "board must be sorted by implied_value_usd descending";
    }
    previousValue = implied;
    if (
      !Array.isArray(row.farm_steps) ||
      row.farm_steps.length < 3 ||
      row.farm_steps.length > 12
    ) {
      return `board row ${row.slug} must carry 3-12 farm steps`;
    }
    for (const step of row.farm_steps) {
      if (typeof step !== "string" || step.length < 20 || step.length > 600) {
        return `board row ${row.slug} farm steps must be 20-600 characters`;
      }
    }
  }
  for (const slug of watchlist) {
    if (!seen.has(slug)) return `watchlist slug "${slug}" is missing from the board`;
  }
  return null;
}

export function dataScript(radar: Record<string, unknown>): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
