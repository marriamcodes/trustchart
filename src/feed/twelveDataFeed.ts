// Twelve Data feed, browser side. It talks ONLY to our own proxy (server/proxy.js),
// never to Twelve Data directly, so the API key never reaches the browser.
//
// Proxy protocol (JSON messages):
//   server -> browser  {type:'tick', tick}  {type:'status', status, detail?}  {type:'upstream-reconnected'}
//   HTTP              GET /api/history?symbol=BTC/USD&outputsize=1500[&start=<unix>]

import type { CandleInput, Tick } from '../core/types';
import type { Feed, FeedHandlers } from './types';

export class TwelveDataFeed implements Feed {
  private ws: WebSocket | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private stopped = true;
  private lastSeen: number | undefined;
  private everConnected = false;

  constructor(
    private h: FeedHandlers,
    private symbol = 'BTC/USD',
    private base = '', // same origin as the demo page by default
  ) {}

  async history(symbol: string, minutes: number): Promise<CandleInput[]> {
    return this.getCandles(`symbol=${encodeURIComponent(symbol)}&outputsize=${Math.min(5000, minutes)}`);
  }

  async backfill(symbol: string, fromSec: number): Promise<CandleInput[]> {
    return this.getCandles(`symbol=${encodeURIComponent(symbol)}&start=${Math.floor(fromSec)}`);
  }

  private async getCandles(query: string): Promise<CandleInput[]> {
    const res = await fetch(`${this.base}/api/history?${query}`);
    const body = await res.json();
    if (!res.ok) throw new Error(body?.message ?? `History request failed (${res.status})`);
    return body.candles as CandleInput[];
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.retry = undefined;
    if (this.ws) {
      this.ws.onclose = null; // don't schedule a reconnect
      this.ws.close();
      this.ws = undefined;
    }
    this.h.onStatus('offline');
  }

  private connect(): void {
    const loc = this.base ? new URL(this.base) : window.location;
    const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${loc.host}/ws?symbol=${encodeURIComponent(this.symbol)}`);
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      if (this.everConnected) this.h.onReconnect(this.lastSeen);
      this.everConnected = true;
    };
    ws.onmessage = (ev) => {
      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return; // ignore malformed frames
      }
      if (msg.type === 'tick') {
        const t = msg.tick as Tick;
        this.lastSeen = Math.max(this.lastSeen ?? 0, t.timestamp);
        this.h.onTick(t);
      } else if (msg.type === 'status') {
        this.h.onStatus(msg.status, msg.detail);
      } else if (msg.type === 'upstream-reconnected') {
        this.h.onReconnect(this.lastSeen);
      }
    };
    ws.onclose = () => {
      if (this.stopped) return;
      this.h.onStatus('reconnecting', 'connection to proxy lost');
      // Growing waits with jitter: 1s, 2s, 4s … 30s. Never a tight loop.
      const wait = Math.min(30_000, 1000 * 2 ** this.attempt++) * (0.8 + Math.random() * 0.4);
      this.retry = setTimeout(() => this.connect(), wait);
    };
  }
}
