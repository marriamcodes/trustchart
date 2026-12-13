// Roll 1-minute candles up into bigger timeframes (a GROUP BY on time buckets).
// Because every timeframe is derived from the same 1m data, 5m/15m/1h can
// never disagree with each other, and switching timeframe needs no network call.

import type { Candle } from './types';
import { bucketOf } from './store';

export function aggregate(base: readonly Candle[], tf: number): Candle[] {
  if (tf <= 60) return base as Candle[];
  const out: Candle[] = [];
  let cur: Candle | undefined;
  for (const c of base) {
    const time = bucketOf(c.time, tf);
    if (!cur || cur.time !== time) {
      cur = {
        time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        ticks: c.ticks,
        source: c.source,
        openTs: c.openTs,
        closeTs: c.closeTs,
      };
      out.push(cur);
    } else {
      cur.high = Math.max(cur.high, c.high);
      cur.low = Math.min(cur.low, c.low);
      cur.close = c.close;
      cur.closeTs = c.closeTs;
      cur.volume += c.volume;
      cur.ticks += c.ticks;
      if (c.source === 'live') cur.source = 'live';
    }
  }
  return out;
}

/** Caches the aggregated series per timeframe; recomputes only when the store version moves. */
export class AggregateCache {
  private cache = new Map<number, { version: number; candles: Candle[] }>();

  get(base: readonly Candle[], version: number, tf: number): Candle[] {
    const hit = this.cache.get(tf);
    if (hit && hit.version === version) return hit.candles;
    const candles = aggregate(base, tf);
    this.cache.set(tf, { version, candles });
    return candles;
  }

  clear(): void {
    this.cache.clear();
  }
}
