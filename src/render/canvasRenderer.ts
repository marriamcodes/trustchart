// Canvas renderer: the ONLY layer that knows about the browser's drawing API.
// It receives plain Frame objects and draws them. Porting to Flutter means
// rewriting this file as a CustomPainter; nothing upstream changes.
//
// Two stacked canvases:
//   main    - grid, gaps, candles, volume, cone, axes, trust panel (redrawn when data changes)
//   overlay - crosshair, tooltip, range selection (redrawn on pointer moves; cheap)

import type { Frame, OverlayFrame } from '../state/chartState';
import { decimalsFor } from '../scale/priceScale';

export interface Theme {
  bg: string;
  grid: string;
  text: string;
  textMuted: string;
  up: string;
  down: string;
  gapHatch: string;
  gapText: string;
  cone: string;
  reconnect: string;
  crosshair: string;
  panelBg: string;
  panelBorder: string;
  good: string;
  warn: string;
  bad: string;
  font: string;
}

export const lightTheme: Theme = {
  bg: '#ffffff',
  grid: '#eef0f3',
  text: '#1f2933',
  textMuted: '#6b7785',
  up: '#16a34a',
  down: '#dc2626',
  gapHatch: 'rgba(217, 119, 6, 0.22)',
  gapText: '#b45309',
  cone: '37, 99, 235',
  reconnect: '#7c3aed',
  crosshair: '#9aa5b1',
  panelBg: 'rgba(255,255,255,0.92)',
  panelBorder: '#e4e7eb',
  good: '#16a34a',
  warn: '#d97706',
  bad: '#dc2626',
  font: '12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
};

export const darkTheme: Theme = {
  ...lightTheme,
  bg: '#0f1419',
  grid: '#1c232b',
  text: '#e6e9ed',
  textMuted: '#8a96a3',
  up: '#22c55e',
  down: '#ef4444',
  gapHatch: 'rgba(245, 158, 11, 0.20)',
  gapText: '#fbbf24',
  cone: '96, 165, 250',
  reconnect: '#a78bfa',
  crosshair: '#5b6773',
  panelBg: 'rgba(15,20,25,0.9)',
  panelBorder: '#2a333d',
};

export class CanvasRenderer {
  readonly root: HTMLDivElement;
  readonly main: HTMLCanvasElement;
  readonly overlay: HTMLCanvasElement;
  private mctx: CanvasRenderingContext2D;
  private octx: CanvasRenderingContext2D;
  private dpr = 1;
  private hatch: CanvasPattern | null = null;

  constructor(container: HTMLElement, public theme: Theme) {
    this.root = document.createElement('div');
    this.root.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;user-select:none;-webkit-user-select:none;';
    this.main = document.createElement('canvas');
    this.overlay = document.createElement('canvas');
    for (const c of [this.main, this.overlay]) {
      c.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;display:block;';
      this.root.appendChild(c);
    }
    // Let the chart own touch gestures (pan/pinch) instead of the page scrolling.
    this.overlay.style.touchAction = 'none';
    this.overlay.style.cursor = 'crosshair';
    this.overlay.setAttribute('role', 'img');
    this.overlay.setAttribute('aria-label', 'Price chart. Arrow keys pan, plus and minus zoom, 1 to 4 change timeframe, L returns to live.');
    this.overlay.tabIndex = 0;
    this.overlay.style.outline = 'none';
    container.appendChild(this.root);
    this.mctx = this.main.getContext('2d')!;
    this.octx = this.overlay.getContext('2d')!;
  }

  resize(width: number, height: number, dpr: number): void {
    this.dpr = dpr;
    for (const c of [this.main, this.overlay]) {
      c.width = Math.max(1, Math.round(width * dpr));
      c.height = Math.max(1, Math.round(height * dpr));
    }
    this.hatch = null;
  }

  destroy(): void {
    this.root.remove();
    // Release GPU memory promptly on some browsers.
    this.main.width = this.main.height = 0;
    this.overlay.width = this.overlay.height = 0;
  }

