// CandleStore: turns raw ticks into 1-minute candles and keeps them correct
// whatever order ticks arrive in. Pure TypeScript, no browser code.
//
// Update rules (each one is counted for the Data Trust Layer):
//  1. Invalid tick (NaN, <= 0, wrong symbol)          -> dropped, counted
//  2. Exact duplicate (same timestamp and price)       -> dropped, counted
//     Safe for OHLC: an identical tick can't change open/high/low/close.
//  3. Tick older than the first loaded candle          -> dropped, counted
//  4. Tick for an older candle already in memory       -> that candle is updated, counted as "late fixed"
//  5. Open/close use the tick timestamps, not arrival order, so a shuffled
//     stream produces exactly the same candles as an ordered one.
//  6. Missing minutes are never invented. They are reported by gaps().

import type { Candle, CandleInput, Gap, HygieneStats, Tick } from './types';

const BASE_TF = 60; // the store always holds 1-minute candles
const DEDUPE_MEMORY = 5000; // how many recent tick keys we remember

export const bucketOf = (ts: number, tf: number): number => Math.floor(ts / tf) * tf;

export function emptyStats(): HygieneStats {
  return {
    ticksAccepted: 0,
    duplicatesDropped: 0,
    lateTicksFixed: 0,
    tooOldDropped: 0,
    invalidDropped: 0,
    backfilledCandles: 0,
    reconnects: 0,
  };
}

export class CandleStore {
  private candles: Candle[] = [];
  private seen = new Set<string>();
  private seenOrder: string[] = [];
  private lastDayVolume: number | undefined;
  private reconnectTimes: number[] = [];
  /** Start of loaded REST history. Ticks before it are dropped: we can't place them honestly. */
  private historyStart: number | undefined;
  private newestTs = -Infinity;
  readonly stats: HygieneStats = emptyStats();
  /** Increments on every change. Renderers redraw only when this moves. */
  version = 0;

  constructor(public symbol = '') {}

  /** Replace everything with REST history. Unsorted or duplicated input is cleaned. */
  setHistory(input: CandleInput[]): void {
    this.candles = [];
    this.resetDedupe();
    Object.assign(this.stats, emptyStats());
    this.reconnectTimes = [];
    this.lastDayVolume = undefined;
    this.newestTs = -Infinity;
    for (const c of input) this.insertCandle(c, 'history');
    this.historyStart = this.candles[0]?.time;
    this.version++;
  }

  /**
   * Backfill after a reconnect.
   * - Missing buckets are always added.
   * - From `authoritativeFrom` onwards, completed candles are REPLACED by the REST
   *   version: ticks were lost during the outage, so the live-built candle is incomplete.
   * - The newest (still forming) candle only has its high/low extended, so live ticks keep flowing.
   */
  mergeHistory(input: CandleInput[], opts: { authoritativeFrom?: number } = {}): number {
    let changed = 0;
    const lastTime = this.lastTime();
    for (const c of input) {
      const time = bucketOf(c.time, BASE_TF);
      const idx = this.indexOf(time);
      if (idx < 0) {
        if (this.insertCandle(c, 'backfill', true)) changed++;
      } else if (opts.authoritativeFrom !== undefined && time >= bucketOf(opts.authoritativeFrom, BASE_TF)) {
        const cur = this.candles[idx];
        if (time === lastTime) {
          cur.high = Math.max(cur.high, c.high);
          cur.low = Math.min(cur.low, c.low);
        } else {
          this.candles.splice(idx, 1);
          this.insertCandle(c, 'backfill');
          changed++;
        }
      }
    }
    this.stats.backfilledCandles += changed;
    if (changed) this.version++;
    return changed;
  }

