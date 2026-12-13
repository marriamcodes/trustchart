// Price <-> y pixel mapping with "nice" tick values. Pure math, no browser code.

export class PriceScale {
  min = 0;
  max = 1;

  constructor(public top = 0, public height = 400) {}

  /** Fit to a low/high range with padding. Ignores empty input. */
  fit(low: number, high: number, padding = 0.08): void {
    if (!Number.isFinite(low) || !Number.isFinite(high)) return;
    if (high - low < 1e-9) {
      const pad = Math.abs(high) * 0.001 || 1;
      low -= pad;
      high += pad;
    }
    const pad = (high - low) * padding;
    this.min = low - pad;
    this.max = high + pad;
  }

  priceToY(p: number): number {
    return this.top + ((this.max - p) / (this.max - this.min)) * this.height;
  }

  yToPrice(y: number): number {
    return this.max - ((y - this.top) / this.height) * (this.max - this.min);
  }

  /** Round tick values (1, 2, 5 x 10^n) about `minGapPx` apart. */
  ticks(minGapPx = 40): number[] {
    const range = this.max - this.min;
    const count = Math.max(2, Math.floor(this.height / minGapPx));
    const step = niceStep(range / count);
    const out: number[] = [];
    for (let v = Math.ceil(this.min / step) * step; v <= this.max; v += step) {
      out.push(Number(v.toFixed(10)));
    }
    return out;
  }
}

export function niceStep(raw: number): number {
  const exp = Math.floor(Math.log10(raw));
  const base = Math.pow(10, exp);
  const f = raw / base;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nice * base;
}

/** Decimal places that suit the price size (BTC 2, EUR/USD 5). */
export function decimalsFor(price: number): number {
  const a = Math.abs(price);
  if (a >= 1000) return 2;
  if (a >= 10) return 3;
  if (a >= 1) return 4;
  return 6;
}