  // ---------------------------------------------------------------- main

  drawMain(f: Frame): void {
    const ctx = this.mctx;
    const t = this.theme;
    const L = f.layout;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = t.bg;
    ctx.fillRect(0, 0, L.width, L.height);
    ctx.font = t.font;
    ctx.textBaseline = 'middle';

    if (f.empty) {
      ctx.fillStyle = t.textMuted;
      ctx.textAlign = 'center';
      ctx.fillText('Waiting for data…', L.plotW / 2, L.height / 2);
      this.drawTrust(f);
      return;
    }

    const X = (time: number) => f.time.timeToX(time);
    const Y = (p: number) => f.price.priceToY(p);
    const sp = f.time.spacing;
    const decimals = decimalsFor(f.last?.close ?? 1);

    // Clip candle area so nothing bleeds into the price axis.
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, L.plotW, L.timeAxisTop);
    ctx.clip();

    // Grid
    ctx.strokeStyle = t.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const p of f.priceTicks) {
      const y = Math.round(Y(p)) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(L.plotW, y);
    }
    for (const tt of f.timeTicks) {
      const x = Math.round(X(tt)) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, L.timeAxisTop);
    }
    ctx.stroke();

    // Gaps (Data Trust Layer): hatched, labelled, never filled with fake candles.
    if (f.trust.show) {
      ctx.fillStyle = this.hatchPattern(ctx);
      for (const g of f.gaps) {
        const x0 = X(g.from) - sp / 2;
        const x1 = X(g.to) + sp / 2;
        ctx.fillRect(x0, 0, x1 - x0, L.timeAxisTop);
        const minutes = ((g.to - g.from) / f.tf + 1) * (f.tf / 60);
        ctx.fillStyle = t.gapText;
        ctx.textAlign = 'center';
        const cx = (x0 + x1) / 2;
        if (x1 - x0 > 46) {
          ctx.fillText('No data', cx, L.priceTop + 76);
          ctx.fillText(formatDuration(minutes), cx, L.priceTop + 92);
        } else if (x1 - x0 > 14) {
          // Narrow gap: rotated label so it still explains itself
          ctx.save();
          ctx.translate(cx, L.priceTop + 110);
          ctx.rotate(-Math.PI / 2);
          ctx.fillText(`no data · ${formatDuration(minutes)}`, 0, 0);
          ctx.restore();
        }
        ctx.fillStyle = this.hatchPattern(ctx);
      }
    }

    // Reconnect markers
    if (f.trust.show) {
      ctx.strokeStyle = t.reconnect;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      for (const r of f.reconnects) {
        const x = Math.round(X(Math.floor(r / f.tf) * f.tf)) + 0.5;
        ctx.moveTo(x, L.priceTop);
        ctx.lineTo(x, L.timeAxisTop);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = t.reconnect;
      for (const r of f.reconnects) {
        const x = X(Math.floor(r / f.tf) * f.tf);
        const nearEdge = x + 96 > L.plotW;
        ctx.textAlign = nearEdge ? 'right' : 'left';
        ctx.fillText('↻ reconnected', nearEdge ? x - 4 : x + 4, L.timeAxisTop - 10);
      }
    }

    // Uncertainty cone
    if (f.cone) this.drawCone(f, X, Y);

    // Volume (or ticks per candle when the market reports no volume, e.g. many crypto pairs)
    const bodyW = Math.max(1, Math.min(sp * 0.7, sp - 1));
    if (f.maxVolume > 0) {
      for (const c of f.candles) {
        const v = f.volumeIsTicks ? c.ticks : c.volume;
        const h = (v / f.maxVolume) * L.volH;
        ctx.fillStyle = c.close >= c.open ? t.up : t.down;
        ctx.globalAlpha = 0.35;
        ctx.fillRect(Math.round(X(c.time) - bodyW / 2), L.volTop + L.volH - h, Math.max(1, Math.round(bodyW)), h);
      }
      ctx.globalAlpha = 1;
    }

    // Candles
    for (const c of f.candles) {
      const x = X(c.time);
      const up = c.close >= c.open;
      const color = up ? t.up : t.down;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      // Backfilled candles are drawn lighter: honest about where they came from.
      ctx.globalAlpha = c.source === 'backfill' && f.trust.show ? 0.5 : 1;
      const xi = Math.round(x) + 0.5;
      ctx.beginPath();
      ctx.moveTo(xi, Math.round(Y(c.high)));
      ctx.lineTo(xi, Math.round(Y(c.low)));
      ctx.stroke();
      const yo = Y(c.open);
      const yc = Y(c.close);
      const top = Math.round(Math.min(yo, yc));
      const h = Math.max(1, Math.round(Math.abs(yo - yc)));
      if (bodyW >= 3) ctx.fillRect(Math.round(x - bodyW / 2), top, Math.round(bodyW), h);
    }
    ctx.globalAlpha = 1;

    // Last price line
    if (f.last) {
      const y = Math.round(Y(f.last.close)) + 0.5;
      ctx.strokeStyle = f.last.close >= f.last.open ? t.up : t.down;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(L.plotW, y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();

    // Price axis
    ctx.fillStyle = t.bg;
    ctx.fillRect(L.plotW, 0, L.axisW, L.height);
    ctx.fillStyle = t.textMuted;
    ctx.textAlign = 'left';
    const lastY = f.last ? Y(f.last.close) : -999;
    const busyBottom = lastY + (f.countdown !== null ? 32 : 12);
    for (const p of f.priceTicks) {
      const y = Y(p);
      const clashes = y > lastY - 18 && y < busyBottom + 6; // never draw under the last-price label
      if (!clashes && y > L.priceTop + 6 && y < L.priceTop + L.priceH - 6) ctx.fillText(formatPrice(p, decimals), L.plotW + 8, y);
    }
    if (f.last) {
      const color = f.last.close >= f.last.open ? t.up : t.down;
      ctx.fillStyle = color;
      ctx.fillRect(L.plotW, lastY - 10, L.axisW, 20);
      ctx.fillStyle = '#fff';
      ctx.fillText(formatPrice(f.last.close, decimals), L.plotW + 8, lastY);
      if (f.countdown !== null) {
        // Time left in the current candle (a long-standing request from Kite users)
        ctx.fillStyle = color;
        ctx.fillRect(L.plotW, lastY + 10, L.axisW, 18);
        ctx.fillStyle = '#fff';
        ctx.font = '11px ' + t.font.split(' ').slice(1).join(' ');
        ctx.fillText(formatCountdown(f.countdown), L.plotW + 8, lastY + 19);
        ctx.font = t.font;
      }
    }

    // Time axis
    ctx.fillStyle = t.bg;
    ctx.fillRect(0, L.timeAxisTop, L.width, L.height - L.timeAxisTop);
    ctx.strokeStyle = t.grid;
    ctx.beginPath();
    ctx.moveTo(0, L.timeAxisTop + 0.5);
    ctx.lineTo(L.width, L.timeAxisTop + 0.5);
    ctx.stroke();
    ctx.fillStyle = t.textMuted;
    ctx.textAlign = 'center';
    const stepSec = f.timeTicks.length > 1 ? f.timeTicks[1] - f.timeTicks[0] : 3600;
    for (const tt of f.timeTicks) {
      const x = X(tt);
      if (x > 20 && x < L.plotW - 20) ctx.fillText(formatTime(tt, stepSec), x, L.timeAxisTop + 13);
    }
    // Which clock the axis uses: a Dubai user watching US stocks or BTC will ask.
    ctx.textAlign = 'center';
    ctx.fillText(timeZoneLabel(), L.plotW + L.axisW / 2, L.timeAxisTop + 13);
    ctx.textAlign = 'left';
    // Honest label: REST candles carry no tick count, so with tick bars only live candles have one.
    const liveShare = f.candles.length ? f.candles.filter((c) => c.ticks > 0).length / f.candles.length : 0;
    const volLabel = f.volumeIsTicks ? (liveShare < 0.5 ? 'Ticks / candle (live candles only)' : 'Ticks / candle') : 'Volume';
    ctx.fillText(volLabel, 6, L.volTop + 8);

    this.drawTrust(f);
  }

  private drawCone(f: Frame, X: (t: number) => number, Y: (p: number) => number): void {
    const ctx = this.mctx;
    const cone = f.cone!;
    const c = this.theme.cone;
    const x0 = X(cone.anchorTime);
    const y0 = Y(cone.startPrice);
    const pts = cone.steps.map((s) => ({ x: X(cone.anchorTime + s.step * f.tf), s }));
    const band = (lo: 'p05' | 'p25', hi: 'p95' | 'p75', alpha: number) => {
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      for (const p of pts) ctx.lineTo(p.x, Y(p.s[hi]));
      for (let i = pts.length - 1; i >= 0; i--) ctx.lineTo(pts[i].x, Y(pts[i].s[lo]));
      ctx.closePath();
      ctx.fillStyle = `rgba(${c}, ${alpha})`;
      ctx.fill();
    };
    band('p05', 'p95', 0.1);
    band('p25', 'p75', 0.16);
    ctx.strokeStyle = `rgba(${c}, 0.7)`;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    for (const p of pts) ctx.lineTo(p.x, Y(p.s.p50));
    ctx.stroke();
    ctx.setLineDash([]);
    // Label the visible end of the cone, always with its disclaimer.
    const visiblePts = pts.filter((p) => p.x <= f.layout.plotW - 8);
    const lastPt = visiblePts[visiblePts.length - 1];
    if (lastPt && lastPt.x - x0 > 30 && f.layout.plotW > 520) { // phones: legend card explains the cone instead
      const lx = lastPt.x;
      const ly = Math.max(f.layout.priceTop + 40, Y(lastPt.s.p95));
      ctx.textAlign = 'right';
      ctx.fillStyle = `rgba(${c}, 0.95)`;
      ctx.fillText('90% volatility range', lx, ly - 22);
      ctx.fillStyle = this.theme.textMuted;
      ctx.fillText('not a forecast', lx, ly - 8);
    }
  }

  private drawTrust(f: Frame): void {
    if (!f.trust.show) return;
    const ctx = this.mctx;
    const t = this.theme;
    const s = f.trust.stats;
    let label = 'Live';
    let color = t.good;
    if (f.trust.status === 'reconnecting') {
      label = 'Reconnecting…';
      color = t.bad;
    } else if (f.trust.status === 'offline') {
      label = 'Offline';
      color = t.textMuted;
    } else if (f.trust.staleSeconds > 0) {
      label = `Stale: no tick for ${f.trust.staleSeconds}s`;
      color = t.warn;
    } else if (f.trust.sinceTick >= 0) {
      label = `Live · last tick ${f.trust.sinceTick}s ago`;
    }
    ctx.font = this.theme.font;
    const received = s.ticksAccepted + s.duplicatesDropped + s.tooOldDropped + s.invalidDropped;
    const dupPct = received ? ` (${Math.round((s.duplicatesDropped / received) * 100)}%)` : '';
    const complete = formatPct(f.trust.completenessPct);
    let line2 = `ticks ${received.toLocaleString('en-US')} · dup dropped ${s.duplicatesDropped.toLocaleString('en-US')}${dupPct} · late fixed ${s.lateTicksFixed} · too old ${s.tooOldDropped} · bad ${s.invalidDropped}`;
    let line3 = `in view: ${complete} complete · gaps ${f.trust.gapsInView} (${f.trust.missingInView} candles) · reconnects ${s.reconnects} · backfilled ${s.backfilledCandles}`;
    if (Math.max(ctx.measureText(line2).width, ctx.measureText(line3).width) + 20 > f.layout.plotW - 16) {
      // Phone width: same facts, shorter words
      line2 = `ticks ${received} · dup ${s.duplicatesDropped}${dupPct} · late ${s.lateTicksFixed} · bad ${s.invalidDropped}`;
      line3 = `${complete} complete · gaps ${f.trust.gapsInView} · reconn ${s.reconnects}`;
    }
    const w = Math.min(f.layout.plotW - 16, Math.max(ctx.measureText(line2).width, ctx.measureText(line3).width) + 20);
    const x = 8;
    const y = 8;
    ctx.fillStyle = t.panelBg;
    ctx.strokeStyle = t.panelBorder;
    ctx.beginPath();
    ctx.roundRect(x, y, w, 58, 6);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x + 12, y + 14, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.textAlign = 'left';
    ctx.font = '600 ' + this.theme.font;
    ctx.fillText(`Data trust · ${label}`, x + 22, y + 14);
    ctx.font = this.theme.font;
    ctx.fillStyle = t.textMuted;
    ctx.fillText(line2, x + 10, y + 32);
    ctx.fillText(line3, x + 10, y + 48);
  }

  private hatchPattern(ctx: CanvasRenderingContext2D): CanvasPattern | string {
    if (this.hatch) return this.hatch;
    const c = document.createElement('canvas');
    c.width = c.height = 8;
    const g = c.getContext('2d')!;
    g.strokeStyle = this.theme.gapHatch;
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(0, 8);
    g.lineTo(8, 0);
    g.stroke();
    this.hatch = ctx.createPattern(c, 'repeat');
    return this.hatch ?? this.theme.gapHatch;
  }

  // ---------------------------------------------------------------- overlay

  drawOverlay(o: OverlayFrame): void {
    const ctx = this.octx;
    const t = this.theme;
    const L = o.layout;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, L.width, L.height);
    ctx.font = t.font;
    ctx.textBaseline = 'middle';
    const decimals = decimalsFor(o.decimalsRef);

    if (o.selection) {
      const { x0, x1, stats } = o.selection;
      ctx.fillStyle = `rgba(${t.cone}, 0.10)`;
      ctx.fillRect(x0, 0, x1 - x0, L.timeAxisTop);
      ctx.strokeStyle = `rgba(${t.cone}, 0.6)`;
      ctx.strokeRect(x0 + 0.5, 0.5, x1 - x0, L.timeAxisTop - 1);
      if (stats) {
        const lines = [
          `${stats.candles} candles · return ${signed(stats.returnPct)}%`,
          `high ${formatPrice(stats.high, decimals)} · low ${formatPrice(stats.low, decimals)}`,
          `max drawdown ${stats.maxDrawdownPct.toFixed(2)}% · volatility ${stats.volatilityPct.toFixed(3)}%/candle`,
          `volume ${compact(stats.volume)} · missing candles ${stats.missingCandles}`,
        ];
        this.box(ctx, lines, Math.min(Math.max(x0, 8), L.plotW - 300), 76, 'Range stats');
      }
    }

    const c = o.crosshair;
    if (!c) return;
    ctx.strokeStyle = t.crosshair;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(Math.round(c.x) + 0.5, 0);
    ctx.lineTo(Math.round(c.x) + 0.5, L.timeAxisTop);
    ctx.moveTo(0, Math.round(c.y) + 0.5);
    ctx.lineTo(L.plotW, Math.round(c.y) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);

    // Axis labels
    ctx.fillStyle = t.text;
    ctx.fillRect(L.plotW, c.y - 10, L.axisW, 20);
    ctx.fillStyle = t.bg;
    ctx.textAlign = 'left';
    ctx.fillText(formatPrice(c.price, decimals), L.plotW + 8, c.y);
    const tl = formatTime(c.time, 60, true);
    const tw = ctx.measureText(tl).width + 12;
    ctx.fillStyle = t.text;
    ctx.fillRect(c.x - tw / 2, L.timeAxisTop + 2, tw, 20);
    ctx.fillStyle = t.bg;
    ctx.textAlign = 'center';
    ctx.fillText(tl, c.x, L.timeAxisTop + 12);

    // Tooltip
    let lines: string[];
    let title: string;
    if (c.candle) {
      const k = c.candle;
      const chg = ((k.close - k.open) / k.open) * 100;
      title = 'Candle';
      lines = [
        `O ${formatPrice(k.open, decimals)}  H ${formatPrice(k.high, decimals)}`,
        `L ${formatPrice(k.low, decimals)}  C ${formatPrice(k.close, decimals)}`,
        `change ${signed(chg)}% · vol ${compact(k.volume)}`,
        sourceLabel(k.source, k.ticks),
      ];
    } else if (c.inGap) {
      title = 'No data';
      lines = ['No ticks arrived for this candle.', 'Shown as a gap, not invented.'];
    } else if (c.coneStep) {
      const s = c.coneStep;
      title = `${s.step} candle${s.step > 1 ? 's' : ''} ahead (simulated)`;
      lines = [
        `50%: ${formatPrice(s.p25, decimals)} – ${formatPrice(s.p75, decimals)}`,
        `90%: ${formatPrice(s.p05, decimals)} – ${formatPrice(s.p95, decimals)}`,
        'From recent volatility. Not a forecast.',
      ];
    } else {
      return;
    }
    const bx = c.x + 16 + 240 > L.plotW ? c.x - 16 - 240 : c.x + 16;
    const by = Math.min(Math.max(c.y - 40, 72), L.timeAxisTop - 100);
    this.box(ctx, lines, bx, by, title);
  }

  private box(ctx: CanvasRenderingContext2D, lines: string[], x: number, y: number, title: string): void {
    const t = this.theme;
    ctx.font = t.font;
    const w = Math.max(...lines.map((l) => ctx.measureText(l).width), ctx.measureText(title).width) + 20;
    const h = 26 + lines.length * 16;
    ctx.fillStyle = t.panelBg;
    ctx.strokeStyle = t.panelBorder;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 6);
    ctx.fill();
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.fillStyle = t.text;
    ctx.font = '600 ' + t.font;
    ctx.fillText(title, x + 10, y + 14);
    ctx.font = t.font;
    ctx.fillStyle = t.textMuted;
    lines.forEach((l, i) => ctx.fillText(l, x + 10, y + 32 + i * 16));
  }
}

