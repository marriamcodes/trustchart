// Time <-> x pixel mapping. Pure math, no browser code.
//
// Design choice: the x axis is proportional to TIME, not to candle index.
// TradingView-style index axes squeeze gaps away; here a missing 5 minutes
// takes up 5 candle widths of empty space, so data problems stay visible.

export class TimeScale {
  /** Pixels per candle. */
  spacing = 8;
  /** Time at the right edge of the plot (bucket start of the right-most visible slot). */
  endTime = 0;
  /** Empty slots kept to the right of the last candle (room for the uncertainty cone). */
  rightSlots = 10;
  /** When true, new candles scroll into view automatically. */
  follow = true;

  static readonly MIN_SPACING = 1.5;
  static readonly MAX_SPACING = 60;

  constructor(public width = 800, public tf = 60) {}

  timeToX(t: number): number {
    return this.width - ((this.endTime - t) / this.tf) * this.spacing - this.spacing / 2;
  }

  xToTime(x: number): number {
    return this.endTime - ((this.width - this.spacing / 2 - x) / this.spacing) * this.tf;
  }

  /** Visible time range [from, to], one slot of margin each side. */
  visibleRange(): [number, number] {
    return [this.xToTime(-this.spacing), this.xToTime(this.width + this.spacing)];
  }

  /** Put the latest candle near the right edge. */
  scrollToLatest(lastTime: number): void {
    this.endTime = lastTime + this.rightSlots * this.tf;
    this.follow = true;
  }

  /** Called when a new candle appears. */
  onNewCandle(lastTime: number): void {
    if (this.follow) this.scrollToLatest(lastTime);
  }

  pan(dx: number, lastTime?: number): void {
    this.endTime -= (dx / this.spacing) * this.tf;
    if (lastTime !== undefined) {
      // Re-enable follow once the user pans back to the live edge.
      this.follow = this.endTime >= lastTime + this.rightSlots * this.tf - this.tf / 2;
    }
  }

  /** Zoom keeping the time under `x` fixed on screen. factor > 1 zooms in. */
  zoomAt(x: number, factor: number): void {
    const anchor = this.xToTime(x);
    this.spacing = clamp(this.spacing * factor, TimeScale.MIN_SPACING, TimeScale.MAX_SPACING);
    this.endTime = anchor + ((this.width - this.spacing / 2 - x) / this.spacing) * this.tf;
  }

  /** Switch candle width and keep the centre time in place (no "lost my place"). */
  setTimeframe(tf: number, lastTime?: number): void {
    const centre = this.xToTime(this.width / 2);
    this.tf = tf;
    if (this.follow && lastTime !== undefined) {
      this.scrollToLatest(Math.floor(lastTime / tf) * tf);
    } else {
      this.endTime = centre + ((this.width / 2 - this.spacing / 2) / this.spacing) * this.tf;
    }
  }

  setWidth(width: number): void {
    // Keep the right edge anchored so a resize never makes candles jump sideways.
    this.width = Math.max(1, width);
  }
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Human time labels for the axis, at a step that fits the zoom level. */
export function timeTicks(from: number, to: number, pxPerSecond: number, minGapPx = 90): number[] {
  const steps = [60, 300, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400, 172800, 604800];
  const step = steps.find((s) => s * pxPerSecond >= minGapPx) ?? steps[steps.length - 1];
  const out: number[] = [];
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) out.push(t);
  return out;
}
