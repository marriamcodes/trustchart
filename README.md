# TrustChart

A small, framework-free candlestick chart library for live market data, built for the Twelve Data hackathon.
**Every chart shows you price. TrustChart also shows you how much to trust it.**

- Live candles built from Twelve Data's WebSocket ticks, with REST history and backfill
- Handles duplicates, out-of-order ticks, bad ticks, missing intervals and reconnects
- Pan, zoom, pinch, crosshair, 1m / 5m / 15m / 1h, light and dark
- **Data Trust Layer**: gaps are shown, never hidden; reconnects are marked; every dropped or repaired tick is counted, with the duplicate percentage and how complete the data in view is
- **Uncertainty cone**: Monte Carlo range for the next 20 candles from recent volatility, labelled on screen as "not a forecast"
- **Range stats**: Shift+drag (or long-press and drag) for return, max drawdown, volatility and missing candles
- **Candle-close countdown** under the last price, a feature Kite users have asked Zerodha for
- **Summary strip**: last price, 24h change, high and low, and a plain-language volatility level (Calm / Normal / Elevated vs its own last 24h) via `chart.getSummary()`
- **Plain-language legend and tooltips** on the demo page, so every signal explains itself
- **Timezone label** on the time axis (e.g. UTC+4), so it's clear which clock the candles use
- **Keyboard shortcuts** (click the chart first): ← → pan · + − zoom · 1–4 timeframe · L live · C cone · T trust panel · Esc clear
- 27 KB minified, zero runtime dependencies, canvas rendering

## Why I built this

I invested through Zerodha when I lived in India. I'm not a stock expert, and Zerodha's guides helped me a lot when I compared stocks and decided when to enter. Looking at a chart, I kept asking four simple questions:

- **Is this price fresh?** Is the chart live, or is it showing something stale?
- **Can I trust what I'm seeing?** Did data go missing, or did the connection drop and quietly fill in the gaps?
- **How risky is it right now?** Is the market calm, or moving more than usual?
- **Where could it reasonably go?** Not a prediction, just a sense of the realistic range.

Most charts answer none of these. They show price and assume the data is perfect. I spent four years in data analytics (ZS, Blue Matter, Precision AQ), checking data quality for clients every month, and I learned that the most dangerous data is bad data that looks fine. So I built the chart I wanted as an investor:

| What I looked for | How TrustChart answers it |
| --- | --- |
| Is this price fresh? | "Live · last tick 2s ago" in the trust panel, a "Stale" warning after 10 seconds without data, and a countdown to the candle close |
| Can I trust it? | Missing minutes are hatched and labelled, never invented; reconnects are marked; repeated, late and bad ticks are counted; "in view: 99.4% complete" |
| How risky is it now? | A plain-language volatility badge: Calm, Normal or Elevated compared with the last 24 hours |
| Where could it go? | An uncertainty cone from 500 Monte Carlo simulations, clearly labelled "not a forecast" |
| How did a stretch of time go? | Shift+drag for return, biggest drop (max drawdown) and volatility over any range |
| Comparing stocks | Not built yet: a % comparison overlay (for example BTC vs ETH) is my next step |

Like Zerodha's guides, the chart explains itself: every signal has a one-line meaning on the page, so you don't need a manual.

## Try it

- **Live demo (real Twelve Data stream):** https://trustchart.onrender.com. Free hosting: if it has been idle it takes about a minute to wake up.
- **Static demo (mock feed and fault buttons, no server):** https://marriamcodes.github.io/trustchart/

The key never reaches the browser. On the live deployment it is a server-side secret in the proxy, which only serves BTC/USD and ETH/USD, rate-limits history requests, and shares one Twelve Data connection between all viewers. The static demo has no server, so it runs the mock feed only.

### Deploy your own live copy (Render, free)
Click **New → Blueprint** on render.com, pick this repo (it reads `render.yaml`), and set `TWELVE_DATA_API_KEY` when asked.

## Run it

```bash
npm install
cp .env.example .env        # then paste your Twelve Data key into .env
npm test                    # 19 core tests, plain Node, no browser
npm start                   # builds, then serves http://localhost:8080
```

