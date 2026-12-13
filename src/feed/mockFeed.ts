// Mock feed: a random-walk price stream with buttons to inject every fault the
// judges will try. Behaves like Twelve Data: integer-second timestamps, price ticks only.

import type { CandleInput, Tick } from '../core/types';
import type { Feed, FeedHandlers } from './types';
import { mulberry32 } from '../analytics/montecarlo';

export class MockFeed implements Feed {
  private timer: ReturnType<typeof setInterval> | undefined;
  private outage: ReturnType<typeof setTimeout> | undefined;
  private offset = 0; // simulated clock shift, used by "skip minutes"
  private price: number;
  private rand: () => number;
  private last: Tick | undefined;
  private held: Tick[] | null = null;
  private hidden: Tick[] = []; // ticks the "server" produced while we were disconnected
  private offline = false;
  private running = false;

  constructor(
    private h: FeedHandlers,
    private symbol = 'BTC/USD',
    startPrice = 98_000,
    private intervalMs = 1000,
    seed = 7,
  ) {
    this.price = startPrice;
    this.rand = mulberry32(seed);
  }

  now(): number {
    return Date.now() / 1000 + this.offset;
  }

  async history(_symbol: string, minutes: number): Promise<CandleInput[]> {
    // Walk backwards from the current price so history joins the live stream seamlessly.
    const end = Math.floor(this.now() / 60) * 60 - 60;
    const out: CandleInput[] = [];
    let close = this.price;
    for (let i = 0; i < minutes; i++) {
      const vol = 0.0012 * (1 + 0.8 * Math.sin(i / 90));
      const open = close / Math.exp(this.gauss() * vol);
      const hi = Math.max(open, close) * (1 + Math.abs(this.gauss()) * vol * 0.6);
      const lo = Math.min(open, close) * (1 - Math.abs(this.gauss()) * vol * 0.6);
      const volume = Math.round(8 + 30 * Math.abs(this.gauss()) * (1 + Math.abs(Math.log(close / open)) * 400));
      out.push({ time: end - i * 60, open, high: hi, low: lo, close, volume });
      close = open;
    }
    return out.reverse();
  }

  async backfill(_symbol: string, fromSec: number): Promise<CandleInput[]> {
    // Build 1m candles from the ticks the server saw during the outage.
    const byMin = new Map<number, CandleInput>();
    for (const t of this.hidden.filter((x) => x.timestamp >= Math.floor(fromSec / 60) * 60)) {
      const m = Math.floor(t.timestamp / 60) * 60;
      const c = byMin.get(m);
      if (!c) byMin.set(m, { time: m, open: t.price, high: t.price, low: t.price, close: t.price, volume: 20 });
      else {
        c.high = Math.max(c.high, t.price);
        c.low = Math.min(c.low, t.price);
        c.close = t.price;
      }
    }
    await new Promise((r) => setTimeout(r, 300)); // pretend network latency
    return [...byMin.values()].sort((a, b) => a.time - b.time);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.h.onStatus('live');
    this.timer = setInterval(() => this.step(), this.intervalMs);
  }

  stop(): void {
    this.running = false;
    clearInterval(this.timer);
    clearTimeout(this.outage);
    this.timer = this.outage = undefined;
    this.h.onStatus('offline');
  }

  // ---- fault injection ---------------------------------------------------

  /** Connection drops for `seconds`, then comes back and asks for a backfill. */
  dropConnection(seconds = 75): void {
    if (this.offline) return;
    this.offline = true;
    this.hidden = [];
    const lastSeen = this.last?.timestamp;
    this.h.onStatus('reconnecting', `connection lost, retrying (${seconds}s)`);
    this.outage = setTimeout(() => {
      this.offline = false;
      this.h.onStatus('live');
      this.h.onReconnect(lastSeen);
    }, seconds * 1000);
  }

  /** Re-send the last tick several times. */
  sendDuplicates(n = 5): void {
    if (!this.last) return;
    for (let i = 0; i < n; i++) this.h.onTick({ ...this.last });
  }

  /** Hold the next `n` ticks, then deliver them in reverse order. */
  shuffleNext(n = 8): void {
    this.held = [];
    this.heldTarget = n;
  }
  private heldTarget = 0;
  private dayVolume = 50_000;

  /** The source itself has no data for `minutes` (not recoverable by backfill). */
  skipMinutes(minutes = 5): void {
    this.offset += minutes * 60;
  }

  /** 50 ticks in the same instant: the chart must redraw once, not 50 times. */
  burst(n = 50): void {
    for (let i = 0; i < n; i++) this.emit(this.nextTick());
  }

  /** Garbage the chart must reject: NaN price, wrong symbol, negative price. */
  sendBadTicks(): void {
    const ts = Math.floor(this.now());
    this.h.onTick({ symbol: this.symbol, price: NaN, timestamp: ts });
    this.h.onTick({ symbol: 'ETH/USD', price: 3000, timestamp: ts });
    this.h.onTick({ symbol: this.symbol, price: -5, timestamp: ts });
  }

  // ---- internals -----------------------------------------------------------

  private step(): void {
    const t = this.nextTick();
    if (this.offline) {
      this.hidden.push(t);
      return;
    }
    if (this.held) {
      this.held.push(t);
      if (this.held.length >= this.heldTarget) {
        const batch = this.held.reverse();
        this.held = null;
        batch.forEach((x) => this.emit(x));
      }
      return;
    }
    this.emit(t);
  }

  private emit(t: Tick): void {
    this.last = t;
    this.h.onTick(t);
  }

  private nextTick(): Tick {
    this.price *= Math.exp(this.gauss() * 0.00035);
    this.dayVolume += Math.round(Math.abs(this.gauss()) * 0.6 * 100) / 100;
    return {
      symbol: this.symbol,
      price: Math.round(this.price * 100) / 100,
      timestamp: Math.floor(this.now()),
      dayVolume: this.dayVolume,
    };
  }

  private gauss(): number {
    let u = 0;
    while (u === 0) u = this.rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.rand());
  }
}