  /** Returns what happened to the tick, useful for tests and logs. */
  pushTick(t: Tick): 'accepted' | 'late' | 'duplicate' | 'too-old' | 'invalid' {
    if (
      !t ||
      !Number.isFinite(t.price) ||
      t.price <= 0 ||
      !Number.isFinite(t.timestamp) ||
      (this.symbol && t.symbol && t.symbol !== this.symbol)
    ) {
      this.stats.invalidDropped++;
      return 'invalid';
    }

    const key = `${t.timestamp}|${t.price}`;
    if (this.seen.has(key)) {
      this.stats.duplicatesDropped++;
      return 'duplicate';
    }
    this.remember(key);

    const time = bucketOf(t.timestamp, BASE_TF);
    if (this.historyStart !== undefined && time < this.historyStart) {
      this.stats.tooOldDropped++;
      return 'too-old';
    }

    const volumeDelta = this.volumeDelta(t.dayVolume);
    const idx = this.indexOf(time);
    let result: 'accepted' | 'late' = t.timestamp < this.newestTs ? 'late' : 'accepted';
    if (t.timestamp > this.newestTs) this.newestTs = t.timestamp;

    if (idx >= 0) {
      const c = this.candles[idx];
      if (c.source === 'history' && c.ticks === 0) {
        // REST already gave us this bucket; a live tick only extends it.
        c.high = Math.max(c.high, t.price);
        c.low = Math.min(c.low, t.price);
        if (t.timestamp >= c.closeTs) {
          c.close = t.price;
          c.closeTs = t.timestamp;
        }
      } else {
        c.high = Math.max(c.high, t.price);
        c.low = Math.min(c.low, t.price);
        if (t.timestamp < c.openTs) {
          c.open = t.price;
          c.openTs = t.timestamp;
        }
        if (t.timestamp >= c.closeTs) {
          c.close = t.price;
          c.closeTs = t.timestamp;
        }
      }
      c.ticks++;
      c.volume += volumeDelta;
    } else {
      const c: Candle = {
        time,
        open: t.price,
        high: t.price,
        low: t.price,
        close: t.price,
        volume: volumeDelta,
        ticks: 1,
        source: 'live',
        openTs: t.timestamp,
        closeTs: t.timestamp,
      };
      this.candles.splice(this.insertIndex(time), 0, c);
    }

    this.stats.ticksAccepted++;
    if (result === 'late') this.stats.lateTicksFixed++;
    this.version++;
    return result;
  }

  markReconnect(time: number): void {
    this.reconnectTimes.push(time);
    this.stats.reconnects++;
    this.version++;
  }

  /** Read-only view of the 1-minute candles. Do not mutate. */
  all(): readonly Candle[] {
    return this.candles;
  }

  reconnects(): readonly number[] {
    return this.reconnectTimes;
  }

  lastTime(): number | undefined {
    return this.candles[this.candles.length - 1]?.time;
  }

  lastTickTime(): number | undefined {
    const c = this.candles[this.candles.length - 1];
    return c ? c.closeTs : undefined;
  }

  clear(): void {
    this.candles = [];
    this.historyStart = undefined;
    this.newestTs = -Infinity;
    this.resetDedupe();
    this.reconnectTimes = [];
    this.version++;
  }

  // ---- internals --------------------------------------------------------

  private insertCandle(c: CandleInput, source: 'history' | 'backfill', onlyIfMissing = false): boolean {
    if (![c.time, c.open, c.high, c.low, c.close].every(Number.isFinite)) return false;
    const time = bucketOf(c.time, BASE_TF);
    const idx = this.indexOf(time);
    if (idx >= 0) {
      if (onlyIfMissing) return false;
      this.candles.splice(idx, 1); // duplicate in history input: last one wins
    }
    const candle: Candle = {
      time,
      open: c.open,
      high: Math.max(c.high, c.open, c.close),
      low: Math.min(c.low, c.open, c.close),
      close: c.close,
      volume: c.volume ?? 0,
      ticks: 0,
      source,
      openTs: time,
      closeTs: time,
    };
    this.candles.splice(this.insertIndex(time), 0, candle);
    return true;
  }

  private volumeDelta(dayVolume?: number): number {
    if (dayVolume === undefined || !Number.isFinite(dayVolume)) return 0;
    const prev = this.lastDayVolume;
    this.lastDayVolume = prev === undefined ? dayVolume : Math.max(prev, dayVolume);
    if (prev === undefined || dayVolume < prev) return 0; // first tick, new day, or late tick
    return dayVolume - prev;
  }

  private remember(key: string): void {
    this.seen.add(key);
    this.seenOrder.push(key);
    if (this.seenOrder.length > DEDUPE_MEMORY) {
      const old = this.seenOrder.shift()!;
      this.seen.delete(old);
    }
  }

  private resetDedupe(): void {
    this.seen.clear();
    this.seenOrder = [];
  }

  /** Binary search: index of the candle with this time, or -1. */
  indexOf(time: number): number {
    let lo = 0;
    let hi = this.candles.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const t = this.candles[mid].time;
      if (t === time) return mid;
      if (t < time) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  /** First index whose time is greater than `time`. */
  private insertIndex(time: number): number {
    let lo = 0;
    let hi = this.candles.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.candles[mid].time <= time) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}

/** Missing buckets between consecutive candles, for any timeframe. */
export function findGaps(candles: readonly { time: number }[], tf: number): Gap[] {
  const gaps: Gap[] = [];
  for (let i = 1; i < candles.length; i++) {
    const expected = candles[i - 1].time + tf;
    if (candles[i].time > expected) gaps.push({ from: expected, to: candles[i].time - tf });
  }
  return gaps;
}
