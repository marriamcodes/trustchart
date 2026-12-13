// Range stats: what happened between two times. Pure math, no browser code.

import type { Candle } from '../core/types';
import { findGaps } from '../core/store';

export interface RangeStats {
  from: number;
  to: number;
  candles: number;
  returnPct: number;
  high: number;
  low: number;
  maxDrawdownPct: number;
  volatilityPct: number; // std dev of per-candle log returns, in %
  volume: number;
  missingCandles: number;
}

export function rangeStats(candles: readonly Candle[], from: number, to: number, tf: number): RangeStats | null {
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  const sel = candles.filter((c) => c.time >= lo && c.time <= hi);
  if (sel.length < 2) return null;

  let high = -Infinity;
  let low = Infinity;
  let volume = 0;
  let peak = sel[0].open;
  let maxDd = 0;
  const rets: number[] = [];
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i];
    high = Math.max(high, c.high);
    low = Math.min(low, c.low);
    volume += c.volume;
    peak = Math.max(peak, c.high);
    maxDd = Math.max(maxDd, (peak - c.low) / peak);
    if (i > 0) rets.push(Math.log(c.close / sel[i - 1].close));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1));
  const missing = findGaps(sel, tf).reduce((n, g) => n + (g.to - g.from) / tf + 1, 0);

  return {
    from: sel[0].time,
    to: sel[sel.length - 1].time,
    candles: sel.length,
    returnPct: (sel[sel.length - 1].close / sel[0].open - 1) * 100,
    high,
    low,
    maxDrawdownPct: maxDd * 100,
    volatilityPct: sd * 100,
    volume,
    missingCandles: missing,
  };
}
