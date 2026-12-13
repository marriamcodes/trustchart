// Runs in plain Node (no browser), which proves the core is portable.
// npm test
import assert from 'node:assert/strict';
import { CandleStore, findGaps } from '../src/core/store';
import { aggregate } from '../src/core/aggregate';
import { TimeScale } from '../src/scale/timeScale';
import { PriceScale } from '../src/scale/priceScale';
import { simulateCone } from '../src/analytics/montecarlo';
import { rangeStats } from '../src/analytics/rangeStats';
import { marketSummary } from '../src/analytics/summary';
import type { Tick } from '../src/core/types';

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log('  ok  ' + name);
}

const T0 = 1_765_600_000 - (1_765_600_000 % 60); // a minute boundary
const tick = (sec: number, price: number): Tick => ({ symbol: 'BTC/USD', price, timestamp: T0 + sec });

function makeTicks(n: number): Tick[] {
  const out: Tick[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    p += Math.sin(i * 1.7) * 0.5;
    out.push(tick(i * 7, Number(p.toFixed(2))));
  }
  return out;
}

function snapshot(s: CandleStore) {
  return s.all().map((c) => [c.time, c.open, c.high, c.low, c.close, c.ticks]);
}

test('ticks build correct 1m OHLC', () => {
  const s = new CandleStore('BTC/USD');
  [tick(1, 10), tick(20, 12), tick(40, 9), tick(59, 11), tick(61, 11.5)].forEach((t) => s.pushTick(t));
  const [a, b] = s.all();
  assert.deepEqual([a.open, a.high, a.low, a.close, a.ticks], [10, 12, 9, 11, 4]);
  assert.equal(b.time, T0 + 60);
  assert.equal(b.open, 11.5);
});

test('duplicates are dropped and counted', () => {
  const s = new CandleStore('BTC/USD');
  s.pushTick(tick(5, 10));
  assert.equal(s.pushTick(tick(5, 10)), 'duplicate');
  assert.equal(s.stats.duplicatesDropped, 1);
  assert.equal(s.all()[0].ticks, 1);
});

