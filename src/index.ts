// Public API. Framework-free: works from TypeScript, plain JS, or an embedded WebView.
//
//   const chart = createChart(document.getElementById('chart'), { symbol: 'BTC/USD' });
//   chart.setHistory(candles);       // REST history
//   chart.pushTick(tick);            // each live WebSocket price
//   chart.setTimeframe(300);         // 1m/5m/15m/1h, rebuilt locally
//   chart.resize();                  // automatic too, via ResizeObserver
//   chart.destroy();                 // removes every listener, timer, frame and canvas
//
// The chart does not open sockets itself: data comes in through pushTick /
// setHistory / mergeHistory, so any feed (Twelve Data, a mock, a test harness)
// can drive it, and the same contract ports to Flutter.

import { ChartState } from './state/chartState';
import { CanvasRenderer, darkTheme, lightTheme, type Theme } from './render/canvasRenderer';
import { attachPointer } from './input/pointer';
import type { Candle, CandleInput, FeedStatus, HygieneStats, Tick, Timeframe } from './core/types';
import type { RangeStats } from './analytics/rangeStats';
import { marketSummary, type MarketSummary } from './analytics/summary';

export type { Candle, CandleInput, FeedStatus, HygieneStats, Tick, Timeframe, RangeStats, Theme, MarketSummary };
export { TIMEFRAMES } from './core/types';
export { lightTheme, darkTheme };

export interface ChartOptions {
  symbol?: string;
  timeframe?: Timeframe;
  theme?: 'light' | 'dark' | Theme;
  showCone?: boolean;
  showTrust?: boolean;
  /** Seconds without a tick before the feed is shown as stale. Default 10. */
  staleAfter?: number;
  /** Clock in seconds. Override in tests. */
  now?: () => number;
}

export interface ChartEvents {
  crosshair: { time: number; price: number; candle?: Candle } | null;
  range: RangeStats | null;
  timeframe: Timeframe;
}

export interface ChartApi {
  setHistory(candles: CandleInput[]): void;
  /** Heal after a reconnect. Candles from `authoritativeFrom` replace incomplete live ones. */
  mergeHistory(candles: CandleInput[], opts?: { authoritativeFrom?: number }): number;
  pushTick(tick: Tick): void;
  pushTicks(ticks: Tick[]): void;
  setTimeframe(tf: Timeframe): void;
  getTimeframe(): Timeframe;
  setFeedStatus(status: FeedStatus): void;
  markReconnect(time?: number): void;
  setOptions(opts: Pick<ChartOptions, 'showCone' | 'showTrust' | 'theme'>): void;
  scrollToLatest(): void;
  resize(): void;
  getStats(): Readonly<HygieneStats>;
  /** Last price, 24h change/high/low and a plain-language volatility level (from 1m data). */
  getSummary(): MarketSummary | null;
  /** Copies, not live references: callers cannot corrupt chart state. */
  getCandles(): Candle[];
  lastTickTime(): number | undefined;
  on<K extends keyof ChartEvents>(event: K, cb: (v: ChartEvents[K]) => void): () => void;
  destroy(): void;
  readonly destroyed: boolean;
}

