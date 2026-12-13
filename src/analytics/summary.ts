// Market summary for the header strip: price, 24h change/range, and a plain-language
// volatility level. Pure math, no browser code. Always computed from 1-minute candles,
// so it doesn't change when the user switches timeframe.

import type { Candle } from '../core/types';

export type VolatilityLevel = 'Calm' | 'Normal' | 'Elevated';

export interface MarketSummary {
  last: number;
  /** Change vs the first candle in the window, in %. */
  changePct: number;
  high: number;
  low: number;
  /** Hours actually covered by the window (24 or less if history is shorter). */
  windowHours: number;
  /** Recent volatility (last 30 one-minute candles) divided by the window's volatility. */
  volatilityRatio: number | null;
  volatility: VolatilityLevel | null;
}

const DAY = 86_400;

export function marketSummary(base: readonly Candle[], recentCandles = 30): MarketSummary | null {
  if (base.length < 2) return null;
  const last = base[base.length - 1];
  const from = last.time - DAY + 60;
  let i = base.length - 1;
  while (i > 0 && base[i - 1].time >= from) i--;
  const win = base.slice(i);

  let high = -Infinity;
  let low = Infinity;
  for (const c of win) {
    if (c.high > high) high = c.high;
    if (c.low < low) low = c.low;
  }

  const sd = (cs: readonly Candle[]) => {
    const r: number[] = [];
    for (let k = 1; k < cs.length; k++) r.push(Math.log(cs[k].close / cs[k - 1].close));
    if (r.length < 2) return NaN;
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    return Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1));
  };

  let ratio: number | null = null;
  let level: VolatilityLevel | null = null;
  if (win.length >= recentCandles * 3) {
    const recent = sd(win.slice(-recentCandles - 1));
    const baseline = sd(win);
    if (baseline > 0 && Number.isFinite(recent)) {
      ratio = recent / baseline;
      level = ratio < 0.75 ? 'Calm' : ratio > 1.35 ? 'Elevated' : 'Normal';
    }
  }

  return {
    last: last.close,
    changePct: (last.close / win[0].open - 1) * 100,
    high,
    low,
    windowHours: Math.round((last.time - win[0].time + 60) / 3600),
    volatilityRatio: ratio,
    volatility: level,
  };
}