test('shuffled stream gives identical candles to ordered stream', () => {
  const ticks = makeTicks(400);
  const ordered = new CandleStore('BTC/USD');
  ticks.forEach((t) => ordered.pushTick(t));
  const shuffled = new CandleStore('BTC/USD');
  const copy = [...ticks];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = (i * 7919) % (i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  copy.forEach((t) => shuffled.pushTick(t));
  assert.deepEqual(snapshot(shuffled), snapshot(ordered));
  assert.ok(shuffled.stats.lateTicksFixed > 0);
});

test('reversed stream gives identical candles', () => {
  const ticks = makeTicks(200);
  const a = new CandleStore('BTC/USD');
  ticks.forEach((t) => a.pushTick(t));
  const b = new CandleStore('BTC/USD');
  [...ticks].reverse().forEach((t) => b.pushTick(t));
  assert.deepEqual(snapshot(b), snapshot(a));
});

test('late tick updates an older candle', () => {
  const s = new CandleStore('BTC/USD');
  s.pushTick(tick(10, 10));
  s.pushTick(tick(130, 11));
  assert.equal(s.pushTick(tick(30, 15)), 'late');
  assert.equal(s.all()[0].high, 15);
});

test('ticks older than history are dropped', () => {
  const s = new CandleStore('BTC/USD');
  s.setHistory([{ time: T0 + 600, open: 1, high: 2, low: 0.5, close: 1.5 }]);
  assert.equal(s.pushTick(tick(10, 1)), 'too-old');
  assert.equal(s.stats.tooOldDropped, 1);
});

test('invalid ticks and wrong symbols are dropped', () => {
  const s = new CandleStore('BTC/USD');
  assert.equal(s.pushTick({ symbol: 'BTC/USD', price: NaN, timestamp: T0 }), 'invalid');
  assert.equal(s.pushTick({ symbol: 'ETH/USD', price: 5, timestamp: T0 }), 'invalid');
  assert.equal(s.stats.invalidDropped, 2);
});

test('missing minutes become gaps, never invented candles', () => {
  const s = new CandleStore('BTC/USD');
  s.pushTick(tick(5, 10));
  s.pushTick(tick(5 + 6 * 60, 11)); // 5 minutes of silence
  assert.equal(s.all().length, 2);
  assert.deepEqual(findGaps(s.all(), 60), [{ from: T0 + 60, to: T0 + 300 }]);
});

test('backfill fills only the hole', () => {
  const s = new CandleStore('BTC/USD');
  s.pushTick(tick(5, 10));
  s.pushTick(tick(5 + 3 * 60, 11));
  const added = s.mergeHistory([
    { time: T0, open: 99, high: 99, low: 99, close: 99 }, // exists: must be ignored
    { time: T0 + 60, open: 10, high: 10.5, low: 9.5, close: 10.2 },
    { time: T0 + 120, open: 10.2, high: 11, low: 10, close: 10.9 },
  ]);
  assert.equal(added, 2);
  assert.equal(s.all()[0].open, 10);
  assert.equal(findGaps(s.all(), 60).length, 0);
});

test('backfill replaces incomplete candles inside the outage window', () => {
  const s = new CandleStore('BTC/USD');
  s.pushTick(tick(5, 10));
  s.pushTick(tick(65, 10.5)); // outage starts after this tick
  s.pushTick(tick(185, 12)); // forming candle after reconnect
  const n = s.mergeHistory(
    [
      { time: T0 + 60, open: 10.5, high: 13, low: 10, close: 11 }, // REST knows the real high
      { time: T0 + 120, open: 11, high: 11.5, low: 10.8, close: 11.9 },
      { time: T0 + 180, open: 11.9, high: 12.5, low: 11.9, close: 12 },
    ],
    { authoritativeFrom: T0 + 65 },
  );
  assert.equal(n, 2);
  assert.equal(s.all()[1].high, 13);
  assert.equal(s.all()[1].source, 'backfill');
  assert.equal(s.all()[3].high, 12.5); // forming candle: extremes extended
  assert.equal(s.all()[3].source, 'live');
});

test('history input is sorted and de-duplicated', () => {
  const s = new CandleStore('BTC/USD');
  s.setHistory([
    { time: T0 + 120, open: 3, high: 3, low: 3, close: 3 },
    { time: T0, open: 1, high: 1, low: 1, close: 1 },
    { time: T0 + 60, open: 2, high: 2, low: 2, close: 2 },
    { time: T0 + 60, open: 2.5, high: 2.5, low: 2.5, close: 2.5 },
  ]);
  assert.deepEqual(s.all().map((c) => c.close), [1, 2.5, 3]);
});

test('day volume becomes per-candle volume', () => {
  const s = new CandleStore('BTC/USD');
  s.pushTick({ ...tick(1, 10), dayVolume: 1000 });
  s.pushTick({ ...tick(2, 11), dayVolume: 1004 });
  s.pushTick({ ...tick(61, 12), dayVolume: 1010 });
  assert.deepEqual(s.all().map((c) => c.volume), [4, 6]);
});

test('5m aggregation matches the 1m candles', () => {
  const s = new CandleStore('BTC/USD');
  makeTicks(600).forEach((t) => s.pushTick(t));
  const five = aggregate(s.all(), 300);
  const first = s.all().filter((c) => c.time < five[0].time + 300);
  assert.equal(five[0].open, first[0].open);
  assert.equal(five[0].close, first[first.length - 1].close);
  assert.equal(five[0].high, Math.max(...first.map((c) => c.high)));
});

test('zoom keeps the time under the cursor fixed', () => {
  const ts = new TimeScale(800, 60);
  ts.scrollToLatest(T0);
  const before = ts.xToTime(300);
  ts.zoomAt(300, 1.7);
  assert.ok(Math.abs(ts.xToTime(300) - before) < 1e-6);
});

test('timeframe switch keeps the centre time when not following', () => {
  const ts = new TimeScale(800, 60);
  ts.scrollToLatest(T0);
  ts.pan(400, T0);
  const centre = ts.xToTime(400);
  ts.setTimeframe(3600, T0);
  assert.ok(Math.abs(ts.xToTime(400) - centre) < 1e-6);
});

test('price scale maps both ways and gives round ticks', () => {
  const ps = new PriceScale(0, 400);
  ps.fit(98_123, 98_977);
  assert.ok(Math.abs(ps.yToPrice(ps.priceToY(98_500)) - 98_500) < 1e-6);
  const t = ps.ticks();
  assert.ok(t.length >= 3 && t.every((v) => v % 50 === 0 || v % 100 === 0));
});

test('uncertainty cone widens and is deterministic', () => {
  const closes = Array.from({ length: 120 }, (_, i) => 100 + Math.sin(i / 3) * 2 + i * 0.01);
  const a = simulateCone(closes, { seed: 42 })!;
  const b = simulateCone(closes, { seed: 42 })!;
  assert.deepEqual(a, b);
  const w1 = a.steps[0].p95 - a.steps[0].p05;
  const w20 = a.steps[19].p95 - a.steps[19].p05;
  assert.ok(w20 > w1 * 3);
});

test('range stats', () => {
  const s = new CandleStore('BTC/USD');
  s.setHistory([
    { time: T0, open: 100, high: 101, low: 99, close: 100 },
    { time: T0 + 60, open: 100, high: 110, low: 100, close: 108 },
    { time: T0 + 180, open: 108, high: 108, low: 99, close: 99 },
  ]);
  const r = rangeStats(s.all(), T0, T0 + 180, 60)!;
  assert.equal(r.candles, 3);
  assert.equal(r.missingCandles, 1);
  assert.ok(Math.abs(r.maxDrawdownPct - 10) < 1e-9);
  assert.ok(Math.abs(r.returnPct - -1) < 1e-9);
});

test('market summary: 24h change, range and volatility level', () => {
  const s = new CandleStore('BTC/USD');
  const hist = [];
  let p = 100;
  for (let i = 0; i < 1500; i++) {
    const quiet = i < 1470; // last 30 minutes are much wilder
    const o = p;
    p = p * (1 + (i % 2 ? 1 : -1) * (quiet ? 0.0005 : 0.004));
    hist.push({ time: T0 + i * 60, open: o, high: Math.max(o, p), low: Math.min(o, p), close: p });
  }
  s.setHistory(hist);
  const m = marketSummary(s.all())!;
  assert.equal(m.windowHours, 24);
  assert.equal(m.volatility, 'Elevated');
  assert.ok(m.high >= m.last && m.low <= m.last);
});

console.log(`\n${passed} tests passed`);
