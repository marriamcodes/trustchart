// Tiny proxy + static server. Holds the Twelve Data API key so the browser never sees it.
//
//   node server/proxy.js            then open http://localhost:8080
//
// - Serves the demo page and the built library.
// - GET /api/history  -> Twelve Data REST /time_series (1min, UTC), normalised to {time, open, high, low, close, volume}
// - WS  /ws           -> ONE shared upstream WebSocket to Twelve Data, fanned out to every browser tab.
//   Your plan allows 3 WebSocket connections, so the browser must never connect to Twelve Data directly.
//   Subscribe events are counted (limit: 100 per minute) and sent once per symbol per upstream connection.

require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocket, WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 8080);
const KEY = process.env.TWELVE_DATA_API_KEY || '';
const ROOT = path.join(__dirname, '..');
const TD_REST = 'https://api.twelvedata.com';
const TD_WS = 'wss://ws.twelvedata.com/v1/quotes/price';
// Public deployments: only these symbols may use the key, and history requests are rate-limited.
const ALLOWED = new Set(
  (process.env.ALLOWED_SYMBOLS || 'BTC/USD,ETH/USD').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean),
);
const HISTORY_PER_MIN = Number(process.env.HISTORY_PER_MIN || 20);
const hits = new Map(); // ip -> timestamps of recent history requests
function allowHistory(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  if (list.length >= HISTORY_PER_MIN) return false;
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear(); // bounded memory
  return true;
}

if (!KEY) console.warn('[proxy] No TWELVE_DATA_API_KEY in .env: live mode disabled, mock feed still works.');

// ------------------------------------------------------------------ static files
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.json': 'application/json' };
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/demo/index.html';
  const file = path.normalize(path.join(ROOT, p));
  const allowed = [path.join(ROOT, 'demo'), path.join(ROOT, 'dist')];
  if (!allowed.some((dir) => file.startsWith(dir + path.sep))) {
    res.writeHead(404).end('Not found');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) return res.writeHead(404).end('Not found');
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

// ------------------------------------------------------------------ REST history
function tdDate(sec) {
  return new Date(sec * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

async function history(req, res) {
  const q = new URL(req.url, 'http://x').searchParams;
  const symbol = q.get('symbol') || 'BTC/USD';
  const send = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (!KEY) return send(503, { message: 'No API key configured on the server (.env)' });
  if (!ALLOWED.has(symbol.toUpperCase())) return send(400, { message: `Symbol not enabled on this server. Try: ${[...ALLOWED].join(', ')}` });
  if (!allowHistory(req)) return send(429, { message: 'Too many history requests, wait a minute.' });
  const params = new URLSearchParams({ symbol, interval: '1min', timezone: 'UTC', order: 'asc', apikey: KEY });
  if (q.get('start')) params.set('start_date', tdDate(Number(q.get('start'))));
  params.set('outputsize', String(Math.min(5000, Number(q.get('outputsize') || 5000))));
  try {
    const r = await fetch(`${TD_REST}/time_series?${params}`);
    const body = await r.json();
    if (body.status === 'error') return send(502, { message: `Twelve Data: ${body.message}` });
    const candles = (body.values || []).map((v) => ({
      time: Date.parse(v.datetime.replace(' ', 'T') + 'Z') / 1000,
      open: Number(v.open),
      high: Number(v.high),
      low: Number(v.low),
      close: Number(v.close),
      volume: v.volume !== undefined ? Number(v.volume) : 0,
    }));
    send(200, { symbol, candles });
  } catch (e) {
    send(502, { message: `History request failed: ${e.message}` });
  }
}

// ------------------------------------------------------------------ upstream WebSocket (one, shared)
const clients = new Set(); // { ws, symbol }
const subscribed = new Set();
let upstream = null;
let upstreamLive = false;
let wasLiveBefore = false;
let attempt = 0;
let retryTimer = null;
let heartbeatTimer = null;
let idleTimer = null;
const sentEvents = []; // timestamps of client->server events, to respect 100/minute

function broadcast(msg, symbol) {
  const data = JSON.stringify(msg);
  for (const c of clients) if (!symbol || c.symbol === symbol) c.ws.readyState === WebSocket.OPEN && c.ws.send(data);
}

function sendEvent(obj) {
  const now = Date.now();
  while (sentEvents.length && now - sentEvents[0] > 60_000) sentEvents.shift();
  if (obj.action !== 'heartbeat' && sentEvents.length >= 90) {
    console.warn('[proxy] Event budget almost used (100/min). Skipping', obj.action);
    return false;
  }
  if (obj.action !== 'heartbeat') sentEvents.push(now);
  upstream.send(JSON.stringify(obj));
  return true;
}

function subscribe(symbol) {
  if (!upstreamLive || subscribed.has(symbol)) return;
  if (sendEvent({ action: 'subscribe', params: { symbols: symbol } })) subscribed.add(symbol);
}

function connectUpstream() {
  if (!KEY || upstream) return;
  console.log('[proxy] Connecting to Twelve Data WebSocket…');
  upstream = new WebSocket(`${TD_WS}?apikey=${KEY}`);
  upstream.on('open', () => {
    console.log('[proxy] Upstream connected');
    upstreamLive = true;
    attempt = 0;
    subscribed.clear();
    for (const c of clients) subscribe(c.symbol);
    heartbeatTimer = setInterval(() => upstreamLive && sendEvent({ action: 'heartbeat' }), 10_000);
    broadcast({ type: 'status', status: 'live' });
    if (wasLiveBefore) broadcast({ type: 'upstream-reconnected' });
    wasLiveBefore = true;
  });
  upstream.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (m.event === 'price') {
      const tick = { symbol: m.symbol, price: Number(m.price), timestamp: Number(m.timestamp) };
      if (m.day_volume !== undefined) tick.dayVolume = Number(m.day_volume);
      broadcast({ type: 'tick', tick }, m.symbol);
    } else if (m.event === 'subscribe-status') {
      console.log('[proxy] subscribe-status', JSON.stringify({ success: m.success, fails: m.fails }));
      if (m.fails && m.fails.length) broadcast({ type: 'status', status: 'offline', detail: `Subscribe failed: ${JSON.stringify(m.fails)}` });
    } else if (m.event !== 'heartbeat') {
      console.log('[proxy] upstream event', raw.toString().slice(0, 200));
    }
  });
  const down = (why) => {
    if (!upstream) return;
    console.warn('[proxy] Upstream down:', why);
    clearInterval(heartbeatTimer);
    upstream.removeAllListeners();
    try {
      upstream.terminate();
    } catch {}
    upstream = null;
    upstreamLive = false;
    subscribed.clear();
    if (clients.size === 0) return;
    broadcast({ type: 'status', status: 'reconnecting', detail: 'Twelve Data connection lost' });
    const wait = Math.min(30_000, 1000 * 2 ** attempt++);
    retryTimer = setTimeout(connectUpstream, wait);
  };
  upstream.on('close', (code) => down(`closed (${code})`));
  upstream.on('error', (e) => down(e.message));
}

