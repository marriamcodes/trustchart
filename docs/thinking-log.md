# TrustChart: product thinking log

*My product reasoning for the Twelve Data hackathon: the decisions and trade-offs are mine. I drafted and structured this document with AI assistance from my notes (the full AI transcripts are submitted separately).*

---

## 1. Who is this for?

The brief was a live candlestick chart on Twelve Data. Before writing code I asked who would watch it, and where.

I framed it around a trader in Dubai:
- **Time zones.** At UTC+4, a Dubai trader can follow the DFM during the day, US markets in the evening, and crypto at any hour. Charts stay open across sessions, often on mobile networks, which is exactly when feeds drop.
- **Mixed users.** Many traders here are expats used to different broker apps, so the UI can't assume one habit. It stays minimal, with clear labels and a visible timezone.
- **Regulation.** The UAE has several financial regulators (DFSA, SCA, VARA for virtual assets). Anything that looks like a forecast should say clearly that it isn't advice, so the uncertainty cone is labelled "not a forecast" on screen.

## 2. What I bring from using Zerodha Kite

I invested through Zerodha when I lived in India. I'm not a stock expert, and Zerodha's guides helped me most when I compared stocks and decided when to enter.

What Kite gets right is calm: a minimal interface, keyboard shortcuts, and no gamification. Zerodha also uses nudges to protect users; after it added warnings before risky penny-stock trades, penny-stock trading on Kite reportedly fell by more than half. Kite licenses its charts (ChartIQ and TradingView), so its edge is philosophy, not charting.

What I wanted from a chart, as a non-expert, came down to four questions: is this price fresh, can I trust what I'm seeing, how risky is it right now, and where could it reasonably go? Charts show price, but they don't answer those questions.

Zerodha's own support pages also answer questions like "why do charts of the same timeframe look different across platforms?", and Kite users have asked in Zerodha's blog comments for a countdown to candle close. Both shaped what I built.

**Insight:** the hard problem isn't how the chart looks; it's **trust**. Most charts don't show you when their own data is unreliable.

## 3. What my work experience adds

Four years in pharma commercial analytics (ZS, Blue Matter, Precision AQ):
- **Data quality at scale.** At Precision AQ I ran monthly QC across 30 clients' datasets. The most dangerous data is bad data that looks fine, so TrustChart counts and shows every repaired or dropped tick instead of hiding it.
- **Monte Carlo simulation.** At ZS I used Monte Carlo to plan quotas and budgets. The uncertainty cone uses the same idea to show a range rather than a single line.
- **Aggregation.** Rolling 1-minute candles into 5m, 15m and 1h is a GROUP BY on time buckets: everyday SQL work, applied to a chart.

## 4. Reading the constraints

- Twelve Data's WebSocket sends **price ticks, not candles** (its FAQ confirms no OHLC over WebSocket). So I build candles myself, and late, duplicate, out-of-order and missing ticks are my problem.
- The plan allows **3 WebSocket connections** and **100 client events per minute**, and the API key must not reach the browser. That meant a small proxy with **one shared upstream socket**.
- It has to port to Flutter, so the logic can't live in the DOM.
- The brief rules out existing chart libraries and frameworks, so: TypeScript, HTML Canvas, zero runtime dependencies.

## 5. Decisions and what I rejected

| I chose | I rejected | Why |
| --- | --- | --- |
| Tick timestamp decides open/close | Last-arrived tick wins | A shuffled or reversed stream must give the same candle (tested) |
| Time-proportional axis | Index axis | An index axis squeezes outages away; I want gaps visible |
| Show gaps, hatched and labelled | Forward-fill flat candles | An invented candle looks like a real price |
| After reconnect, REST replaces the outage window | Fill only empty minutes | Candles that were live during the drop missed ticks |
| Store 1m only, aggregate up | Fetch each timeframe | Instant switching; timeframes can never disagree |
| Redraw on animation frame, only when changed | Redraw per tick | A 50-tick burst costs one frame; no flicker |
| Two stacked canvases | One canvas | Moving the crosshair never repaints the candles |
| One shared socket in a proxy | Browser connects to Twelve Data | 3-connection limit, and the key would be exposed |
| No drawing tools or indicator library | Feature parity with TradingView | Not my edge, and Twelve Data already serves 100+ indicators by REST |

**What didn't work at first:** my first rule dropped any tick older than the first candle in memory. My own test with a reversed stream caught it: without loaded history, it threw away valid ticks. The rule now applies only to ticks older than the loaded REST history.

## 6. Making trust visible

Correctness is invisible when it works, so I added visible layers:
- **Data Trust Layer:** hatched gaps, reconnect markers, lighter backfilled candles, "last tick Xs ago", a stale warning after 10 seconds, and counters showing how many ticks were received, dropped as duplicates (with the percentage), fixed as late, or rejected as bad. It also shows how complete the data in view is.
- **Uncertainty cone:** 500 seeded Monte Carlo paths, 20 candles ahead, recomputed once per candle so it doesn't flicker. You watch the live candle land inside or outside it.
- **At a glance:** a summary strip with price, 24h change and range, and a volatility level in plain words (Calm / Normal / Elevated, compared with the market's own last 24 hours). It answers "how risky is it right now?" without giving advice. I deliberately left out holdings and P&L: those belong to a broker, not a market-data chart.
- **For traders:** a candle-close countdown, keyboard shortcuts, range stats on Shift+drag, and a timezone label on the axis.

In about 25 minutes of real Twelve Data streaming for BTC/USD, the chart dropped over 500 exact-duplicate ticks without changing a single candle.

## 7. How I tested it

- 19 tests in plain Node (no browser): shuffled and reversed streams, duplicates, late ticks, gaps, backfill, aggregation, zoom anchoring, cone determinism, range stats, market summary.
- A "break it on purpose" mock feed: drop connection, duplicates, shuffle, skip 5 minutes, 50-tick burst, bad ticks.
- A leak test that creates and destroys 100 charts and checks nothing is left behind.
- Manual checks on desktop, phone-sized screens with touch, dark mode, and live Twelve Data.

## 8. What I'd do next

- BTC vs ETH comparison overlay (% change), showing Twelve Data's multi-asset coverage
- CSV export of a selected range, for Excel- and Sheets-heavy finance users
- Corporate-action markers for stocks (dividends, splits)
- In the proxy: per-symbol subscription counting, so many users can share symbols efficiently
- AED display option and a right-to-left-ready layout for the UAE market

## 9. What I learned

I came into this hackathon as a data analyst, not a frontend engineer, and I built it with AI as my pair programmer. What I learned is that in fintech, being honest about the data is a feature, not a disclaimer: showing a gap, a reconnect or a range builds more trust than a chart that looks perfect. And the hardest part of a live chart isn't drawing candles; it's deciding what to do when the data misbehaves.
