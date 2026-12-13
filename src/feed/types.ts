import type { CandleInput, FeedStatus, Tick } from '../core/types';

/** Anything that can supply history and a live stream. The chart never imports a feed. */
export interface Feed {
  start(): void;
  stop(): void;
  history(symbol: string, minutes: number): Promise<CandleInput[]>;
  /** 1-minute candles from `fromSec` to now, used to heal after a reconnect. */
  backfill(symbol: string, fromSec: number): Promise<CandleInput[]>;
}

export interface FeedHandlers {
  onTick(tick: Tick): void;
  onStatus(status: FeedStatus, detail?: string): void;
  /** Fired after the stream comes back; `lastSeen` = last tick time before the outage. */
  onReconnect(lastSeen: number | undefined): void;
}