The demo opens on the **mock feed**, which has buttons to break it on purpose. Switch the source to **Twelve Data live** for real `BTC/USD` ticks (crypto streams on weekends; stock and forex markets don't).
Plain-JS example: `http://localhost:8080/demo/plain.html`.

## API

```js
const chart = TrustChart.createChart(element, { symbol: 'BTC/USD', timeframe: 60, theme: 'dark' });

chart.setHistory(candles);                 // [{time, open, high, low, close, volume?}], UNIX seconds
chart.pushTick({ symbol, price, timestamp, dayVolume });   // each WebSocket price
chart.mergeHistory(candles, { authoritativeFrom });        // heal after a reconnect
chart.setTimeframe(300);                   // rebuilt locally from 1m data, no network call
chart.setFeedStatus('live' | 'reconnecting' | 'offline');
chart.markReconnect(time);
chart.getSummary();                       // last price, 24h change/high/low, volatility level
chart.on('crosshair' | 'range' | 'timeframe', callback);   // returns an unsubscribe function
chart.resize();                            // also automatic (ResizeObserver)
chart.destroy();                           // every listener, timer, frame and canvas removed
```

The chart never opens a socket. Any feed (Twelve Data, a mock, a test harness) drives it through these methods.

## Architecture

```
src/core/       types, CandleStore (tick rules), aggregate      no browser code
src/scale/      TimeScale, PriceScale                           no browser code
src/state/      ChartState -> Frame (what to draw)              no browser code
src/analytics/  Monte Carlo cone, range stats                   no browser code
src/render/     CanvasRenderer (two canvases)                   browser only
src/input/      Pointer Events: mouse, touch, pen               browser only
src/feed/       MockFeed, TwelveDataFeed (talks to the proxy)
server/proxy.js holds the API key; one shared Twelve Data socket
```

Porting to Flutter means rewriting `render/` and `input/` as a CustomPainter and gesture handlers; everything above them is plain data and math. The tests run in Node, which proves the core has no DOM dependency.

## Decisions (what I chose, what I rejected, why)

| Decision | Rejected | Why |
| --- | --- | --- |
| Build candles from ticks in the client | Wait for server candles | Twelve Data's WebSocket sends price ticks only (no OHLC). One rule set then handles live data, backfill and duplicates. |
| Open/close decided by tick **timestamp**, not arrival order | Last-arrived tick wins | A shuffled or reversed stream produces identical candles (tested). |
| Exact-duplicate key = timestamp + price | Dedupe by timestamp only | Two different prices in one second are real; an identical tick can't change OHLC, so dropping it is safe. |
| Store only 1m candles, aggregate up | Fetch each timeframe | Timeframes can never disagree, and switching is instant. |
| Time-proportional x axis | Index axis (TradingView style) | An index axis squeezes gaps away. Here 5 missing minutes take 5 candle widths, hatched and labelled. |
| Show gaps, never fill them | Forward-fill flat candles | Invented candles look like real prices. |
| After reconnect, REST replaces candles in the outage window | Fill only empty minutes | Candles that were live during the drop missed ticks, so they are incomplete. Backfilled candles are drawn lighter. |
| Redraw on `requestAnimationFrame` only when dirty | Redraw per tick | A 50-tick burst causes one redraw, with no flicker and no idle CPU. |
| Two stacked canvases | One canvas | Moving the crosshair never repaints the candles. |
| Fixed-width price axis | Fit to label width | The plot never shifts sideways as prices change length. |
| Seeded Monte Carlo, recomputed once per candle | Recompute per tick | The cone stays still between candles; the forming candle visibly lands inside or outside it. |
| Re-fetch the newest minutes ~70 s after load and merge | Trust the first REST response | Twelve Data REST lags the stream by about a minute, so the join between history and live data would otherwise show a false gap. |
| Countdown and "last tick Xs ago" redraw once a second while live | A separate animation loop | One timer covers stale detection and both labels; nothing runs while offline. |
| One shared upstream socket in the proxy | Browser connects to Twelve Data | The plan allows 3 connections, and the key would be exposed. Subscribes are counted against the 100 events/minute limit. |

## Data hygiene, honestly

- Candle data lives inside the chart's closure: no globals, nothing in the DOM. `getCandles()` returns copies.
- The API key stays in `.env` on the server; the browser only talks to the proxy.
- Rendering is limited to the visible range (binary search), and the store remembers only the last 5,000 tick keys for dedupe.
- **What can't be protected:** anything drawn on screen can be read or screenshotted, and anyone with devtools can read the WebSocket messages from the proxy. Protection of the data itself comes from licensing, not code. (Twelve Data lists external display under its Venture plan; this demo is for judging.)

## More detail

My product reasoning, what I rejected, and what didn't work at first: [docs/thinking-log.md](docs/thinking-log.md).

## Left out on purpose

Drawing tools and a large indicator library (TradingView already does these well, and Twelve Data serves 100+ indicators by REST), order placement, animations, Renko/Kagi chart types, and multi-chart layouts (create several charts instead). Next steps: compare overlay (e.g. BTC vs ETH as %), CSV export of a range for Excel/Sheets users, and corporate-action markers for stocks.

## Known limits

- Ticks older than the loaded history are dropped (counted as "too old").
- Crypto pairs often report no volume; the bottom pane then shows ticks per candle and says so.
- The cone is a statistical illustration of recent volatility, **not a forecast or advice**.
