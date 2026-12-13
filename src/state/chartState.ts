// ChartState: everything the chart "knows" right now, and the function that
// turns it into a Frame (a plain description of what to draw).
// No browser code: a Flutter CustomPainter could draw the same Frame.

import { CandleStore, findGaps } from '../core/store';
import { AggregateCache } from '../core/aggregate';
import type { Candle, FeedStatus, Gap, HygieneStats } from '../core/types';
import { TimeScale, timeTicks } from '../scale/timeScale';
import { PriceScale } from '../scale/priceScale';
import { simulateCone, type Cone } from '../analytics/montecarlo';
import { rangeStats, type RangeStats } from '../analytics/rangeStats';

export interface Layout {
  width: number;
  height: number;
  plotW: number; // width left of the price axis
  priceTop: number;
  priceH: number;
  volTop: number;
  volH: number;
  timeAxisTop: number;
  axisW: number;
}

export function computeLayout(width: number, height: number): Layout {
  const axisW = 76; // fixed width: the plot never shifts when price labels change length
  const timeAxisH = 26;
  const plotW = Math.max(1, width - axisW);
  const usable = Math.max(1, height - timeAxisH);
  const volH = Math.round(usable * 0.16);
  const priceTop = 8;
  const priceH = Math.max(1, usable - volH - priceTop - 6);
  return {
    width,
    height,
    plotW,
    priceTop,
    priceH,
    volTop: priceTop + priceH + 6,
    volH,
    timeAxisTop: usable,
    axisW,
  };
}

export interface Frame {
  layout: Layout;
  tf: number;
  candles: Candle[]; // visible only
  gaps: Gap[]; // visible only
  reconnects: number[]; // visible only
  time: TimeScale;
  price: PriceScale;
  priceTicks: number[];
  timeTicks: number[];
  maxVolume: number;
  volumeIsTicks: boolean;
  last?: Candle;
  cone: (Cone & { anchorTime: number }) | null;
  trust: {
    show: boolean;
    status: FeedStatus;
    staleSeconds: number; // 0 when fresh
    sinceTick: number; // whole seconds since the last tick arrived (-1 = none yet)
    stats: HygieneStats;
    gapsInView: number;
    missingInView: number;
    /** Share of expected candles in view that actually exist, 0..100. */
    completenessPct: number;
  };
  /** Seconds until the current candle closes (shown under the last price), or null. */
  countdown: number | null;
  empty: boolean;
}

export interface OverlayFrame {
  layout: Layout;
  crosshair: { x: number; y: number; time: number; price: number; candle?: Candle; inGap: boolean; coneStep?: Cone['steps'][number] } | null;
  selection: { x0: number; x1: number; stats: RangeStats | null } | null;
  tf: number;
  decimalsRef: number;
}

export class ChartState {
  readonly store: CandleStore;
  private agg = new AggregateCache();
  readonly time: TimeScale;
  readonly price = new PriceScale();
  layout: Layout = computeLayout(800, 500);
  showCone = true;
  showTrust = true;
  staleAfter = 10;
  feedStatus: FeedStatus = 'offline';
  /** Wall-clock second when the last tick arrived (not the tick's own timestamp). */
  lastArrival = 0;
  crosshair: { x: number; y: number } | null = null;
  selection: { t0: number; t1: number } | null = null;
  private coneKey = '';
  private coneValue: Frame['cone'] = null;

  constructor(symbol: string, tf: number) {
    this.store = new CandleStore(symbol);
    this.time = new TimeScale(800, tf);
  }

  get tf(): number {
    return this.time.tf;
  }

  candles(): Candle[] {
    return this.agg.get(this.store.all(), this.store.version, this.tf);
  }

  lastTime(): number | undefined {
    const c = this.candles();
    return c[c.length - 1]?.time;
  }

  setSize(width: number, height: number): void {
    this.layout = computeLayout(width, height);
    this.time.setWidth(this.layout.plotW);
    this.price.top = this.layout.priceTop;
    this.price.height = this.layout.priceH;
  }