function closeUpstream() {
  clearTimeout(retryTimer);
  clearInterval(heartbeatTimer);
  if (upstream) {
    upstream.removeAllListeners();
    upstream.close();
  }
  upstream = null;
  upstreamLive = false;
  wasLiveBefore = false;
  subscribed.clear();
  console.log('[proxy] Upstream closed (no browser tabs open)');
}

// ------------------------------------------------------------------ server
const server = http.createServer((req, res) => {
  if (req.url === '/healthz') return res.writeHead(200).end('ok');
  if (req.url.startsWith('/api/history')) return history(req, res);
  serveStatic(req, res);
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (!req.url.startsWith('/ws')) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  const symbol = (new URL(req.url, 'http://x').searchParams.get('symbol') || 'BTC/USD').toUpperCase();
  if (!ALLOWED.has(symbol)) {
    ws.send(JSON.stringify({ type: 'status', status: 'offline', detail: `Symbol not enabled on this server. Try: ${[...ALLOWED].join(', ')}` }));
    ws.close();
    return;
  }
  const client = { ws, symbol };
  clients.add(client);
  clearTimeout(idleTimer);
  if (!KEY) {
    ws.send(JSON.stringify({ type: 'status', status: 'offline', detail: 'No API key on the server' }));
  } else if (!upstream) {
    connectUpstream();
    ws.send(JSON.stringify({ type: 'status', status: 'reconnecting', detail: 'connecting to Twelve Data' }));
  } else {
    subscribe(symbol);
    ws.send(JSON.stringify({ type: 'status', status: upstreamLive ? 'live' : 'reconnecting' }));
  }
  ws.on('close', () => {
    clients.delete(client);
    // Free the Twelve Data connection 60 s after the last tab closes (you have only 3).
    if (clients.size === 0) idleTimer = setTimeout(closeUpstream, 60_000);
  });
});

process.on('SIGINT', () => {
  closeUpstream();
  process.exit(0);
});

// If the port is busy (e.g. an old proxy still running), try the next few ports.
let port = PORT;
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && port < PORT + 10) {
    console.warn(`[proxy] Port ${port} is busy, trying ${port + 1}…`);
    port += 1;
    setTimeout(() => server.listen(port), 100);
  } else {
    console.error('[proxy] Could not start:', e.message);
    process.exit(1);
  }
});
server.listen(port, () => console.log(`[proxy] Demo on http://localhost:${port}`));
