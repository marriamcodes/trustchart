// Uncertainty cone: Monte Carlo simulation of the next N candles.
// Pure math, no browser code.
//
// Method: log returns of recent closes -> mean (drift) and standard deviation
// (volatility) -> `paths` random walks of `steps` candles -> percentiles per step.
// A seeded random generator makes the cone identical on every redraw, so it
// never shimmers; it is recomputed only when a new candle starts.
//
// This is a statistical illustration of recent volatility, not a forecast.

export interface ConeStep {
  step: number; // 1..steps candles ahead
  p05: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
}

export interface Cone {
  startPrice: number;
  steps: ConeStep[];
  sigma: number; // per-candle volatility of log returns
  sampleSize: number;
}

export function simulateCone(
  closes: readonly number[],
  opts: { steps?: number; paths?: number; lookback?: number; seed?: number } = {},
): Cone | null {
  const steps = opts.steps ?? 20;
  const paths = opts.paths ?? 500;
  const lookback = opts.lookback ?? 100;
  const recent = closes.slice(-lookback - 1);
  if (recent.length < 20) return null; // too little data to say anything honest

  const rets: number[] = [];
  for (let i = 1; i < recent.length; i++) {
    if (recent[i] > 0 && recent[i - 1] > 0) rets.push(Math.log(recent[i] / recent[i - 1]));
  }
  if (rets.length < 10) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  const sigma = Math.sqrt(variance);
  // Drift is noisy over 100 candles; we keep it but it is usually tiny.
  const drift = mean - variance / 2;

  const rand = mulberry32(opts.seed ?? 1);
  const startPrice = recent[recent.length - 1];
  // values[step][path]
  const values: Float64Array[] = Array.from({ length: steps }, () => new Float64Array(paths));
  for (let p = 0; p < paths; p++) {
    let logP = Math.log(startPrice);
    for (let s = 0; s < steps; s++) {
      logP += drift + sigma * gaussian(rand);
      values[s][p] = Math.exp(logP);
    }
  }

  const out: ConeStep[] = values.map((v, i) => {
    v.sort();
    return {
      step: i + 1,
      p05: quantile(v, 0.05),
      p25: quantile(v, 0.25),
      p50: quantile(v, 0.5),
      p75: quantile(v, 0.75),
      p95: quantile(v, 0.95),
    };
  });
  return { startPrice, steps: out, sigma, sampleSize: rets.length };
}

function quantile(sorted: Float64Array, q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Small, fast, seeded PRNG (deterministic across platforms; easy to port to Dart). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand: () => number): number {
  // Box-Muller
  let u = 0;
  while (u === 0) u = rand();
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