export function createChart(container: HTMLElement, options: ChartOptions = {}): ChartApi {
  if (!container) throw new Error('createChart: container element is required');
  const now = options.now ?? (() => Date.now() / 1000);
  const state = new ChartState(options.symbol ?? '', options.timeframe ?? 60);
  state.showCone = options.showCone ?? true;
  state.showTrust = options.showTrust ?? true;
  state.staleAfter = options.staleAfter ?? 10;
  const pickTheme = (t: ChartOptions['theme']): Theme => (t === 'dark' ? darkTheme : t && typeof t === 'object' ? t : lightTheme);
  const renderer = new CanvasRenderer(container, pickTheme(options.theme));

  const abort = new AbortController();
  const listeners = new Map<string, Set<(v: any) => void>>();
  let raf = 0;
  let mainDirty = true;
  let overlayDirty = true;
  let destroyed = false;
  let lastStaleShown = -1;
  let lastCandleTime: number | undefined;

  const emit = <K extends keyof ChartEvents>(k: K, v: ChartEvents[K]) => listeners.get(k)?.forEach((cb) => cb(v));

  // ---- render loop: only runs when something changed (no idle CPU, no flicker)
  const schedule = () => {
    if (destroyed || raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (destroyed) return;
      if (mainDirty) {
        renderer.drawMain(state.frame(now()));
        mainDirty = false;
        overlayDirty = true; // overlay depends on scales
      }
      if (overlayDirty) {
        renderer.drawOverlay(state.overlay());
        overlayDirty = false;
      }
    });
  };
  const dirty = (main = true) => {
    if (main) mainDirty = true;
    overlayDirty = true;
    schedule();
  };

  // ---- sizing
  const doResize = () => {
    const r = container.getBoundingClientRect();
    const w = Math.max(1, Math.floor(r.width));
    const h = Math.max(1, Math.floor(r.height));
    state.setSize(w, h);
    renderer.resize(w, h, window.devicePixelRatio || 1);
    // Draw synchronously after a resize so the canvas is never shown blank (no flash).
    renderer.drawMain(state.frame(now()));
    renderer.drawOverlay(state.overlay());
    mainDirty = overlayDirty = false;
  };
  const ro = new ResizeObserver(() => doResize());
  ro.observe(container);

  // ---- stale-feed check, once a second
  // ---- once a second: stale check, candle countdown, "last tick Xs ago".
  // One cheap redraw per second while live; nothing at all when offline.
  const timer = setInterval(() => {
    const f = state.lastArrival > 0 ? now() - state.lastArrival : 0;
    const shown = f > state.staleAfter ? Math.floor(f) : 0;
    if (shown !== lastStaleShown || state.feedStatus === 'live') {
      lastStaleShown = shown;
      dirty();
    }
  }, 1000);

  // ---- input
  attachPointer(
    renderer.overlay,
    {
      pan: (dx) => {
        state.time.pan(dx, state.lastTime());
        dirty();
      },
      zoom: (x, factor) => {
        state.time.zoomAt(Math.min(x, state.layout.plotW), factor);
        dirty();
      },
      crosshair: (pos) => {
        state.crosshair = pos;
        dirty(false);
        const o = pos ? state.overlay().crosshair : null;
        emit('crosshair', o ? { time: o.time, price: o.price, candle: o.candle ? { ...o.candle } : undefined } : null);
      },
      select: (x0, x1) => {
        if (x1 === null) {
          if (state.selection) {
            state.selection = null;
            emit('range', null);
          }
        } else {
          state.selection = { t0: state.time.xToTime(x0), t1: state.time.xToTime(x1) };
          emit('range', state.overlay().selection?.stats ?? null);
        }
        dirty(false);
      },
      reset: () => {
        const lt = state.lastTime();
        if (lt !== undefined) state.time.scrollToLatest(lt);
        state.selection = null;
        dirty();
      },
    },
    abort.signal,
  );
  // ---- keyboard shortcuts (Kite-style: fast for power users). Active while the chart has focus.
  const TF_KEYS: Record<string, number> = { '1': 60, '2': 300, '3': 900, '4': 3600 };
  renderer.overlay.addEventListener('pointerdown', () => renderer.overlay.focus({ preventScroll: true }), { signal: abort.signal });
  renderer.overlay.addEventListener(
    'keydown',
    (e) => {
      const step = state.layout.plotW * 0.1;
      let handled = true;
      if (e.key === 'ArrowLeft') state.time.pan(step, state.lastTime());
      else if (e.key === 'ArrowRight') state.time.pan(-step, state.lastTime());
      else if (e.key === '+' || e.key === '=') state.time.zoomAt(state.layout.plotW / 2, 1.25);
      else if (e.key === '-' || e.key === '_') state.time.zoomAt(state.layout.plotW / 2, 0.8);
      else if (e.key === 'l' || e.key === 'L' || e.key === 'End') {
        const lt = state.lastTime();
        if (lt !== undefined) state.time.scrollToLatest(lt);
      } else if (e.key === 'c' || e.key === 'C') state.showCone = !state.showCone;
      else if (e.key === 't' || e.key === 'T') state.showTrust = !state.showTrust;
      else if (e.key === 'Escape') {
        state.selection = null;
        emit('range', null);
      } else if (TF_KEYS[e.key]) api.setTimeframe(TF_KEYS[e.key]);
      else handled = false;
      if (handled) {
        e.preventDefault();
        dirty();
      }
    },
    { signal: abort.signal },
  );

  const followNewCandles = () => {
    const lt = state.lastTime();
    if (lt !== undefined && lt !== lastCandleTime) {
      const first = lastCandleTime === undefined;
      lastCandleTime = lt;
      if (first) state.time.scrollToLatest(lt);
      else state.time.onNewCandle(lt);
    }
  };

  const guard = () => {
    if (destroyed) throw new Error('Chart was destroyed');
  };

  const api: ChartApi = {
    setHistory(candles) {
      guard();
      state.store.setHistory(candles);
      lastCandleTime = undefined;
      followNewCandles();
      dirty();
    },
    mergeHistory(candles, opts) {
      guard();
      const n = state.store.mergeHistory(candles, opts);
      if (n) {
        followNewCandles();
        dirty();
      }
      return n;
    },
    pushTick(tick) {
      if (destroyed) return; // late socket messages after destroy are ignored silently
      state.store.pushTick(tick);
      state.lastArrival = now();
      lastStaleShown = 0;
      followNewCandles();
      dirty();
    },
    pushTicks(ticks) {
      if (destroyed) return;
      for (const t of ticks) state.store.pushTick(t);
      state.lastArrival = now();
      followNewCandles();
      dirty();
    },
    setTimeframe(tf) {
      guard();
      if (tf === state.tf) return;
      state.time.setTimeframe(tf, state.lastTime() ?? state.store.lastTime());
      lastCandleTime = state.lastTime();
      state.selection = null;
      emit('timeframe', tf);
      dirty();
    },
    getTimeframe: () => state.tf,
    setFeedStatus(status) {
      if (destroyed) return;
      state.feedStatus = status;
      dirty();
    },
    markReconnect(time) {
      if (destroyed) return;
      state.store.markReconnect(time ?? now());
      dirty();
    },
    setOptions(opts) {
      guard();
      if (opts.showCone !== undefined) state.showCone = opts.showCone;
      if (opts.showTrust !== undefined) state.showTrust = opts.showTrust;
      if (opts.theme) renderer.theme = pickTheme(opts.theme);
      dirty();
    },
    scrollToLatest() {
      guard();
      const lt = state.lastTime();
      if (lt !== undefined) state.time.scrollToLatest(lt);
      dirty();
    },
    resize() {
      guard();
      doResize();
    },
    getStats: () => ({ ...state.store.stats }),
    getSummary: () => (destroyed ? null : marketSummary(state.store.all())),
    getCandles: () => state.candles().map((c) => ({ ...c })),
    lastTickTime: () => state.store.lastTickTime(),
    on(event, cb) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
      return () => listeners.get(event)?.delete(cb);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      abort.abort(); // removes every DOM listener at once
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      clearInterval(timer);
      ro.disconnect();
      renderer.destroy();
      state.store.clear();
      listeners.clear();
    },
    get destroyed() {
      return destroyed;
    },
  };

  doResize();
  return api;
}