// ---------------------------------------------------------------- formatting helpers

export function formatPrice(p: number, decimals: number): string {
  return p.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function formatTime(sec: number, stepSec: number, withDate = false): string {
  const d = new Date(sec * 1000);
  const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (stepSec >= 86400) return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  if (withDate) return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${hm}`;
  if (d.getHours() === 0 && d.getMinutes() === 0) return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return hm;
}

function formatPct(v: number): string {
  if (v >= 99.95) return '100%';
  return `${v.toFixed(1)}%`;
}

let tzCache: string | undefined;
/** e.g. "UTC+4" in Dubai, "UTC-5" in New York. Times on the axis are the viewer's local clock. */
export function timeZoneLabel(): string {
  if (tzCache) return tzCache;
  const mins = -new Date().getTimezoneOffset();
  const sign = mins >= 0 ? '+' : '-';
  const h = Math.floor(Math.abs(mins) / 60);
  const m = Math.abs(mins) % 60;
  tzCache = mins === 0 ? 'UTC' : `UTC${sign}${h}${m ? ':' + String(m).padStart(2, '0') : ''}`;
  return tzCache;
}

function formatCountdown(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s2 = String(sec % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s2}` : `${m}:${s2}`;
}

function formatDuration(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)} min`;
  const h = minutes / 60;
  return h < 48 ? `${+h.toFixed(1)} h` : `${+(h / 24).toFixed(1)} d`;
}

function signed(v: number): string {
  return (v >= 0 ? '+' : '') + v.toFixed(2);
}

function compact(v: number): string {
  return v.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });
}

function sourceLabel(source: string, ticks: number): string {
  if (source === 'live') return `built from ${ticks} live tick${ticks === 1 ? '' : 's'}`;
  if (source === 'backfill') return 'backfilled from REST after a reconnect';
  return ticks > 0 ? `REST history + ${ticks} live ticks` : 'REST history';
}
