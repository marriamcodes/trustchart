// Demo / test harness. Wires a feed to the chart through the public API only.
import { createChart, TIMEFRAMES, type ChartApi } from '../src/index';
import { MockFeed } from '../src/feed/mockFeed';
import { TwelveDataFeed } from '../src/feed/twelveDataFeed';
import type { Feed, FeedHandlers } from '../src/feed/types';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const host = $('chart');
const statusEl = $('status');
const logEl = $('log');

let chart: ChartApi | undefined;
let feed: (Feed & { now?: () => number }) | undefined;
let source: 'mock' | 'live' = 'mock';
let tf = 60;
let dark = matchMedia('(prefers-color-scheme: dark)').matches;
let bootId = 0;
// On a static host (GitHub Pages) there is no proxy, so live Twelve Data mode can't work:
// the API key must never be shipped to the browser. Say so instead of failing.
const STATIC_HOST = location.hostname.endsWith('github.io');
let seamTimer: ReturnType<typeof setTimeout> | undefined;

// ---- summary strip (price, 24h change and range, volatility, session, timezone)
const CRYPTO = new Set(['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'LTC', 'BNB', 'DOT', 'AVAX', 'USDT', 'USDC']);
const tz = (() => {
  const m = -new Date().getTimezoneOffset();
  return m === 0 ? 'UTC' : `UTC${m > 0 ? '+' : '-'}${Math.floor(Math.abs(m) / 60)}${m % 60 ? ':' + String(Math.abs(m) % 60).padStart(2, '0') : ''}`;
})();
const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
function renderSummary() {
  const el = $('summary');
  const m = chart?.getSummary();
  const symbol = ($('symbol') as HTMLInputElement).value.trim() || 'BTC/USD';
  if (!m) {
    el.innerHTML = `<span class="sym">${esc(symbol)}</span><span class="muted">Waiting for data…</span>`;
    return;
  }
  const dec = m.last >= 1000 ? 2 : m.last >= 1 ? 4 : 6;
  const f = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  const dir = m.changePct >= 0 ? 'up' : 'down';
  const arrow = m.changePct >= 0 ? '▲' : '▼';
  const isCrypto = CRYPTO.has(symbol.split('/')[0].toUpperCase());
  const volTitle =
    m.volatility && m.volatilityRatio
      ? `Price moves over the last 30 minutes are ${m.volatilityRatio.toFixed(1)}× the typical size for the last ${m.windowHours} hours. Calm < 0.75×, Normal 0.75–1.35×, Elevated > 1.35×. Describes the market, not advice.`
      : '';
  el.innerHTML =
    `<span class="sym">${esc(symbol)}</span>` +
    `<span class="px">${f(m.last)}</span>` +
    `<span class="chg ${dir}">${arrow} ${Math.abs(m.changePct).toFixed(2)}% <span class="muted">(${m.windowHours}h)</span></span>` +
    `<span class="muted">${m.windowHours}h high ${f(m.high)} · low ${f(m.low)}</span>` +
    (m.volatility ? `<span class="badge ${m.volatility}" title="${esc(volTitle)}">Volatility: ${m.volatility} · ${m.volatilityRatio!.toFixed(1)}× normal</span>` : '') +
    (isCrypto ? `<span class="chip" title="Crypto trades around the clock, including weekends.">24/7 market</span>` : '') +
    `<span class="chip" title="Times on the chart use your computer's clock.">Times in ${tz}</span>`;
}
// Refresh on every tick (batched to one update per animation frame) so the strip always
// matches the price axis, plus once a second in case the feed goes quiet.
let summaryQueued = false;
function queueSummary() {
  if (summaryQueued) return;
  summaryQueued = true;
  requestAnimationFrame(() => {
    summaryQueued = false;
    renderSummary();
  });
}
setInterval(renderSummary, 1000); // the page lives as long as the demo; the chart itself owns no such timer

function log(msg: string) {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  logEl.prepend(li);
  while (logEl.children.length > 8) logEl.lastChild!.remove();
}

function setStatus(text: string, kind: 'ok' | 'warn' | 'bad' | 'muted') {
  statusEl.textContent = text;
  statusEl.dataset.kind = kind;
}

async function boot() {
  const id = ++bootId;
  clearTimeout(seamTimer);
  feed?.stop();
  chart?.destroy();
  const symbol = ($('symbol') as HTMLInputElement).value.trim() || 'BTC/USD';
  document.body.classList.toggle('dark', dark);
  document.body.classList.toggle('live', source === 'live');

  chart = createChart(host, {
    symbol,
    timeframe: tf,
    theme: dark ? 'dark' : 'light',
    now: () => (feed?.now ? feed.now() : Date.now() / 1000), // mock "skip" shifts its clock
  });
  chart.on('timeframe', (next) => {
    tf = next;
    const key = Object.keys(TIMEFRAMES).find((k) => TIMEFRAMES[k] === next);
    document.querySelectorAll('[data-tf]').forEach((x) => x.classList.toggle('on', (x as HTMLElement).dataset.tf === key));
  });
  chart.setOptions({ showCone: ($('cone') as HTMLInputElement).checked, showTrust: ($('trust') as HTMLInputElement).checked });
  let rangeTimer: ReturnType<typeof setTimeout> | undefined;
  chart.on('range', (r) => {
    clearTimeout(rangeTimer); // log once the drag settles, not on every pixel
    if (r) rangeTimer = setTimeout(() => log(`Range: ${r.candles} candles, return ${r.returnPct.toFixed(2)}%, max drawdown ${r.maxDrawdownPct.toFixed(2)}%`), 500);
  });

  const handlers: FeedHandlers = {
    onTick: (t) => {
      chart?.pushTick(t);
      queueSummary();
    },
    onStatus: (s, detail) => {
      chart?.setFeedStatus(s);
      setStatus(s === 'live' ? `Live · ${symbol}` : `${s}${detail ? ' · ' + detail : ''}`, s === 'live' ? 'ok' : s === 'reconnecting' ? 'bad' : 'muted');
    },
    onReconnect: async (lastSeen) => {
      const now = feed?.now ? feed.now() : Date.now() / 1000;
      chart?.markReconnect(now);
      const from = lastSeen ?? now - 600;
      log('Reconnected. Backfilling missed minutes from REST…');
      try {
        const candles = await feed!.backfill(symbol, from);
        const n = chart?.mergeHistory(candles, { authoritativeFrom: from }) ?? 0;
        log(`Backfill done: ${n} candle(s) added or repaired.`);
      } catch (e: any) {
        log(`Backfill failed: ${e.message}`);
      }
    },
  };

  feed = source === 'mock' ? new MockFeed(handlers, symbol) : new TwelveDataFeed(handlers, symbol);
  setStatus('Loading history…', 'muted');
  try {
    const history = await feed.history(symbol, 1500);
    if (id !== bootId) return; // user switched source while loading
    chart.setHistory(history);
    const span = history.length ? ((history[history.length - 1].time - history[0].time) / 3600).toFixed(1) : '0';
    log(`Loaded ${history.length} one-minute candles (${span} h) of history (${source === 'mock' ? 'mock' : 'Twelve Data REST'}).`);
    // REST history lags the live stream by about a minute, so the newest minute is often
    // missing at load time. Re-fetch once after ~70 s and heal the join between history and live.
    const lastHist = history[history.length - 1]?.time;
    if (source === 'live' && lastHist !== undefined) {
      seamTimer = setTimeout(async () => {
        if (id !== bootId || !chart || !feed) return;
        try {
          const candles = await feed.backfill(symbol, lastHist);
          const n = chart.mergeHistory(candles, { authoritativeFrom: lastHist }) ?? 0;
          log(`Healed the join between history and live data: ${n} candle(s) filled from REST.`);
        } catch (e: any) {
          log(`Could not heal the history/live join: ${e.message}`);
        }
      }, 70_000);
    }
  } catch (e: any) {
    setStatus(`History failed: ${e.message}`, 'bad');
    log(`History failed: ${e.message}. Try the mock feed.`);
  }
  feed.start();
}

// ---- controls
document.querySelectorAll<HTMLButtonElement>('[data-tf]').forEach((b) => {
  b.addEventListener('click', () => {
    tf = TIMEFRAMES[b.dataset.tf!];
    chart?.setTimeframe(tf);
    document.querySelectorAll('[data-tf]').forEach((x) => x.classList.toggle('on', x === b));
  });
});
$('source').addEventListener('change', (e) => {
  source = (e.target as HTMLSelectElement).value as 'mock' | 'live';
  if (STATIC_HOST) {
  const opt = document.querySelector<HTMLOptionElement>('#source option[value="live"]');
  if (opt) {
    opt.disabled = true;
    opt.textContent = 'Twelve Data live (run locally: npm start)';
  }
  log('Hosted demo: mock feed only. Live Twelve Data needs the local proxy so the API key never reaches the browser.');
}
boot();
});
$('symbol').addEventListener('change', () => boot());
$('cone').addEventListener('change', (e) => chart?.setOptions({ showCone: (e.target as HTMLInputElement).checked }));
$('trust').addEventListener('change', (e) => chart?.setOptions({ showTrust: (e.target as HTMLInputElement).checked }));
$('dark').addEventListener('click', () => {
  dark = !dark;
  document.body.classList.toggle('dark', dark);
  chart?.setOptions({ theme: dark ? 'dark' : 'light' });
});
$('latest').addEventListener('click', () => chart?.scrollToLatest());

const mock = () => (feed instanceof MockFeed ? feed : undefined);
const fault = (id: string, label: string, fn: (m: MockFeed) => void) =>
  $(id).addEventListener('click', () => {
    const m = mock();
    if (!m) return log('Fault buttons work with the mock feed only.');
    fn(m);
    log(label);
  });
fault('f-drop', 'Dropped the connection for 75 s. Watch: Reconnecting, then a backfill.', (m) => m.dropConnection(75));
fault('f-dup', 'Sent the last tick 5 more times.', (m) => m.sendDuplicates(5));
fault('f-shuffle', 'Holding the next 8 ticks, then delivering them in reverse order.', (m) => m.shuffleNext(8));
fault('f-skip', 'Source skipped 5 minutes of data. A gap should appear.', (m) => m.skipMinutes(5));
fault('f-burst', 'Burst: 50 ticks in one instant (one redraw).', (m) => m.burst(50));
fault('f-bad', 'Sent 3 bad ticks (NaN price, wrong symbol, negative price).', (m) => m.sendBadTicks());

// Leak test: create and destroy 100 charts, then check nothing is left behind.
$('f-leak').addEventListener('click', async () => {
  const box = document.createElement('div');
  box.style.cssText = 'position:absolute;left:-9999px;width:600px;height:300px;';
  document.body.appendChild(box);
  const mem = (performance as any).memory?.usedJSHeapSize;
  const t0 = performance.now();
  for (let i = 0; i < 100; i++) {
    const c = createChart(box, { symbol: 'TEST' });
    c.pushTick({ symbol: 'TEST', price: 100 + i, timestamp: 1_765_600_000 + i });
    c.destroy();
  }
  await new Promise((r) => setTimeout(r, 50));
  const left = box.querySelectorAll('canvas').length;
  box.remove();
  const mem2 = (performance as any).memory?.usedJSHeapSize;
  log(
    `Leak test: 100 charts created and destroyed in ${Math.round(performance.now() - t0)} ms. Canvases left: ${left}.` +
      (mem && mem2 ? ` Heap change: ${((mem2 - mem) / 1e6).toFixed(1)} MB.` : ''),
  );
});

$('destroy').addEventListener('click', () => {
  clearTimeout(seamTimer);
  feed?.stop();
  chart?.destroy();
  chart = undefined;
  setStatus('Destroyed. Every listener, timer and canvas removed.', 'muted');
  log('chart.destroy() called.');
});
$('restart').addEventListener('click', () => boot());

if (STATIC_HOST) {
  const opt = document.querySelector<HTMLOptionElement>('#source option[value="live"]');
  if (opt) {
    opt.disabled = true;
    opt.textContent = 'Twelve Data live (run locally: npm start)';
  }
  log('Hosted demo: mock feed only. Live Twelve Data needs the local proxy so the API key never reaches the browser.');
}
boot();
