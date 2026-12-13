// Plain data types shared by every layer. No browser APIs anywhere in src/core.
// All times are UNIX seconds (UTC). Ports 1:1 to Dart classes.

/** Candle width in seconds. 60 = 1m, 300 = 5m, 900 = 15m, 3600 = 1h. */
export type Timeframe = number;

export const TIMEFRAMES: Record<string, Timeframe> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
};

/** One live price update, as Twelve Data streams it (normalised). */
export interface Tick {
  symbol: string;
  price: number;
  /** UNIX seconds */
  timestamp: number;
  /** Cumulative volume for the day, when the exchange provides it. */
  dayVolume?: number;
}

/** A candle as callers pass it in (history from REST, or backfill). */
export interface CandleInput {
  time: number; // bucket start, UNIX seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export type CandleSource = 'history' | 'live' | 'backfill';

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Number of live ticks that built this candle (0 for REST candles). */
  ticks: number;
  source: CandleSource;
  /** Timestamp of the tick that set `open` / `close`. Makes OHLC independent of arrival order. */
  openTs: number;
  closeTs: number;
}

/** A run of missing candles: bucket starts from `from` to `to`, inclusive. */
export interface Gap {
  from: number;
  to: number;
}

/** Counters for the Data Trust Layer. */
export interface HygieneStats {
  ticksAccepted: number;
  duplicatesDropped: number;
  lateTicksFixed: number;
  tooOldDropped: number;
  invalidDropped: number;
  backfilledCandles: number;
  reconnects: number;
}

export type FeedStatus = 'live' | 'reconnecting' | 'offline';