  /** Index range of candles inside [from, to] (binary search, O(log n)). */
  private slice(all: Candle[], from: number, to: number): Candle[] {
    const lower = (t: number) => {
      let lo = 0;
      let hi = all.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (all[m].time < t) lo = m + 1;
        else hi = m;
      }
      return lo;
    };
    return all.slice(lower(from), lower(to + 1));
  }

  private computeCone(all: Candle[]): Frame['cone'] {
    if (!this.showCone || all.length < 22) return null;
    const lastCompleted = all[all.length - 2];
    const key = `${this.tf}:${lastCompleted.time}:${all.length}`;
    if (key !== this.coneKey) {
      this.coneKey = key;
      const closes = all.slice(0, -1).map((c) => c.close);
      const cone = simulateCone(closes, { steps: 20, paths: 500, lookback: 100, seed: lastCompleted.time });
      this.coneValue = cone ? { ...cone, anchorTime: lastCompleted.time } : null;
    }
    return this.coneValue;
  }

  frame(nowSec: number): Frame {
    const all = this.candles();
    const [from, to] = this.time.visibleRange();
    const visible = this.slice(all, from, to);
    const cone = this.computeCone(all);

    let low = Infinity;
    let high = -Infinity;
    let maxVolume = 0;
    let maxTicks = 0;
    for (const c of visible) {
      if (c.low < low) low = c.low;
      if (c.high > high) high = c.high;
      if (c.volume > maxVolume) maxVolume = c.volume;
      if (c.ticks > maxTicks) maxTicks = c.ticks;
    }
    if (cone) {
      for (const s of cone.steps) {
        const t = cone.anchorTime + s.step * this.tf;
        if (t >= from && t <= to) {
          low = Math.min(low, s.p05);
          high = Math.max(high, s.p95);
        }
      }
    }
    if (Number.isFinite(low)) this.price.fit(low, high);

    // Gaps: include one neighbour each side so a gap at the edge is still found.
    const edgeFrom = Math.max(0, all.indexOf(visible[0]) - 1);
    const neighbourhood = visible.length ? all.slice(edgeFrom, edgeFrom + visible.length + 2) : [];
    const gaps = findGaps(neighbourhood, this.tf).filter((g) => g.to >= from && g.from <= to);
    const missing = gaps.reduce((n, g) => n + (g.to - g.from) / this.tf + 1, 0);

    const stale = this.lastArrival > 0 ? nowSec - this.lastArrival : 0;
    const volumeIsTicks = maxVolume === 0;

    return {
      layout: this.layout,
      tf: this.tf,
      candles: visible,
      gaps,
      reconnects: this.store.reconnects().filter((t) => t >= from && t <= to),
      time: this.time,
      price: this.price,
      priceTicks: this.price.ticks(44),
      timeTicks: timeTicks(from, to, this.time.spacing / this.tf),
      maxVolume: volumeIsTicks ? maxTicks : maxVolume,
      volumeIsTicks,
      last: all[all.length - 1],
      cone,
      trust: {
        show: this.showTrust,
        status: this.feedStatus,
        staleSeconds: stale > this.staleAfter ? Math.floor(stale) : 0,
        sinceTick: this.lastArrival > 0 ? Math.max(0, Math.floor(stale)) : -1,
        stats: this.store.stats,
        gapsInView: gaps.length,
        missingInView: missing,
        completenessPct: visible.length ? (visible.length / (visible.length + missing)) * 100 : 100,
      },
      countdown: (() => {
        const last = all[all.length - 1];
        if (!last || this.feedStatus !== 'live') return null;
        const left = last.time + this.tf - nowSec;
        return left > 0 && left <= this.tf ? Math.ceil(left) : null;
      })(),
      empty: all.length === 0,
    };
  }

  overlay(): OverlayFrame {
    const all = this.candles();
    let crosshair: OverlayFrame['crosshair'] = null;
    if (this.crosshair && this.crosshair.x < this.layout.plotW) {
      const { x, y } = this.crosshair;
      const raw = this.time.xToTime(x);
      const time = Math.round(raw / this.tf) * this.tf;
      const idx = binaryFind(all, time);
      const candle = idx >= 0 ? all[idx] : undefined;
      const first = all[0]?.time ?? Infinity;
      const last = all[all.length - 1]?.time ?? -Infinity;
      const inGap = !candle && time > first && time < last;
      let coneStep;
      if (this.coneValue && time > last) {
        const step = Math.round((time - this.coneValue.anchorTime) / this.tf);
        coneStep = this.coneValue.steps[step - 1];
      }
      crosshair = { x: this.time.timeToX(time), y, time, price: this.price.yToPrice(y), candle, inGap, coneStep };
    }
    let selection: OverlayFrame['selection'] = null;
    if (this.selection) {
      const { t0, t1 } = this.selection;
      selection = {
        x0: this.time.timeToX(Math.min(t0, t1)),
        x1: this.time.timeToX(Math.max(t0, t1)),
        stats: rangeStats(all, t0, t1, this.tf),
      };
    }
    return { layout: this.layout, crosshair, selection, tf: this.tf, decimalsRef: all[all.length - 1]?.close ?? 1 };
  }
}

function binaryFind(all: Candle[], time: number): number {
  let lo = 0;
  let hi = all.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (all[m].time === time) return m;
    if (all[m].time < time) lo = m + 1;
    else hi = m - 1;
  }
  return -1;
}
