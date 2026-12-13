/*
 * Token Radar v3 model.
 *
 * All measurements are derived from the supplied, offline snapshot. In
 * particular, a peer-record propensity is a cross-sectional estimate of
 * whether similar peers have token fields recorded in this snapshot; it is
 * not a forecast of a token launch. Likewise, the conditional cap proxy is a
 * fitted comparison against protocols with a recorded market cap, not a
 * price or a future-market-cap prediction.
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
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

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
  board_source: "watchlist" | "eligible_pre_token";
  model: Record<string, unknown>;
  farm_steps: string[];
}

export interface RadarPayload {
  schema_version: string;
  title: string;
  subtitle: string;
  as_of: string;
  source: string;
  floor_usd: number;
  evidence: Record<string, unknown>;
  accounting: Record<string, unknown>;
  farm_assumptions: Record<string, unknown>;
  methodology: string[];
  rows: BoardRow[];
  audit_rows: Record<string, unknown>[];
}

type UnknownRecord = Record<string, unknown>;
type ModelKind = "median_ratio" | "huber_size_curve" | "huber_category_curve";
type MetricPair = { actual: number; predicted: number };
type PredictionPair = { index: number; actual: boolean; predicted: number };

const TOKEN_FIELDS = [
  "mcap_usd",
  "gecko_id",
  "symbol",
] as const;

const PROTOCOL_FIELDS = [
  "slug",
  "name",
  "category",
  "chains",
  "tvl_usd",
  "change_7d",
  "mcap_usd",
  "listed_at",
  "gecko_id",
  "symbol",
] as const;

const SNAPSHOT_FIELDS = [
  "as_of",
  "source",
  "floor_usd",
  "protocols",
  "watchlist",
] as const;

const EXCLUDED_CATEGORIES = new Set([
  "bridge",
  "canonical bridge",
  "liquid staking",
  "liquid restaking",
  "restaked btc",
  "cex",
]);

const EXCHANGE_PREFIX =
  /^(?:Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/i;
const VERSION_SUFFIX =
  /\s(?:V\d+(?:\.\d+)?|v\d+(?:\.\d+)?|\d+\.\d+)$/;
const WRAPPED_OR_STAKED =
  /\b(?:wrapped|staked|staking)\b/i;

const CLASSIFIER_LAMBDAS = [0.1, 1, 10] as const;
const CLASSIFIER_SEEDS = [20261213, 8675309] as const;
const VALUE_SEEDS = [20261213, 8675309] as const;
const BOOTSTRAP_DRAWS = 128;
const BOOTSTRAP_SEED = 7312026;

const FARM_BASE_ASSUMPTIONS = {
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
} as const;

/* ------------------------------- Parsing -------------------------------- */

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: UnknownRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function assertExactFields(
  record: UnknownRecord,
  fields: readonly string[],
  label: string,
): void {
  for (const field of fields) {
    if (!hasOwn(record, field)) {
      throw new Error(`${label} is missing required field "${field}"`);
    }
  }

  const keys = Object.keys(record);
  if (keys.length !== fields.length) {
    const unexpected = keys.filter((key) => !fields.includes(key));
    const missing = fields.filter((key) => !hasOwn(record, key));
    throw new Error(
      `${label} must contain exactly ${fields.length} fields` +
        (missing.length ? `; missing: ${missing.join(", ")}` : "") +
        (unexpected.length ? `; unexpected: ${unexpected.join(", ")}` : ""),
    );
  }
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireNullableString(value: unknown, label: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string or null`);
  }
  return value;
}

function requireFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function requireNullableFiniteNumber(
  value: unknown,
  label: string,
): number | null {
  if (value === null) return null;
  return requireFiniteNumber(value, label);
}

/**
 * Parse and validate the real snapshot schema:
 * { as_of, source, floor_usd, protocols, watchlist }.
 */
export function parseSnapshot(text: string): Snapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`snapshot.json is not valid JSON: ${detail}`);
  }

  if (!isRecord(parsed)) {
    throw new Error("snapshot.json must contain a JSON object");
  }
  assertExactFields(parsed, SNAPSHOT_FIELDS, "snapshot");

  const asOf = requireNonEmptyString(parsed.as_of, "snapshot.as_of");
  const source = requireNonEmptyString(parsed.source, "snapshot.source");
  const floor = requireFiniteNumber(parsed.floor_usd, "snapshot.floor_usd");
  if (floor <= 0) {
    throw new Error("snapshot.floor_usd must be greater than zero");
  }

  if (!Array.isArray(parsed.protocols)) {
    throw new Error("snapshot.protocols must be an array");
  }

  const protocols: Protocol[] = [];
  const slugs = new Set<string>();

  for (let i = 0; i < parsed.protocols.length; i += 1) {
    const raw = parsed.protocols[i];
    const label = `snapshot.protocols[${i}]`;
    if (!isRecord(raw)) {
      throw new Error(`${label} must be an object`);
    }
    assertExactFields(raw, PROTOCOL_FIELDS, label);

    const slug = requireNonEmptyString(raw.slug, `${label}.slug`);
    const name = requireNonEmptyString(raw.name, `${label}.name`);
    if (slugs.has(slug)) {
      throw new Error(`duplicate protocol slug "${slug}"`);
    }
    slugs.add(slug);

    let category: string | null;
    if (raw.category === null) {
      category = null;
    } else {
      category = requireNonEmptyString(raw.category, `${label}.category`);
    }

    if (!Array.isArray(raw.chains) ||
        raw.chains.some((chain) => typeof chain !== "string")) {
      throw new Error(`${label}.chains must be an array of strings`);
    }

    const tvl = requireFiniteNumber(raw.tvl_usd, `${label}.tvl_usd`);
    if (tvl < 0) {
      throw new Error(`${label}.tvl_usd cannot be negative`);
    }

    const change = requireNullableFiniteNumber(
      raw.change_7d,
      `${label}.change_7d`,
    );
    const rawMcap = requireNullableFiniteNumber(raw.mcap_usd, `${label}.mcap_usd`);
    // The sealed snapshot uses -1 as a sentinel for a token whose market cap
    // DefiLlama does not carry; keep the token record, drop the sentinel.
    const mcap = rawMcap !== null && rawMcap < 0 ? null : rawMcap;

    const listedAt = requireNullableString(
      raw.listed_at,
      `${label}.listed_at`,
    );
    const geckoId = requireNullableString(raw.gecko_id, `${label}.gecko_id`);
    const symbol = requireNullableString(raw.symbol, `${label}.symbol`);

    protocols.push({
      slug,
      name,
      category,
      chains: [...raw.chains] as string[],
      tvl_usd: tvl,
      change_7d: change,
      mcap_usd: mcap,
      listed_at: listedAt,
      gecko_id: geckoId,
      symbol,
    });
  }

  if (!Array.isArray(parsed.watchlist) ||
      parsed.watchlist.some((slug) => typeof slug !== "string" ||
        slug.trim().length === 0)) {
    throw new Error("snapshot.watchlist must be an array of non-empty strings");
  }

  const watchlist = [...parsed.watchlist] as string[];
  if (new Set(watchlist).size !== watchlist.length) {
    throw new Error("snapshot.watchlist contains duplicate slugs");
  }
  for (const slug of watchlist) {
    if (!slugs.has(slug)) {
      throw new Error(`watchlist slug "${slug}" is absent from protocols`);
    }
  }

  return {
    as_of: asOf,
    source,
    floor_usd: floor,
    protocols,
    watchlist,
  };
}

/* ---------------------------- Universe rules ---------------------------- */

function hasRecordedTokenFields(protocol: Protocol): boolean {
  return TOKEN_FIELDS.some((field) => protocol[field] !== null);
}

function isWatchlistExcluded(protocol: Protocol): string | null {
  const category = protocol.category?.trim().toLowerCase() ?? "";
  if (EXCLUDED_CATEGORIES.has(category)) {
    return "excluded_category";
  }
  if (VERSION_SUFFIX.test(protocol.name.trim())) {
    return "version_suffix";
  }
  if (WRAPPED_OR_STAKED.test(protocol.name)) {
    return "wrapped_or_staked_name";
  }
  if (EXCHANGE_PREFIX.test(protocol.name.trim())) {
    return "exchange_name_prefix";
  }
  return null;
}

function expectedBoardProtocols(snapshot: Snapshot): Protocol[] {
  const watchlist = new Set(snapshot.watchlist);
  return snapshot.protocols.filter((protocol) => {
    if (hasRecordedTokenFields(protocol)) return false;
    if (isWatchlistExcluded(protocol) !== null) return false;
    return watchlist.has(protocol.slug) || true;
  });
}

function dateTimestamp(value: string | null): number | null {
  if (value === null) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function ageDays(protocol: Protocol, asOf: string): number | null {
  const start = dateTimestamp(protocol.listed_at);
  const end = dateTimestamp(asOf);
  if (start === null || end === null) return null;
  return Math.max(0, Math.floor((end - start) / 86_400_000));
}

function tokenRecordClass(protocol: Protocol): string {
  if (!hasRecordedTokenFields(protocol)) return "records_no_token_fields";
  return protocol.mcap_usd === null
    ? "other_token_fields_without_mcap"
    : "mcap_field_recorded";
}

/* --------------------------- Numeric utilities -------------------------- */

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function quantile(values: number[], probability: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = clamp(probability, 0, 1) * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const weight = position - lower;
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

function safeExp(value: number): number {
  return Math.exp(clamp(value, -30, 40));
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function rounded(value: number, digits = 4): number | null {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function displayNumber(value: number | null, digits = 3): string {
  return value === null || !Number.isFinite(value)
    ? "n/a"
    : value.toFixed(digits);
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function shuffled<T>(values: T[], seed: number): T[] {
  const result = [...values];
  const random = seededRandom(seed);
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/* ----------------------- Feature construction -------------------------- */

interface FeatureSet {
  rows: number[][];
  names: string[];
  topCategories: string[];
  topChains: string[];
  trackingAgeCenterDays: number;
  logTvlCenter: number;
}

function protocolLogTvl(protocol: Protocol): number {
  return Math.log(Math.max(1, protocol.tvl_usd));
}

function makeFeatureSet(
  snapshot: Snapshot,
  peerIndices: number[],
): FeatureSet {
  const categoryCounts = new Map<string, number>();
  const chainCounts = new Map<string, number>();
  const peerLogTvls: number[] = [];

  for (const index of peerIndices) {
    const protocol = snapshot.protocols[index];
    peerLogTvls.push(protocolLogTvl(protocol));
    if (protocol.category !== null) {
      categoryCounts.set(
        protocol.category,
        (categoryCounts.get(protocol.category) ?? 0) + 1,
      );
    }
    for (const chain of new Set(protocol.chains)) {
      chainCounts.set(chain, (chainCounts.get(chain) ?? 0) + 1);
    }
  }

  const rankedCategories = [...categoryCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const rankedChains = [...chainCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  // Capped, unsupervised vocabularies keep the nested fits small and stable.
  const topCategories = rankedCategories.slice(0, 8).map(([name]) => name);
  const topChains = rankedChains.slice(0, 8).map(([name]) => name);
  const categorySet = new Set(topCategories);
  const chainSet = new Set(topChains);

  const logTvlCenter = median(peerLogTvls);
  const featureNames = [
    "log_tvl",
    "centered_log_tvl_squared",
    "log_tracking_age_days",
    "tracking_age_missing",
    "change_7d_clipped_fraction",
    "change_7d_missing",
    "log_chain_count",
    "tvl_at_or_above_floor",
    ...topCategories.map((name) => `category:${name}`),
    "category:other",
    "category:missing",
    ...topChains.map((name) => `chain:${name}`),
  ];

  const rows = snapshot.protocols.map((protocol) => {
    const logTvl = protocolLogTvl(protocol);
    const days = ageDays(protocol, snapshot.as_of);
    const categoryFeatures = topCategories.map((category) =>
      protocol.category === category ? 1 : 0);
    const categoryOther =
      protocol.category !== null && !categorySet.has(protocol.category) ? 1 : 0;
    const categoryMissing = protocol.category === null ? 1 : 0;
    const protocolChains = new Set(protocol.chains);

    return [
      logTvl,
      ((logTvl - logTvlCenter) ** 2) / 4,
      days === null ? 0 : Math.log1p(days),
      days === null ? 1 : 0,
      protocol.change_7d === null
        ? 0
        : clamp(protocol.change_7d, -100, 200) / 100,
      protocol.change_7d === null ? 1 : 0,
      Math.log1p(protocol.chains.length),
      protocol.tvl_usd >= snapshot.floor_usd ? 1 : 0,
      ...categoryFeatures,
      categoryOther,
      categoryMissing,
      ...topChains.map((chain) => protocolChains.has(chain) ? 1 : 0),
    ];
  });

  return {
    rows,
    names: featureNames,
    topCategories,
    topChains,
    trackingAgeCenterDays: 0,
    logTvlCenter,
  };
}

/* ---------------------- Logistic regression model ---------------------- */

interface LogisticFit {
  means: number[];
  scales: number[];
  beta: number[];
  lambda: number;
  constantProbability: number | null;
  iterations: number;
  converged: boolean;
}

function sigmoid(value: number): number {
  const x = clamp(value, -35, 35);
  return x >= 0
    ? 1 / (1 + Math.exp(-x))
    : Math.exp(x) / (1 + Math.exp(x));
}

function dot(left: number[], right: number[]): number {
  let total = 0;
  for (let i = 0; i < left.length; i += 1) total += left[i] * right[i];
  return total;
}

function solvePositiveDefinite(
  matrix: Float64Array,
  vector: number[],
  dimension: number,
): number[] | null {
  for (const jitter of [0, 1e-10, 1e-8, 1e-6]) {
    const lower = new Float64Array(dimension * dimension);
    let failed = false;

    for (let row = 0; row < dimension && !failed; row += 1) {
      for (let column = 0; column <= row; column += 1) {
        let value = matrix[row * dimension + column];
        if (row === column) value += jitter;

        for (let k = 0; k < column; k += 1) {
          value -= lower[row * dimension + k] *
            lower[column * dimension + k];
        }

        if (row === column) {
          if (!Number.isFinite(value) || value <= 0) {
            failed = true;
            break;
          }
          lower[row * dimension + column] = Math.sqrt(value);
        } else {
          const diagonal = lower[column * dimension + column];
          if (diagonal === 0) {
            failed = true;
            break;
          }
          lower[row * dimension + column] = value / diagonal;
        }
      }
    }

    if (failed) continue;

    const intermediate = new Array<number>(dimension).fill(0);
    for (let row = 0; row < dimension; row += 1) {
      let value = vector[row];
      for (let column = 0; column < row; column += 1) {
        value -= lower[row * dimension + column] * intermediate[column];
      }
      intermediate[row] =
        value / lower[row * dimension + row];
    }

    const solution = new Array<number>(dimension).fill(0);
    for (let row = dimension - 1; row >= 0; row -= 1) {
      let value = intermediate[row];
      for (let column = row + 1; column < dimension; column += 1) {
        value -= lower[column * dimension + row] * solution[column];
      }
      solution[row] = value / lower[row * dimension + row];
    }
    return solution.every(Number.isFinite) ? solution : null;
  }

  return null;
}

function logisticLoss(
  rows: number[][],
  labels: boolean[],
  beta: number[],
  lambda: number,
): number {
  let total = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const z = clamp(dot(rows[i], beta), -35, 35);
    const y = labels[i] ? 1 : 0;
    total += z >= 0
      ? z + Math.log1p(Math.exp(-z)) - y * z
      : Math.log1p(Math.exp(z)) - y * z;
  }
  for (let j = 1; j < beta.length; j += 1) {
    total += 0.5 * lambda * beta[j] * beta[j];
  }
  return total;
}

function fitLogistic(
  featureRows: number[][],
  labels: boolean[],
  trainIndices: number[],
  lambda: number,
): LogisticFit {
  const featureCount = featureRows[0]?.length ?? 0;
  const dimension = featureCount + 1;

  if (trainIndices.length === 0) {
    return {
      means: new Array<number>(featureCount).fill(0),
      scales: new Array<number>(featureCount).fill(1),
      beta: new Array<number>(dimension).fill(0),
      lambda,
      constantProbability: 0.5,
      iterations: 0,
      converged: false,
    };
  }

  let positives = 0;
  for (const index of trainIndices) {
    if (labels[index]) positives += 1;
  }

  if (positives === 0 || positives === trainIndices.length) {
    const smoothed = (positives + 0.5) / (trainIndices.length + 1);
    return {
      means: new Array<number>(featureCount).fill(0),
      scales: new Array<number>(featureCount).fill(1),
      beta: new Array<number>(dimension).fill(0),
      lambda,
      constantProbability: smoothed,
      iterations: 0,
      converged: true,
    };
  }

  const means = new Array<number>(featureCount).fill(0);
  const scales = new Array<number>(featureCount).fill(1);

  for (let feature = 0; feature < featureCount; feature += 1) {
    let sum = 0;
    for (const index of trainIndices) sum += featureRows[index][feature];
    const mean = sum / trainIndices.length;
    means[feature] = mean;

    let squared = 0;
    for (const index of trainIndices) {
      const difference = featureRows[index][feature] - mean;
      squared += difference * difference;
    }
    const deviation = Math.sqrt(squared / trainIndices.length);
    scales[feature] = deviation > 1e-8 ? deviation : 1;
  }

  const standardizedRows: number[][] = [];
  const standardizedLabels: boolean[] = [];
  for (const index of trainIndices) {
    const raw = featureRows[index];
    const row = new Array<number>(dimension);
    row[0] = 1;
    for (let feature = 0; feature < featureCount; feature += 1) {
      row[feature + 1] = (raw[feature] - means[feature]) / scales[feature];
    }
    standardizedRows.push(row);
    standardizedLabels.push(labels[index]);
  }

  const prior = (positives + 0.5) / (trainIndices.length + 1);
  const beta = new Array<number>(dimension).fill(0);
  beta[0] = Math.log(prior / (1 - prior));
  let currentLoss = logisticLoss(
    standardizedRows,
    standardizedLabels,
    beta,
    lambda,
  );
  let converged = false;
  let iterations = 0;

  for (let iteration = 0; iteration < 18; iteration += 1) {
    iterations = iteration + 1;
    const gradient = new Array<number>(dimension).fill(0);
    const hessian = new Float64Array(dimension * dimension);

    for (let rowIndex = 0; rowIndex < standardizedRows.length; rowIndex += 1) {
      const row = standardizedRows[rowIndex];
      const probability = sigmoid(dot(row, beta));
      const target = standardizedLabels[rowIndex] ? 1 : 0;
      const residual = probability - target;
      const weight = Math.max(probability * (1 - probability), 1e-9);

      for (let j = 0; j < dimension; j += 1) {
        gradient[j] += row[j] * residual;
        for (let k = 0; k <= j; k += 1) {
          hessian[j * dimension + k] += weight * row[j] * row[k];
        }
      }
    }

    for (let j = 1; j < dimension; j += 1) {
      gradient[j] += lambda * beta[j];
      hessian[j * dimension + j] += lambda;
    }
    for (let j = 0; j < dimension; j += 1) {
      for (let k = 0; k < j; k += 1) {
        hessian[k * dimension + j] = hessian[j * dimension + k];
      }
    }

    const step = solvePositiveDefinite(hessian, gradient, dimension);
    if (step === null) break;

    let scale = 1;
    let acceptedBeta: number[] | null = null;
    let acceptedLoss = currentLoss;

    while (scale >= 1 / 128) {
      const candidate = beta.map((value, index) =>
        value - scale * step[index]);
      const candidateLoss = logisticLoss(
        standardizedRows,
        standardizedLabels,
        candidate,
        lambda,
      );
      if (candidateLoss <= currentLoss + 1e-10) {
        acceptedBeta = candidate;
        acceptedLoss = candidateLoss;
        break;
      }
      scale /= 2;
    }

    if (acceptedBeta === null) {
      converged = true;
      break;
    }

    let maxChange = 0;
    for (let j = 0; j < dimension; j += 1) {
      maxChange = Math.max(maxChange, Math.abs(acceptedBeta[j] - beta[j]));
      beta[j] = acceptedBeta[j];
    }

    const lossChange = Math.abs(currentLoss - acceptedLoss);
    currentLoss = acceptedLoss;
    if (maxChange < 1e-7 || lossChange < 1e-9) {
      converged = true;
      break;
    }
  }

  return {
    means,
    scales,
    beta,
    lambda,
    constantProbability: null,
    iterations,
    converged,
  };
}

function predictLogistic(
  fit: LogisticFit,
  featureRows: number[][],
  index: number,
): number {
  if (fit.constantProbability !== null) return fit.constantProbability;
  const raw = featureRows[index];
  let z = fit.beta[0];
  for (let feature = 0; feature < raw.length; feature += 1) {
    z += ((raw[feature] - fit.means[feature]) / fit.scales[feature]) *
      fit.beta[feature + 1];
  }
  return clamp(sigmoid(z), 1e-6, 1 - 1e-6);
}

/* -------------------- Deterministic fold generation -------------------- */

function stratifiedFoldMap(
  indices: number[],
  labels: boolean[],
  foldCount: number,
  seed: number,
): Map<number, number> {
  const result = new Map<number, number>();
  for (const target of [false, true]) {
    const group = shuffled(
      indices.filter((index) => labels[index] === target),
      seed + (target ? 104729 : 0),
    );
    for (let i = 0; i < group.length; i += 1) {
      result.set(group[i], i % foldCount);
    }
  }
  return result;
}

function ordinaryFoldMap(
  indices: number[],
  foldCount: number,
  seed: number,
): Map<number, number> {
  const ordered = shuffled(indices, seed);
  const result = new Map<number, number>();
  for (let i = 0; i < ordered.length; i += 1) {
    result.set(ordered[i], i % foldCount);
  }
  return result;
}

function indicesInFold(
  indices: number[],
  foldMap: Map<number, number>,
  fold: number,
): number[] {
  return indices.filter((index) => foldMap.get(index) === fold);
}

function indicesOutsideFold(
  indices: number[],
  foldMap: Map<number, number>,
  fold: number,
): number[] {
  return indices.filter((index) => foldMap.get(index) !== fold);
}

/* ------------------------ Validation statistics ------------------------ */

function aucFromPairs(pairs: PredictionPair[]): number | null {
  let positives = 0;
  let negatives = 0;
  for (const pair of pairs) {
    if (pair.actual) positives += 1;
    else negatives += 1;
  }
  if (positives === 0 || negatives === 0) return null;

  const sorted = [...pairs].sort((a, b) =>
    a.predicted - b.predicted || a.index - b.index);
  let positiveRankSum = 0;
  let start = 0;

  while (start < sorted.length) {
    let end = start + 1;
    while (
      end < sorted.length &&
      sorted[end].predicted === sorted[start].predicted
    ) {
      end += 1;
    }
    const averageRank = ((start + 1) + end) / 2;
    for (let i = start; i < end; i += 1) {
      if (sorted[i].actual) positiveRankSum += averageRank;
    }
    start = end;
  }

  return (
    positiveRankSum - positives * (positives + 1) / 2
  ) / (positives * negatives);
}

function classificationMetrics(
  pairs: PredictionPair[],
): Record<string, number | null> {
  if (pairs.length === 0) {
    return {
      n_predictions: 0,
      positive_records: 0,
      negative_records: 0,
      auc: null,
      brier: null,
      log_loss: null,
    };
  }

  let positives = 0;
  let brier = 0;
  let logLoss = 0;

  for (const pair of pairs) {
    const target = pair.actual ? 1 : 0;
    const prediction = clamp(pair.predicted, 1e-6, 1 - 1e-6);
    if (pair.actual) positives += 1;
    brier += (prediction - target) ** 2;
    logLoss += -(
      target * Math.log(prediction) +
      (1 - target) * Math.log(1 - prediction)
    );
  }

  return {
    n_predictions: pairs.length,
    positive_records: positives,
    negative_records: pairs.length - positives,
    auc: rounded(aucFromPairs(pairs)),
    brier: rounded(brier / pairs.length),
    log_loss: rounded(logLoss / pairs.length),
  };
}

function brierFromPairs(pairs: PredictionPair[]): number {
  if (pairs.length === 0) return Number.POSITIVE_INFINITY;
  let total = 0;
  for (const pair of pairs) {
    const target = pair.actual ? 1 : 0;
    total += (pair.predicted - target) ** 2;
  }
  return total / pairs.length;
}

/* -------------------- Nested propensity validation --------------------- */

function selectClassifierLambda(
  featureRows: number[][],
  labels: boolean[],
  trainIndices: number[],
  foldCount: number,
  seed: number,
): {
  lambda: number;
  candidate_brier: Array<{ lambda: number; brier: number | null }>;
} {
  const folds = Math.max(2, Math.min(foldCount, trainIndices.length));
  const foldMap = stratifiedFoldMap(trainIndices, labels, folds, seed);
  const scored: Array<{ lambda: number; brier: number | null }> = [];
  let bestLambda: number = CLASSIFIER_LAMBDAS[0];
  let bestBrier = Number.POSITIVE_INFINITY;

  for (const lambda of CLASSIFIER_LAMBDAS) {
    const pairs: PredictionPair[] = [];
    for (let fold = 0; fold < folds; fold += 1) {
      const validation = indicesInFold(trainIndices, foldMap, fold);
      const training = indicesOutsideFold(trainIndices, foldMap, fold);
      if (validation.length === 0 || training.length === 0) continue;

      const fit = fitLogistic(featureRows, labels, training, lambda);
      for (const index of validation) {
        pairs.push({
          index,
          actual: labels[index],
          predicted: predictLogistic(fit, featureRows, index),
        });
      }
    }

    const score = brierFromPairs(pairs);
    scored.push({
      lambda,
      brier: Number.isFinite(score) ? rounded(score) : null,
    });
    if (score < bestBrier - 1e-12) {
      bestBrier = score;
      bestLambda = lambda;
    }
  }

  return { lambda: bestLambda, candidate_brier: scored };
}

interface PropensityValidation {
  overall: Record<string, number | null>;
  baseline: Record<string, number | null>;
  by_seed: Array<Record<string, unknown>>;
  fold_selections: Array<Record<string, unknown>>;
  oof_predictions: Array<number | null>;
  baseline_predictions: Array<number | null>;
  combined_pairs: PredictionPair[];
  combined_baseline_pairs: PredictionPair[];
  lambda_selection: {
    lambda: number;
    candidate_brier: Array<{ lambda: number; brier: number | null }>;
  };
}

function runPropensityValidation(
  snapshot: Snapshot,
  featureRows: number[][],
  peerIndices: number[],
  labels: boolean[],
): PropensityValidation {
  const allPairs: PredictionPair[] = [];
  const allBaselinePairs: PredictionPair[] = [];
  const bySeed: Array<Record<string, unknown>> = [];
  const foldSelections: Array<Record<string, unknown>> = [];
  const accumulated = new Array<number>(snapshot.protocols.length).fill(0);
  const accumulatedCount = new Array<number>(snapshot.protocols.length).fill(0);
  const baselineAccumulated =
    new Array<number>(snapshot.protocols.length).fill(0);
  const baselineCount = new Array<number>(snapshot.protocols.length).fill(0);

  for (const seed of CLASSIFIER_SEEDS) {
    const outerFolds = 5;
    const foldMap = stratifiedFoldMap(
      peerIndices,
      labels,
      outerFolds,
      seed,
    );
    const seedPairs: PredictionPair[] = [];
    const seedBaselinePairs: PredictionPair[] = [];
    const lambdaCounts = new Map<number, number>();

    for (let fold = 0; fold < outerFolds; fold += 1) {
      const validation = indicesInFold(peerIndices, foldMap, fold);
      const training = indicesOutsideFold(peerIndices, foldMap, fold);
      const selection = selectClassifierLambda(
        featureRows,
        labels,
        training,
        3,
        seed * 17 + fold * 101 + 3,
      );
      lambdaCounts.set(
        selection.lambda,
        (lambdaCounts.get(selection.lambda) ?? 0) + 1,
      );

      const fit = fitLogistic(
        featureRows,
        labels,
        training,
        selection.lambda,
      );
      const trainingPrior = training.length === 0
        ? 0.5
        : training.filter((index) => labels[index]).length / training.length;

      for (const index of validation) {
        const prediction = predictLogistic(fit, featureRows, index);
        const baselinePrediction = clamp(trainingPrior, 1e-6, 1 - 1e-6);
        const pair = {
          index,
          actual: labels[index],
          predicted: prediction,
        };
        const baselinePair = {
          index,
          actual: labels[index],
          predicted: baselinePrediction,
        };

        seedPairs.push(pair);
        seedBaselinePairs.push(baselinePair);
        allPairs.push(pair);
        allBaselinePairs.push(baselinePair);

        accumulated[index] += prediction;
        accumulatedCount[index] += 1;
        baselineAccumulated[index] += baselinePrediction;
        baselineCount[index] += 1;
      }

      foldSelections.push({
        seed,
        outer_fold: fold + 1,
        training_n: training.length,
        validation_n: validation.length,
        selected_lambda: selection.lambda,
        inner_candidate_brier: selection.candidate_brier,
        fit_iterations: fit.iterations,
        fit_converged: fit.converged,
      });
    }

    bySeed.push({
      seed,
      outer_folds: outerFolds,
      metrics: classificationMetrics(seedPairs),
      constant_training_prevalence_baseline:
        classificationMetrics(seedBaselinePairs),
      selected_lambda_counts: Object.fromEntries(
        [...lambdaCounts.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([lambda, count]) => [String(lambda), count]),
      ),
    });
  }

  const finalLambdaSelection = selectClassifierLambda(
    featureRows,
    labels,
    peerIndices,
    5,
    424242,
  );

  return {
    overall: classificationMetrics(allPairs),
    baseline: classificationMetrics(allBaselinePairs),
    by_seed: bySeed,
    fold_selections: foldSelections,
    oof_predictions: accumulated.map((sum, index) =>
      accumulatedCount[index] > 0
        ? sum / accumulatedCount[index]
        : null),
    baseline_predictions: baselineAccumulated.map((sum, index) =>
      baselineCount[index] > 0
        ? sum / baselineCount[index]
        : null),
    combined_pairs: allPairs,
    combined_baseline_pairs: allBaselinePairs,
    lambda_selection: finalLambdaSelection,
  };
}

/* --------------------- Conditional cap value models -------------------- */

function capLogTvl(protocol: Protocol): number {
  return Math.log(Math.max(1, protocol.tvl_usd));
}

function capLogMcap(protocol: Protocol): number {
  return Math.log(Math.max(1e-12, protocol.mcap_usd ?? 1));
}

function categoryKey(protocol: Protocol): string {
  return protocol.category ?? "(uncategorized)";
}

interface ValueFit {
  kind: ModelKind;
  beta: number[];
  xCenter: number;
  categoryTerms: string[];
  categoryCounts: Record<string, number>;
  medianResidual: number;
  trainCount: number;
  minLogTvl: number;
  maxLogTvl: number;
  huberDelta: number;
  categoryRidge: number;
  iterations: number;
}

const VALUE_KINDS: ModelKind[] = [
  "median_ratio",
  "huber_size_curve",
  "huber_category_curve",
];

function huberLoss(residual: number, delta: number): number {
  const absolute = Math.abs(residual);
  return absolute <= delta
    ? 0.5 * residual * residual
    : delta * (absolute - 0.5 * delta);
}

function valueDesign(
  protocol: Protocol,
  fit: Pick<ValueFit, "xCenter" | "categoryTerms" | "kind">,
): number[] {
  const row = [1, capLogTvl(protocol) - fit.xCenter];
  if (fit.kind === "huber_category_curve") {
    const category = categoryKey(protocol);
    for (const term of fit.categoryTerms) {
      row.push(category === term ? 1 : 0);
    }
  }
  return row;
}

function valueObjective(
  protocols: Protocol[],
  trainIndices: number[],
  fit: Pick<
    ValueFit,
    "kind" | "beta" | "xCenter" | "categoryTerms" | "categoryRidge"
  >,
  delta: number,
): number {
  let objective = 0;
  for (const index of trainIndices) {
    const protocol = protocols[index];
    const design = valueDesign(protocol, fit);
    const residual = capLogMcap(protocol) - dot(design, fit.beta);
    objective += huberLoss(residual, delta);
  }
  if (fit.kind === "huber_category_curve") {
    for (let i = 2; i < fit.beta.length; i += 1) {
      objective += 0.5 * fit.categoryRidge * fit.beta[i] ** 2;
    }
  }
  return objective;
}

function fitValueModel(
  protocols: Protocol[],
  trainIndices: number[],
  kind: ModelKind,
): ValueFit {
  const safeIndices = trainIndices.filter((index) => {
    const mcap = protocols[index].mcap_usd;
    return mcap !== null && mcap > 0 && Number.isFinite(mcap);
  });

  const logTvls = safeIndices.map((index) => capLogTvl(protocols[index]));
  const residuals = safeIndices.map((index) =>
    capLogMcap(protocols[index]) - capLogTvl(protocols[index]));
  const xCenter = median(logTvls);
  const counts = new Map<string, number>();
  for (const index of safeIndices) {
    const key = categoryKey(protocols[index]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const categoryTerms = kind === "huber_category_curve"
    ? [...counts.entries()]
      .filter(([, count]) => count >= 5)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([category]) => category)
    : [];

  const categoryCounts: Record<string, number> = {};
  for (const [category, count] of [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))) {
    categoryCounts[category] = count;
  }

  const fit: ValueFit = {
    kind,
    beta: [],
    xCenter,
    categoryTerms,
    categoryCounts,
    medianResidual: median(residuals),
    trainCount: safeIndices.length,
    minLogTvl: logTvls.length ? Math.min(...logTvls) : 0,
    maxLogTvl: logTvls.length ? Math.max(...logTvls) : 0,
    huberDelta: 1.345,
    categoryRidge: 4,
    iterations: 0,
  };

  if (kind === "median_ratio" || safeIndices.length < 2) {
    fit.beta = [fit.medianResidual, 1];
    return fit;
  }

  const dimension = 2 + categoryTerms.length;
  fit.beta = new Array<number>(dimension).fill(0);
  fit.beta[0] = median(
    safeIndices.map((index) =>
      capLogMcap(protocols[index]) -
      (capLogTvl(protocols[index]) - xCenter)),
  );
  fit.beta[1] = 1;

  let currentObjective = valueObjective(
    protocols,
    safeIndices,
    fit,
    fit.huberDelta,
  );

  for (let iteration = 0; iteration < 24; iteration += 1) {
    fit.iterations = iteration + 1;
    const hessian = new Float64Array(dimension * dimension);
    const rhs = new Array<number>(dimension).fill(0);

    for (const index of safeIndices) {
      const protocol = protocols[index];
      const design = valueDesign(protocol, fit);
      const residual = capLogMcap(protocol) - dot(design, fit.beta);
      const absolute = Math.abs(residual);
      const weight = absolute <= fit.huberDelta
        ? 1
        : fit.huberDelta / Math.max(absolute, 1e-12);
      const target = capLogMcap(protocol);

      for (let j = 0; j < dimension; j += 1) {
        rhs[j] += weight * design[j] * target;
        for (let k = 0; k <= j; k += 1) {
          hessian[j * dimension + k] +=
            weight * design[j] * design[k];
        }
      }
    }

    if (kind === "huber_category_curve") {
      for (let j = 2; j < dimension; j += 1) {
        hessian[j * dimension + j] += fit.categoryRidge;
      }
    }
    for (let j = 0; j < dimension; j += 1) {
      for (let k = 0; k < j; k += 1) {
        hessian[k * dimension + j] = hessian[j * dimension + k];
      }
    }

    const candidateBeta = solvePositiveDefinite(hessian, rhs, dimension);
    if (candidateBeta === null) break;

    let stepSize = 1;
    let acceptedBeta: number[] | null = null;
    let acceptedObjective = currentObjective;

    while (stepSize >= 1 / 128) {
      const trial = fit.beta.map((value, index) =>
        value + stepSize * (candidateBeta[index] - value));
      const trialFit = { ...fit, beta: trial };
      const objective = valueObjective(
        protocols,
        safeIndices,
        trialFit,
        fit.huberDelta,
      );
      if (objective <= currentObjective + 1e-9) {
        acceptedBeta = trial;
        acceptedObjective = objective;
        break;
      }
      stepSize /= 2;
    }

    if (acceptedBeta === null) break;
    const maximumChange = Math.max(
      ...acceptedBeta.map((value, index) =>
        Math.abs(value - fit.beta[index])),
    );
    fit.beta = acceptedBeta;
    const objectiveChange = Math.abs(currentObjective - acceptedObjective);
    currentObjective = acceptedObjective;
    if (maximumChange < 1e-7 || objectiveChange < 1e-8) break;
  }

  return fit;
}

function predictConditionalCap(
  fit: ValueFit,
  protocol: Protocol,
): number {
  if (fit.kind === "median_ratio") {
    return safeExp(capLogTvl(protocol) + fit.medianResidual);
  }
  const design = valueDesign(protocol, fit);
  return safeExp(dot(design, fit.beta));
}

function valuePairsMetrics(
  pairs: MetricPair[],
): Record<string, number | null> {
  if (pairs.length === 0) {
    return {
      n: 0,
      median_absolute_log_error: null,
      median_multiplicative_error: null,
      within_two_x: null,
      median_predicted_to_actual_ratio: null,
      geometric_mean_predicted_to_actual_ratio: null,
    };
  }

  const logRatios = pairs.map((pair) =>
    Math.log(Math.max(1e-12, pair.predicted) /
      Math.max(1e-12, pair.actual)));
  const absoluteErrors = logRatios.map(Math.abs);
  const ratios = pairs.map((pair) =>
    pair.predicted / Math.max(1e-12, pair.actual));
  const withinTwo = absoluteErrors.filter((value) =>
    value <= Math.log(2)).length;

  return {
    n: pairs.length,
    median_absolute_log_error: rounded(median(absoluteErrors)),
    median_multiplicative_error: rounded(Math.exp(median(absoluteErrors))),
    within_two_x: rounded(withinTwo / pairs.length),
    median_predicted_to_actual_ratio: rounded(median(ratios)),
    geometric_mean_predicted_to_actual_ratio: rounded(
      safeExp(logRatios.reduce((sum, value) => sum + value, 0) /
        logRatios.length),
    ),
  };
}

function valueSelectionScores(
  protocols: Protocol[],
  trainIndices: number[],
  foldCount: number,
  seed: number,
): Array<{ kind: ModelKind; mean_absolute_log_error: number | null }> {
  const folds = Math.max(2, Math.min(foldCount, trainIndices.length));
  const foldMap = ordinaryFoldMap(trainIndices, folds, seed);
  const result: Array<{
    kind: ModelKind;
    mean_absolute_log_error: number | null;
  }> = [];

  for (const kind of VALUE_KINDS) {
    let errorTotal = 0;
    let count = 0;

    for (let fold = 0; fold < folds; fold += 1) {
      const validation = indicesInFold(trainIndices, foldMap, fold);
      const training = indicesOutsideFold(trainIndices, foldMap, fold);
      if (validation.length === 0 || training.length < 2) continue;

      const fit = fitValueModel(protocols, training, kind);
      for (const index of validation) {
        const actual = protocols[index].mcap_usd;
        if (actual === null || actual <= 0) continue;
        const predicted = predictConditionalCap(fit, protocols[index]);
        errorTotal += Math.abs(
          Math.log(predicted / Math.max(actual, 1e-12)),
        );
        count += 1;
      }
    }

    result.push({
      kind,
      mean_absolute_log_error: count > 0
        ? rounded(errorTotal / count)
        : null,
    });
  }

  return result;
}

function selectValueKind(
  protocols: Protocol[],
  trainIndices: number[],
  foldCount: number,
  seed: number,
): {
  kind: ModelKind;
  candidate_scores: Array<{
    kind: ModelKind;
    mean_absolute_log_error: number | null;
  }>;
} {
  const scores = valueSelectionScores(
    protocols,
    trainIndices,
    foldCount,
    seed,
  );
  let selected: ModelKind = "median_ratio";
  let best = Number.POSITIVE_INFINITY;

  for (const score of scores) {
    const value = score.mean_absolute_log_error;
    if (value !== null && value < best - 1e-12) {
      best = value;
      selected = score.kind;
    }
  }

  return { kind: selected, candidate_scores: scores };
}

interface ValueValidation {
  overall: Record<string, number | null>;
  by_seed: Array<Record<string, unknown>>;
  model_selection: {
    kind: ModelKind;
    candidate_scores: Array<{
      kind: ModelKind;
      mean_absolute_log_error: number | null;
    }>;
  };
  fold_selections: Array<Record<string, unknown>>;
  oof_predictions: Array<number | null>;
  combined_pairs: MetricPair[];
}

function runValueValidation(
  protocols: Protocol[],
  valueIndices: number[],
): ValueValidation {
  const allPairs: MetricPair[] = [];
  const bySeed: Array<Record<string, unknown>> = [];
  const foldSelections: Array<Record<string, unknown>> = [];
  const predictionSums =
    new Array<number>(protocols.length).fill(0);
  const predictionCounts =
    new Array<number>(protocols.length).fill(0);

  for (const seed of VALUE_SEEDS) {
    const outerFolds = 5;
    const foldMap = ordinaryFoldMap(valueIndices, outerFolds, seed);
    const seedPairs: MetricPair[] = [];
    const selectedCounts = new Map<ModelKind, number>();

    for (let fold = 0; fold < outerFolds; fold += 1) {
      const validation = indicesInFold(valueIndices, foldMap, fold);
      const training = indicesOutsideFold(valueIndices, foldMap, fold);
      const selection = selectValueKind(
        protocols,
        training,
        3,
        seed * 19 + fold * 103 + 5,
      );
      selectedCounts.set(
        selection.kind,
        (selectedCounts.get(selection.kind) ?? 0) + 1,
      );
      const fit = fitValueModel(protocols, training, selection.kind);

      for (const index of validation) {
        const actual = protocols[index].mcap_usd;
        if (actual === null || actual <= 0) continue;
        const predicted = predictConditionalCap(fit, protocols[index]);
        const pair = { actual, predicted };
        seedPairs.push(pair);
        allPairs.push(pair);
        predictionSums[index] += predicted;
        predictionCounts[index] += 1;
      }

      foldSelections.push({
        seed,
        outer_fold: fold + 1,
        training_n: training.length,
        validation_n: validation.length,
        selected_model: selection.kind,
        inner_candidate_mean_absolute_log_error:
          selection.candidate_scores,
      });
    }

    bySeed.push({
      seed,
      outer_folds: outerFolds,
      metrics: valuePairsMetrics(seedPairs),
      selected_model_counts: Object.fromEntries(
        VALUE_KINDS.map((kind) => [
          kind,
          selectedCounts.get(kind) ?? 0,
        ]),
      ),
    });
  }

  const modelSelection = selectValueKind(
    protocols,
    valueIndices,
    5,
    515151,
  );

  return {
    overall: valuePairsMetrics(allPairs),
    by_seed: bySeed,
    model_selection: modelSelection,
    fold_selections: foldSelections,
    oof_predictions: predictionSums.map((sum, index) =>
      predictionCounts[index] > 0
        ? sum / predictionCounts[index]
        : null),
    combined_pairs: allPairs,
  };
}

function runListedAtStressTest(
  snapshot: Snapshot,
  valueIndices: number[],
): Record<string, unknown> {
  const dated = valueIndices
    .map((index) => ({
      index,
      timestamp: dateTimestamp(snapshot.protocols[index].listed_at),
      listed_at: snapshot.protocols[index].listed_at,
      slug: snapshot.protocols[index].slug,
    }))
    .filter((item) => item.timestamp !== null)
    .sort((a, b) =>
      (a.timestamp as number) - (b.timestamp as number) ||
      a.slug.localeCompare(b.slug));

  const definitions = [
    { label: "first 60% listed -> next 20%", trainEnd: 0.6, testEnd: 0.8 },
    { label: "first 80% listed -> final 20%", trainEnd: 0.8, testEnd: 1 },
  ];

  const windows: Array<Record<string, unknown>> = [];
  for (let windowIndex = 0; windowIndex < definitions.length; windowIndex += 1) {
    const definition = definitions[windowIndex];
    const trainEnd = Math.max(
      2,
      Math.floor(dated.length * definition.trainEnd),
    );
    const testEnd = Math.max(
      trainEnd,
      Math.floor(dated.length * definition.testEnd),
    );
    const training = dated.slice(0, trainEnd).map((item) => item.index);
    const validation = dated.slice(trainEnd, testEnd)
      .map((item) => item.index);

    if (training.length < 12 || validation.length === 0) {
      windows.push({
        label: definition.label,
        training_n: training.length,
        validation_n: validation.length,
        metrics: valuePairsMetrics([]),
        note: "Insufficient dated rows for this split.",
      });
      continue;
    }

    const selection = selectValueKind(
      snapshot.protocols,
      training,
      Math.min(3, training.length),
      616161 + windowIndex,
    );
    const fit = fitValueModel(
      snapshot.protocols,
      training,
      selection.kind,
    );
    const pairs: MetricPair[] = [];

    for (const index of validation) {
      const actual = snapshot.protocols[index].mcap_usd;
      if (actual === null || actual <= 0) continue;
      pairs.push({
        actual,
        predicted: predictConditionalCap(
          fit,
          snapshot.protocols[index],
        ),
      });
    }

    windows.push({
      label: definition.label,
      training_n: training.length,
      validation_n: validation.length,
      training_listed_at_start: dated[0]?.listed_at ?? null,
      training_listed_at_end:
        dated[Math.max(0, trainEnd - 1)]?.listed_at ?? null,
      validation_listed_at_start: dated[trainEnd]?.listed_at ?? null,
      validation_listed_at_end:
        dated[Math.max(trainEnd, testEnd - 1)]?.listed_at ?? null,
      selected_model: selection.kind,
      inner_candidate_mean_absolute_log_error:
        selection.candidate_scores,
      metrics: valuePairsMetrics(pairs),
    });
  }

  return {
    method:
      "Expanding splits ordered by DefiLlama listed_at. Features and market-cap outcomes all come from the same snapshot; this is a date-order stress test, not a historical backtest.",
    dated_market_cap_rows: dated.length,
    windows,
  };
}

/* -------------------------- Bootstrap ranking -------------------------- */

interface RankRange {
  p10: number;
  median: number;
  p90: number;
  draws: number;
}

function bootstrapRankRanges(
  snapshot: Snapshot,
  featureRows: number[][],
  labels: boolean[],
  peerIndices: number[],
  valueIndices: number[],
  boardProtocols: Protocol[],
  classifierLambda: number,
  valueKind: ModelKind,
): {
  bySlug: Map<string, RankRange>;
  summary: Record<string, unknown>;
} {
  const random = seededRandom(BOOTSTRAP_SEED);
  const peerSet = new Set(peerIndices);
  const valueSet = new Set(valueIndices);
  const rankSamples = new Map<string, number[]>();

  for (const protocol of boardProtocols) {
    rankSamples.set(protocol.slug, []);
  }

  for (let draw = 0; draw < BOOTSTRAP_DRAWS; draw += 1) {
    const sampled: number[] = [];
    for (let i = 0; i < snapshot.protocols.length; i += 1) {
      sampled.push(
        Math.floor(random() * snapshot.protocols.length),
      );
    }

    // Both fitting pools are drawn from the same full-snapshot resample.
    const sampledPeers = sampled.filter((index) => peerSet.has(index));
    const sampledValues = sampled.filter((index) => valueSet.has(index));
    const classifier = fitLogistic(
      featureRows,
      labels,
      sampledPeers,
      classifierLambda,
    );
    const valueModel = fitValueModel(
      snapshot.protocols,
      sampledValues,
      valueKind,
    );

    const scores = boardProtocols.map((protocol) => {
      const index = snapshot.protocols.findIndex(
        (candidate) => candidate.slug === protocol.slug,
      );
      const propensity = predictLogistic(classifier, featureRows, index);
      const cap = predictConditionalCap(valueModel, protocol);
      return {
        slug: protocol.slug,
        score: cap * propensity,
      };
    }).sort((a, b) =>
      b.score - a.score || a.slug.localeCompare(b.slug));

    for (let position = 0; position < scores.length; position += 1) {
      rankSamples.get(scores[position].slug)?.push(position + 1);
    }
  }

  const bySlug = new Map<string, RankRange>();
  for (const [slug, samples] of rankSamples.entries()) {
    bySlug.set(slug, {
      p10: Math.max(1, Math.round(quantile(samples, 0.1))),
      median: Math.max(1, Math.round(quantile(samples, 0.5))),
      p90: Math.max(1, Math.round(quantile(samples, 0.9))),
      draws: samples.length,
    });
  }

  return {
    bySlug,
    summary: {
      draws: BOOTSTRAP_DRAWS,
      seed: BOOTSTRAP_SEED,
      resampling_unit: "full snapshot protocol rows, with replacement",
      coupling:
        "The same resampled 758-row draw supplies the peer-record and market-cap training samples.",
      refit_scope:
        "Each draw refits scaling, logistic coefficients, and the selected value-model coefficients. Model families and the selected full-data lambda are held fixed.",
      interpretation:
        "Conditional refit rank ranges, not future-rank confidence intervals. A resampled fit may contain a ranked pre-token row with its snapshot label.",
      rank_interval: "10th to 90th percentile, with median",
    },
  };
}

/* -------------------------- Farm scenarios ----------------------------- */

interface FarmStepDefinition {
  label: string;
  action: string;
  hours: number;
  transactions: number;
}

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

function buildFarmPlan(
  protocol: Protocol,
): {
  steps: string[];
  economics: Record<string, unknown>;
} {
  const definitions: FarmStepDefinition[] = [
    {
      label: "Verify",
      action:
        "Read the official documentation and verify the domain, chain, and withdrawal route before connecting a wallet.",
      hours: 0.75,
      transactions: 0,
    },
    {
      label: "Set limits",
      action:
        "Use a separate wallet and a capped test budget; do not borrow or bridge funds solely to pursue a possible incentive.",
      hours: 0.5,
      transactions: 0,
    },
    {
      label: "Test one real workflow",
      action: categoryAction(protocol.category),
      hours: 1.5,
      transactions: 2,
    },
    {
      label: "Repeat selectively",
      action:
        "Repeat only a useful, low-risk workflow after checking fees and prior results; stop if activity becomes uneconomic.",
      hours: 1.5,
      transactions: 2,
    },
    {
      label: "Check public participation",
      action:
        "Check public governance, testnet, or feedback paths only if available; do not infer that an incentive program exists.",
      hours: 0.75,
      transactions: 0,
    },
    {
      label: "Record and reassess",
      action:
        "Record dates, transaction counts, fees, and exit conditions, then reassess after the stated 30-day scenario window.",
      hours: 0.5,
      transactions: 0,
    },
  ];

  // Per-row scenario inputs, tiered by the protocol's own snapshot fields so
  // verdicts differentiate instead of repeating one template. Still explicit
  // scenario assumptions, not measured farm results.
  const chainCount = Math.max(1, protocol.chains.length);
  const category = (protocol.category ?? "").toLowerCase();
  const txProfile = /dex|exchange|trading|derivative|perpetual/.test(category)
    ? 3
    : /lend|borrow|credit|yield|vault/.test(category)
      ? 2
      : 1;
  const assumptions = {
    ...FARM_BASE_ASSUMPTIONS,
    capital_usd:
      protocol.tvl_usd >= 1_000_000_000 ? 2_000
      : protocol.tvl_usd >= 100_000_000 ? 1_000
      : protocol.tvl_usd >= 50_000_000 ? 500
      : 250,
    holding_days:
      protocol.age_days === null ? 30
      : protocol.age_days < 180 ? 14
      : protocol.age_days < 730 ? 30
      : 45,
    gas_usd_per_transaction:
      FARM_BASE_ASSUMPTIONS.gas_usd_per_transaction *
      (protocol.chains.includes("Ethereum") ? 1 : 0.3),
    assumed_eligible_wallets:
      protocol.tvl_usd >= 1_000_000_000 ? 100_000
      : protocol.tvl_usd >= 100_000_000 ? 50_000
      : protocol.tvl_usd >= 50_000_000 ? 20_000
      : 10_000,
    row_inputs: {
      capital_tier_basis: "snapshot TVL",
      holding_basis: "snapshot tracking age",
      chain_count: chainCount,
      category_transactions_per_workflow: txProfile,
    },
  };
  const scaled = definitions.map((step) => ({
    ...step,
    hours: Math.round((step.hours + Math.min(chainCount - 1, 3) * 0.05) * 100) / 100,
    transactions: step.transactions === 0 ? 0 : txProfile,
  }));
  let directCost = 0;
  let hours = 0;
  let transactions = 0;

  const steps = scaled.map((step) => {
    const stepCost = step.transactions * (
      assumptions.gas_usd_per_transaction +
      assumptions.protocol_fee_usd_per_transaction
    );
    directCost += stepCost;
    hours += step.hours;
    transactions += step.transactions;

    const costText = `$${stepCost.toFixed(2)}`;
    return `${step.label}: ${step.action} Estimated time ${step.hours.toFixed(2)} h; direct cost ${costText} (${step.transactions} assumed transactions).`;
  });

  const laborCost = hours * assumptions.labor_value_usd_per_hour;
  const capitalOpportunityCost =
    assumptions.capital_usd *
    assumptions.annual_capital_hurdle_rate *
    assumptions.holding_days / 365;
  const riskReserve =
    assumptions.capital_usd *
    assumptions.capital_risk_reserve_fraction;
  const totalEconomicCost =
    directCost + laborCost + capitalOpportunityCost + riskReserve;

  const eligibleRewardIfLaunch =
    assumptions.assumed_reward_pool_usd *
    assumptions.assumed_unlock_fraction /
    assumptions.assumed_eligible_wallets;

  const expectedRewardIfLaunch =
    eligibleRewardIfLaunch *
    assumptions.assumed_eligibility_probability;

  const expectedReward =
    expectedRewardIfLaunch *
    assumptions.assumed_launch_probability_for_scenario;

  const expectedNet =
    expectedReward - totalEconomicCost;
  const netPerHour = hours > 0 ? expectedNet / hours : null;

  const breakevenLaunchProbability =
    expectedRewardIfLaunch > 0
      ? totalEconomicCost / expectedRewardIfLaunch
      : null;

  const requiredRewardPool =
    assumptions.assumed_unlock_fraction *
      assumptions.assumed_eligibility_probability > 0
      ? totalEconomicCost *
        assumptions.assumed_eligible_wallets /
        (
          assumptions.assumed_unlock_fraction *
          assumptions.assumed_eligibility_probability
        )
      : null;

  const requiredPoolShareOfFdv =
    requiredRewardPool === null
      ? null
      : requiredRewardPool / assumptions.hypothetical_launch_fdv_usd;

  // Graded by how far the stated scenario is from clearing its own costs:
  // breakeven <= 1 clears, <= 5 is closest to clearing, otherwise no edge.
  const verdict =
    breakevenLaunchProbability !== null && breakevenLaunchProbability <= 1
      ? "CLEARS STATED SCENARIO; NOT A REWARD FORECAST"
      : breakevenLaunchProbability !== null && breakevenLaunchProbability <= 5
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
      breakeven_launch_probability: finiteOrNull(
        breakevenLaunchProbability ?? Number.NaN,
      ),
      required_reward_pool_usd: finiteOrNull(
        requiredRewardPool ?? Number.NaN,
      ),
      hypothetical_launch_fdv_usd:
        assumptions.hypothetical_launch_fdv_usd,
      required_pool_share_of_hypothetical_fdv:
        finiteOrNull(requiredPoolShareOfFdv ?? Number.NaN),
      reward_pool_and_eligibility_are_scenario_inputs: true,
      assumptions,
    },
  };
}

/* -------------------------- Board validation --------------------------- */

export function boardIssue(
  board: unknown,
  snapshot: Snapshot,
): string | null {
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
      return `board row "${row.slug}" must have token_status "pre-token"`;
    }
    if (
      typeof row.implied_value_usd !== "number" ||
      !Number.isSafeInteger(row.implied_value_usd) ||
      row.implied_value_usd <= 0
    ) {
      return `board row "${row.slug}" implied_value_usd must be a positive safe integer`;
    }
    if (row.implied_value_usd >= previousValue) {
      return "board must be in strictly descending implied_value_usd order";
    }
    previousValue = row.implied_value_usd;

    if (!Array.isArray(row.farm_steps) ||
        row.farm_steps.length < 3 ||
        row.farm_steps.length > 12) {
      return `board row "${row.slug}" must have 3-12 farm steps`;
    }
    for (let stepIndex = 0; stepIndex < row.farm_steps.length; stepIndex += 1) {
      const step = row.farm_steps[stepIndex];
      if (typeof step !== "string" || step.length < 20 || step.length > 600) {
        return `board row "${row.slug}" farm step ${stepIndex + 1} must be 20-600 characters`;
      }
      if (!/(?:cost|usd|fee|gas)/i.test(step) ||
          !/(?:time|hour|\bh\b)/i.test(step)) {
        return `board row "${row.slug}" farm step ${stepIndex + 1} must include cost and time`;
      }
    }
  }

  const missingWatchlist = [...watchlist].filter((slug) => !seen.has(slug));
  if (missingWatchlist.length > 0) {
    return `watchlist coverage missing: ${missingWatchlist.join(", ")}`;
  }

  const expected = expectedBoardProtocols(snapshot);
  const expectedSet = new Set(expected.map((protocol) => protocol.slug));
  if (seen.size !== expectedSet.size) {
    return `board universe mismatch: expected ${expectedSet.size} rows, found ${seen.size}`;
  }
  for (const slug of expectedSet) {
    if (!seen.has(slug)) return `board universe is missing eligible slug "${slug}"`;
  }
  for (const slug of seen) {
    if (!expectedSet.has(slug)) {
      return `board contains slug "${slug}" outside the eligible pre-token universe`;
    }
  }

  return null;
}

/* ----------------------------- Main build ------------------------------- */

export function buildRadar(snapshot: Snapshot): {
  board: BoardRow[];
  radar: RadarPayload;
} {
  if (snapshot.protocols.length !== 758) {
    throw new Error(
      `expected 758 snapshot protocols; received ${snapshot.protocols.length}`,
    );
  }
  if (snapshot.watchlist.length !== 40) {
    throw new Error(
      `expected 40 watchlist slugs; received ${snapshot.watchlist.length}`,
    );
  }

  const protocolIndex = new Map<string, number>();
  snapshot.protocols.forEach((protocol, index) => {
    if (protocolIndex.has(protocol.slug)) {
      throw new Error(`duplicate protocol slug "${protocol.slug}"`);
    }
    protocolIndex.set(protocol.slug, index);
  });

  const watchlist = new Set(snapshot.watchlist);
  for (const slug of watchlist) {
    const index = protocolIndex.get(slug);
    if (index === undefined) {
      throw new Error(`watchlist slug "${slug}" is absent from protocols`);
    }
    const protocol = snapshot.protocols[index];
    if (hasRecordedTokenFields(protocol)) {
      throw new Error(`watchlist slug "${slug}" has token fields recorded`);
    }
    if (isWatchlistExcluded(protocol) !== null) {
      throw new Error(
        `watchlist slug "${slug}" violates the structural exclusion rules`,
      );
    }
    if (protocol.tvl_usd < snapshot.floor_usd) {
      throw new Error(`watchlist slug "${slug}" is below floor_usd`);
    }
  }

  const boardProtocols = expectedBoardProtocols(snapshot);
  if (boardProtocols.length < 100) {
    throw new Error(
      `eligible pre-token board has fewer than 100 rows: ${boardProtocols.length}`,
    );
  }
  for (const slug of watchlist) {
    if (!boardProtocols.some((protocol) => protocol.slug === slug)) {
      throw new Error(`watchlist slug "${slug}" is not in the eligible board`);
    }
  }

  const tokenRecordIndices: number[] = [];
  const peerIndices: number[] = [];
  const peerLabels = new Array<boolean>(snapshot.protocols.length).fill(false);
  const valueIndices: number[] = [];

  for (let index = 0; index < snapshot.protocols.length; index += 1) {
    const protocol = snapshot.protocols[index];
    if (hasRecordedTokenFields(protocol)) tokenRecordIndices.push(index);

    if (isWatchlistExcluded(protocol) === null) {
      peerIndices.push(index);
      peerLabels[index] = hasRecordedTokenFields(protocol);
    }

    if (
      protocol.mcap_usd !== null &&
      protocol.mcap_usd > 0 &&
      Number.isFinite(protocol.mcap_usd)
    ) {
      valueIndices.push(index);
    }
  }

  if (peerIndices.length < 20) {
    throw new Error("peer pool is too small to fit the propensity model");
  }
  if (valueIndices.length < 20) {
    throw new Error("positive market-cap training pool is too small");
  }

  const featureSet = makeFeatureSet(snapshot, peerIndices);
  const propensityValidation = runPropensityValidation(
    snapshot,
    featureSet.rows,
    peerIndices,
    peerLabels,
  );

  const fullClassifierSelection = selectClassifierLambda(
    featureSet.rows,
    peerLabels,
    peerIndices,
    5,
    424242,
  );
  const fullClassifier = fitLogistic(
    featureSet.rows,
    peerLabels,
    peerIndices,
    fullClassifierSelection.lambda,
  );

  const valueValidation = runValueValidation(
    snapshot.protocols,
    valueIndices,
  );
  const selectedValueKind = valueValidation.model_selection.kind;
  const fullValueModel = fitValueModel(
    snapshot.protocols,
    valueIndices,
    selectedValueKind,
  );
  const listedAtStress = runListedAtStressTest(snapshot, valueIndices);

  const bootstrap = bootstrapRankRanges(
    snapshot,
    featureSet.rows,
    peerLabels,
    peerIndices,
    valueIndices,
    boardProtocols,
    fullClassifierSelection.lambda,
    selectedValueKind,
  );

  const fullFitPropensity = new Array<number>(snapshot.protocols.length);
  for (let index = 0; index < snapshot.protocols.length; index += 1) {
    fullFitPropensity[index] = predictLogistic(
      fullClassifier,
      featureSet.rows,
      index,
    );
  }

  const valueRanks = new Map<string, number>();
  const valueSorted = [...boardProtocols].sort((a, b) =>
    predictConditionalCap(fullValueModel, b) -
      predictConditionalCap(fullValueModel, a) ||
    a.slug.localeCompare(b.slug));
  valueSorted.forEach((protocol, index) => {
    valueRanks.set(protocol.slug, index + 1);
  });

  const draftRows = boardProtocols.map((protocol) => {
    const index = protocolIndex.get(protocol.slug) as number;
    const oofPropensity =
      propensityValidation.oof_predictions[index] ??
      fullFitPropensity[index];
    const conditionalCap = predictConditionalCap(fullValueModel, protocol);
    const rawScore = Math.max(1e-12, conditionalCap * oofPropensity);
    const range = bootstrap.bySlug.get(protocol.slug) ?? {
      p10: 1,
      median: 1,
      p90: boardProtocols.length,
      draws: 0,
    };
    const farm = buildFarmPlan(protocol);
    const categorySupport =
      fullValueModel.categoryCounts[categoryKey(protocol)] ?? 0;
    const trackingAge = ageDays(protocol, snapshot.as_of);
    const logTvl = capLogTvl(protocol);
    const outsideValueTvlRange =
      logTvl < fullValueModel.minLogTvl ||
      logTvl > fullValueModel.maxLogTvl;

    return {
      protocol,
      index,
      rawScore,
      oofPropensity,
      fullFitPropensity: fullFitPropensity[index],
      conditionalCap,
      valueRank: valueRanks.get(protocol.slug) ?? boardProtocols.length,
      bootstrapRange: range,
      farm,
      categorySupport,
      outsideValueTvlRange,
      trackingAge,
    };
  }).sort((a, b) =>
    b.rawScore - a.rawScore ||
    a.protocol.slug.localeCompare(b.protocol.slug));

  let previousImplied = Number.MAX_SAFE_INTEGER;
  const board: BoardRow[] = [];

  for (let index = 0; index < draftRows.length; index += 1) {
    const draft = draftRows[index];
    const roundedRaw = Math.round(draft.rawScore);
    const boundedRaw = Math.max(
      1,
      Math.min(Number.MAX_SAFE_INTEGER - draftRows.length, roundedRaw),
    );
    const minimumForRemainingRows = draftRows.length - index;
    const implied = Math.max(
      minimumForRemainingRows,
      Math.min(boundedRaw, previousImplied - 1),
    );
    previousImplied = implied;

    const protocol = draft.protocol;
    const row: BoardRow = {
      rank: index + 1,
      slug: protocol.slug,
      name: protocol.name,
      category: protocol.category,
      chains: [...protocol.chains],
      tvl_usd: protocol.tvl_usd,
      change_7d: protocol.change_7d,
      mcap_usd: protocol.mcap_usd,
      listed_at: protocol.listed_at,
      gecko_id: protocol.gecko_id,
      symbol: protocol.symbol,
      token_status: "pre-token",
      age_days: draft.trackingAge,
      implied_value_usd: implied,
      board_source: watchlist.has(protocol.slug)
        ? "watchlist"
        : "eligible_pre_token",
      model: {
        score_definition:
          "conditional_cap_proxy_usd × cross_fitted_peer_record_propensity",
        peer_record_propensity: rounded(draft.oofPropensity, 6),
        full_fit_peer_record_propensity:
          rounded(draft.fullFitPropensity, 6),
        propensity_label:
          "Snapshot peer-record propensity; not a future launch probability.",
        conditional_cap_proxy_usd: rounded(draft.conditionalCap, 2),
        conditional_cap_model: selectedValueKind,
        value_rank: draft.valueRank,
        implied_value_raw_usd: rounded(draft.rawScore, 4),
        integer_order_adjustment_usd: rounded(
          implied - Math.round(draft.rawScore),
          0,
        ),
        bootstrap_rank_range: draft.bootstrapRange,
        value_support: {
          positive_mcap_training_rows: fullValueModel.trainCount,
          category_training_rows: draft.categorySupport,
          category_effect_used:
            selectedValueKind === "huber_category_curve" &&
            draft.categorySupport >= 5,
          tvl_outside_training_range: draft.outsideValueTvlRange,
          training_tvl_min_usd: rounded(
            Math.exp(fullValueModel.minLogTvl),
            2,
          ),
          training_tvl_max_usd: rounded(
            Math.exp(fullValueModel.maxLogTvl),
            2,
          ),
        },
        farm_economics: draft.farm.economics,
        interpretation:
          "Implied value is a ranking key formed from a conditional market-cap proxy and a cross-fitted peer-record propensity. It is not a price, a launch forecast, or an expected future market cap.",
      },
      farm_steps: draft.farm.steps,
    };
    board.push(row);
  }

  const accounting = buildAccounting(snapshot, board, peerIndices);
  const peerPositiveCount = peerIndices.filter(
    (index) => peerLabels[index],
  ).length;

  const auditRows: Record<string, unknown>[] = snapshot.protocols.map(
    (protocol, index) => {
      const recorded = hasRecordedTokenFields(protocol);
      const exclusion = recorded
        ? null
        : isWatchlistExcluded(protocol);
      const boardRow = board.find((row) => row.slug === protocol.slug);
      const peerPrediction =
        propensityValidation.oof_predictions[index];
      const valuePrediction =
        valueValidation.oof_predictions[index];

      let auditStatus: string;
      if (recorded) auditStatus = "token_fields_recorded";
      else if (exclusion !== null) auditStatus = "excluded_pre_token";
      else auditStatus = "ranked_pre_token";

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
        token_record_class: tokenRecordClass(protocol),
        primary_exclusion_reason: exclusion,
        audit_status: auditStatus,
        board_rank: boardRow?.rank ?? null,
        board_source: boardRow?.board_source ?? null,
        peer_record_oof_propensity:
          peerPrediction === null ? null : rounded(peerPrediction, 6),
        conditional_cap_oof_usd:
          valuePrediction === null ? null : rounded(valuePrediction, 2),
      };
    },
  );

  const valueMetrics = valueValidation.overall;
  const propensityMetrics = propensityValidation.overall;
  const title =
    `Token Radar v3 | ${snapshot.protocols.length} accounted, ` +
    `${board.length} ranked | nested peer-record AUC ` +
    `${displayNumber(propensityMetrics.auc ?? null)} / Brier ` +
    `${displayNumber(propensityMetrics.brier ?? null)} | value median factor ` +
    `x${displayNumber(
      valueMetrics.median_multiplicative_error ?? null,
      2,
    )}`;

  const farmAssumptions = {
    ...FARM_BASE_ASSUMPTIONS,
    note:
      "Illustrative, editable scenario inputs only. No reward program, eligibility, launch probability, gas cost, or reward pool is asserted to exist for any protocol.",
    calculation:
      "Expected reward = assumed pool × unlock fraction ÷ eligible wallets × eligibility probability × scenario launch probability. Costs include assumed transaction costs, labor value, capital opportunity cost, and a capital-risk reserve.",
  };

  const evidence: Record<string, unknown> = {
    snapshot_integrity: {
      source: snapshot.source,
      as_of: snapshot.as_of,
      snapshot_protocols: snapshot.protocols.length,
      watchlist_slugs: snapshot.watchlist.length,
      board_rows: board.length,
      accounting_complete:
        accounting.accounted_protocols === snapshot.protocols.length,
      audit_rows: auditRows.length,
    },
    peer_record_validation: {
      label:
        "Any non-null mcap_usd, gecko_id, or symbol in the snapshot.",
      interpretation:
        "Cross-sectional peer-record propensity only; the snapshot cannot identify a future 12-month launch probability.",
      peer_pool_n: peerIndices.length,
      positive_record_rows: peerPositiveCount,
      negative_record_rows: peerIndices.length - peerPositiveCount,
      feature_names: featureSet.names,
      top_category_indicators: featureSet.topCategories,
      top_chain_indicators: featureSet.topChains,
      model:
        "L2-regularized logistic regression; fold-specific standardization; inner-fold Brier selection across three fixed penalties.",
      outer_validation: {
        folds_per_seed: 5,
        seeds: [...CLASSIFIER_SEEDS],
        repeated_oof_predictions: 2,
        metrics: propensityMetrics,
        constant_training_prevalence_baseline:
          propensityValidation.baseline,
        by_seed: propensityValidation.by_seed,
      },
      full_pool_model_selection:
        propensityValidation.lambda_selection,
      full_pool_selected_lambda:
        fullClassifierSelection.lambda,
      full_pool_fit: {
        iterations: fullClassifier.iterations,
        converged: fullClassifier.converged,
        fitted_rows: peerIndices.length,
      },
      fold_selections: propensityValidation.fold_selections,
    },
    conditional_cap_validation: {
      outcome:
        "Positive mcap_usd records; fitting and validation use snapshot TVL and category fields.",
      training_rows: valueIndices.length,
      model_candidates: [
        {
          kind: "median_ratio",
          description:
            "Median of log(mcap / TVL), applied as a constant size ratio.",
        },
        {
          kind: "huber_size_curve",
          description:
            "Huber regression of log market cap on log TVL.",
        },
        {
          kind: "huber_category_curve",
          description:
            "Huber log-log size curve plus category effects with ridge shrinkage; category effects require at least five training rows.",
        },
      ],
      selection:
        "Nested outer five-fold evaluation repeated with two fixed seeds; inner three-fold selection minimizes mean absolute log error.",
      outer_validation: {
        folds_per_seed: 5,
        seeds: [...VALUE_SEEDS],
        repeated_oof_predictions: 2,
        metrics: valueMetrics,
        by_seed: valueValidation.by_seed,
      },
      full_pool_inner_selection: valueValidation.model_selection,
      full_pool_selected_model: selectedValueKind,
      full_pool_fit: {
        training_rows: fullValueModel.trainCount,
        log_tvl_min: rounded(fullValueModel.minLogTvl),
        log_tvl_max: rounded(fullValueModel.maxLogTvl),
        category_effect_terms: fullValueModel.categoryTerms,
        coefficients: fullValueModel.beta.map((value) => rounded(value, 6)),
        coefficient_layout:
          selectedValueKind === "median_ratio"
            ? ["median_log_mcap_to_tvl"]
            : [
                "intercept_at_median_training_log_tvl",
                "log_tvl_slope",
                ...fullValueModel.categoryTerms.map(
                  (category) => `shrunk_category_effect:${category}`,
                ),
              ],
        iterations: fullValueModel.iterations,
      },
      listed_at_order_stress_test: listedAtStress,
      fold_selections: valueValidation.fold_selections,
      caveat:
        "All target market caps are from the same snapshot. The listed_at-order splits are a pressure test using tracker dates, not historical backtests.",
    },
    rank_uncertainty: bootstrap.summary,
    farm_scenario: {
      assumptions: farmAssumptions,
      verdict_definition:
        "NO EDGE when scenario expected net is non-positive; WATCH when positive but below the stated hourly hurdle; otherwise POSITIVE SCENARIO. Scenario outputs are not reward forecasts.",
    },
    validation_reproducibility: {
      deterministic: true,
      random_seeds: {
        peer_record_outer: [...CLASSIFIER_SEEDS],
        value_outer: [...VALUE_SEEDS],
        bootstrap: BOOTSTRAP_SEED,
        full_pool_classifier_selection: 424242,
        full_pool_value_selection: 515151,
      },
      runtime_computed_from_snapshot: true,
      external_data_or_network_calls: false,
    },
  };

  const radar: RadarPayload = {
    schema_version: "token-radar-v3",
    title,
    subtitle:
      "A reproducible offline ranking of protocols whose snapshot records no token fields. Implied value is a research-priority proxy, not a price or a launch prediction.",
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    evidence,
    accounting,
    farm_assumptions: farmAssumptions,
    methodology: [
      "The board universe is every pre-token protocol that passes the stated structural exclusions, plus the supplied 40-row watchlist; the floor is not applied to non-watchlist eligible rows.",
      "A protocol is treated as having token fields recorded if any of mcap_usd, gecko_id, or symbol is non-null. That is a snapshot-record label, not proof of token issuance or future issuance.",
      "The peer pool applies the structural exclusions to all protocols, whether token fields are recorded or not. The fitted propensity is evaluated with nested, repeated out-of-fold predictions.",
      "The conditional cap proxy is fitted only to positive recorded mcap_usd rows. Nested outer validation reports median multiplicative error, two-times coverage, and ratio bias.",
      "The board score is the conditional cap proxy multiplied by the cross-fitted peer-record propensity. Integer adjustments only preserve strict descending board order where rounded scores collide.",
      "Bootstrap rank ranges come from 128 deterministic coupled full-snapshot resamples and are conditional refit ranges, not forecasts or confidence intervals for future ranks.",
      "Farm costs, eligibility, launch chance, unlock, reward-pool size, and participant count are explicit scenario assumptions. The snapshot does not establish that a reward or launch will occur.",
      "The listed_at stress test orders tracker dates but uses same-snapshot outcomes; it must not be read as a historical backtest.",
      "Rows and audit entries preserve snapshot values. Missing token fields mean only that this snapshot records no token fields.",
    ],
    rows: board,
    audit_rows: auditRows,
  };

  return { board, radar };
}

/* ------------------------- Accounting ledger --------------------------- */

function buildAccounting(
  snapshot: Snapshot,
  board: BoardRow[],
  peerIndices: number[],
): Record<string, unknown> {
  const watchlist = new Set(snapshot.watchlist);
  const excluded: Record<string, number> = {
    excluded_category: 0,
    version_suffix: 0,
    wrapped_or_staked_name: 0,
    exchange_name_prefix: 0,
  };

  let mcapFieldRecorded = 0;
  let otherTokenFieldsWithoutMcap = 0;
  let recordsNoTokenFields = 0;
  let watchlistRanked = 0;
  let otherEligibleRanked = 0;
  let belowFloorRanked = 0;
  let atOrAboveFloorRanked = 0;

  for (const protocol of snapshot.protocols) {
    if (hasRecordedTokenFields(protocol)) {
      if (protocol.mcap_usd === null) otherTokenFieldsWithoutMcap += 1;
      else mcapFieldRecorded += 1;
      continue;
    }

    recordsNoTokenFields += 1;
    const reason = isWatchlistExcluded(protocol);
    if (reason !== null) excluded[reason] += 1;
  }

  for (const row of board) {
    if (watchlist.has(row.slug)) watchlistRanked += 1;
    else otherEligibleRanked += 1;

    if (row.tvl_usd < snapshot.floor_usd) belowFloorRanked += 1;
    else atOrAboveFloorRanked += 1;
  }

  const excludedTotal = Object.values(excluded)
    .reduce((sum, count) => sum + count, 0);
  const accounted = mcapFieldRecorded +
    otherTokenFieldsWithoutMcap +
    excludedTotal +
    board.length;

  return {
    accounted_protocols: accounted,
    snapshot_protocols: snapshot.protocols.length,
    complete: accounted === snapshot.protocols.length,
    token_records: {
      any_token_field_recorded:
        mcapFieldRecorded + otherTokenFieldsWithoutMcap,
      mcap_field_recorded: mcapFieldRecorded,
      other_token_fields_without_mcap: otherTokenFieldsWithoutMcap,
    },
    records_no_token_fields: recordsNoTokenFields,
    pre_token_primary_exclusion_counts: excluded,
    pre_token_primary_excluded_total: excludedTotal,
    ranked: {
      total: board.length,
      watchlist: watchlistRanked,
      other_structurally_eligible_pre_token: otherEligibleRanked,
      at_or_above_floor: atOrAboveFloorRanked,
      below_floor: belowFloorRanked,
      floor_applies_to: "supplied watchlist membership only",
    },
    peer_pool: {
      total: peerIndices.length,
      token_fields_recorded: peerIndices.filter((index) =>
        hasRecordedTokenFields(snapshot.protocols[index])).length,
      records_no_token_fields: peerIndices.filter((index) =>
        !hasRecordedTokenFields(snapshot.protocols[index])).length,
      structural_exclusions_applied_to_both_labels: true,
    },
    accounting_note:
      "The categories are mutually exclusive: token fields recorded; otherwise the first structural exclusion; otherwise ranked. 'Records no token fields' describes this snapshot only.",
  };
}

/* ----------------------------- Data export ----------------------------- */

/**
 * Keep the browser contract simple and deterministic.
 */
export function dataScript(radar: RadarPayload): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
