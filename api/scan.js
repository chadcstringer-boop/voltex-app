// api/scan.js
//
// VOLTEX market scanner — runs server-side on Vercel so the browser never deals
// with CORS or Coinbase rate limits. Fetches real Coinbase Exchange data, scores
// each pair, classifies it LONG / SHORT / NO_TRADE, and returns clean JSON.
//
// Endpoints:
//   /api/scan
//   /api/scan?onlyMovers=true
//   /api/scan?onlyMovers=true&minChange=10
//   /api/scan?symbols=BTC-USD,ETH-USD,SOL-USD
//
// Deploy: place at /api/scan.js — Vercel auto-exposes it at /api/scan

const COINBASE_API = 'https://api.exchange.coinbase.com';

// Default universe — Coinbase-listed USD pairs that tend to show real movement.
const DEFAULT_UNIVERSE = [
  'BTC-USD', 'ETH-USD', 'SOL-USD', 'DOGE-USD', 'SHIB-USD', 'PEPE-USD', 'BONK-USD',
  'WIF-USD', 'AVAX-USD', 'XRP-USD', 'LINK-USD', 'SUI-USD', 'APT-USD', 'ARB-USD',
  'OP-USD', 'INJ-USD', 'SEI-USD', 'RENDER-USD', 'FET-USD', 'NEAR-USD',
];

const DEFAULT_MIN_CHANGE = 15; // % 24h move to be considered a "mover"

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// fetch with a hard timeout so one slow pair can't hang the whole scan
async function fetchWithTimeout(url, ms = 6000) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return res;
  } finally {
    clearTimeout(t);
  }
}

async function fetchPair(id) {
  try {
    const [statsRes, tickerRes] = await Promise.all([
      fetchWithTimeout(`${COINBASE_API}/products/${id}/stats`),
      fetchWithTimeout(`${COINBASE_API}/products/${id}/ticker`),
    ]);
    if (!statsRes.ok) return { id, error: `stats ${statsRes.status}` };
    if (!tickerRes.ok) return { id, error: `ticker ${tickerRes.status}` };
    const stats = await statsRes.json();
    const ticker = await tickerRes.json();
    return { id, stats, ticker };
  } catch (e) {
    return { id, error: e.name === 'AbortError' ? 'timeout' : e.message };
  }
}

function scorePair({ id, stats, ticker }) {
  const open = parseFloat(stats.open) || 0;
  const last = parseFloat(stats.last) || parseFloat(ticker.price) || 0;
  const high = parseFloat(stats.high) || last;
  const low = parseFloat(stats.low) || last;
  const volumeBase = parseFloat(stats.volume) || 0;          // 24h base volume
  const volume30Base = parseFloat(stats.volume_30day) || 0;  // 30-day base volume
  const volumeUSD = volumeBase * last;

  const change24h = open > 0 ? ((last - open) / open) * 100 : 0;

  // Real bid/ask spread from the live order book
  const bid = parseFloat(ticker.bid) || last;
  const ask = parseFloat(ticker.ask) || last;
  const spread = bid > 0 ? ((ask - bid) / bid) * 100 : 5;

  // Relative volume — prefer real 30-day average when available, fall back to
  // a range-based estimate otherwise.
  let relVol;
  if (volume30Base > 0) {
    const avgDaily = volume30Base / 30;
    relVol = avgDaily > 0 ? volumeBase / avgDaily : 1;
  } else {
    const rangePct = last > 0 ? ((high - low) / last) * 100 : 0;
    relVol = (volumeUSD / 200000) * (rangePct / 10 + 0.5);
  }
  relVol = Math.max(0.1, Math.min(25, relVol));

  // Position within today's range: where is price between low(0) and high(1)?
  // Near the top = still strong (LONG-ish). Near the bottom after a big up move
  // = failing/fading (SHORT-ish).
  const rangePos = high > low ? (last - low) / (high - low) : 0.5;

  // Liquidity score
  let liquidity = 50;
  if (volumeUSD >= 10_000_000) liquidity += 40;
  else if (volumeUSD >= 5_000_000) liquidity += 30;
  else if (volumeUSD >= 1_000_000) liquidity += 20;
  else if (volumeUSD >= 500_000) liquidity += 10;
  else liquidity -= 20;
  liquidity -= Math.min(30, spread * 6);
  liquidity = Math.max(0, Math.min(100, liquidity));

  // Risk score (higher = more dangerous)
  let risk = 0;
  if (volumeUSD < 100_000) risk += 30;
  else if (volumeUSD < 500_000) risk += 15;
  else if (volumeUSD < 1_000_000) risk += 5;
  if (Math.abs(change24h) > 100 && relVol < 5) risk += 25;
  else if (Math.abs(change24h) > 50 && relVol < 3) risk += 15;
  if (spread > 5) risk += 20;
  else if (spread > 3) risk += 10;
  else if (spread > 2) risk += 5;
  if (liquidity < 20) risk += 20;
  else if (liquidity < 40) risk += 10;
  risk = Math.min(100, risk);

  // Momentum score
  let momentum = 0;
  if (change24h >= DEFAULT_MIN_CHANGE) momentum = Math.min(50, ((change24h - DEFAULT_MIN_CHANGE) / 35) * 50);
  const volBonus = Math.min(30, ((relVol - 1) / 9) * 30);
  const qualBonus = Math.max(0, ((liquidity - 40) / 60) * 15);
  const spreadPen = Math.min(15, spread * 3);
  momentum = Math.max(0, Math.min(100, momentum + volBonus + qualBonus - spreadPen));

  const recentListing = volumeUSD < 200_000;

  // ── Classification: LONG candidate / SHORT candidate / NO_TRADE ──
  // The point is to NOT just buy because something is up 15%.
  let classification = 'NO_TRADE';
  let classReason = 'moving but messy';

  const qualityOK = spread <= 2 && liquidity >= 40 && risk < 70 && !recentListing;

  if (!qualityOK) {
    classification = 'NO_TRADE';
    classReason = spread > 2 ? 'spread too wide'
      : liquidity < 40 ? 'liquidity too low'
      : risk >= 70 ? 'risk too high'
      : recentListing ? 'recent listing' : 'failed quality gate';
  } else if (change24h >= DEFAULT_MIN_CHANGE && rangePos >= 0.6 && relVol >= 2) {
    // Strong mover still trading near the top of its range with volume = breaking up
    classification = 'LONG';
    classReason = 'strong mover still breaking upward';
  } else if (change24h >= 30 && rangePos <= 0.35 && relVol >= 2) {
    // Big move but now near the lows of the range = overextended and failing
    classification = 'SHORT';
    classReason = 'overextended mover starting to fail';
  } else {
    classification = 'NO_TRADE';
    classReason = change24h < DEFAULT_MIN_CHANGE ? 'not enough movement' : 'mover but no clean setup';
  }

  return {
    symbol: id,
    name: id.replace('-USD', ''),
    price: last,
    change24h: +change24h.toFixed(2),
    volume: +volumeUSD.toFixed(0),
    relVol: +relVol.toFixed(2),
    spread: +spread.toFixed(3),
    liquidity: +liquidity.toFixed(1),
    risk: +risk.toFixed(1),
    momentum: +momentum.toFixed(1),
    rangePos: +rangePos.toFixed(2),
    recentListing,
    classification,
    classReason,
  };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  // ── Query params ──
  const q = req.query || {};
  const onlyMovers = q.onlyMovers === 'true' || q.onlyMovers === '1';
  const minChange = q.minChange != null ? parseFloat(q.minChange) : DEFAULT_MIN_CHANGE;
  const universe = q.symbols
    ? String(q.symbols).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    : DEFAULT_UNIVERSE;

  try {
    const scored = [];
    const failed = [];

    // Sequential with a short delay — stays under Coinbase's ~3 req/sec public limit.
    for (const id of universe) {
      const result = await fetchPair(id);
      if (result.error) {
        failed.push({ symbol: id, error: result.error });
      } else {
        scored.push(scorePair(result));
      }
      await delay(120);
    }

    let coins = scored;
    if (onlyMovers) {
      coins = coins.filter((c) => Math.abs(c.change24h) >= minChange);
    }

    // Sort by momentum (highest first), not hardcoded order
    coins.sort((a, b) => b.momentum - a.momentum);

    res.setHeader('Cache-Control', 's-maxage=20, stale-while-revalidate=40');
    res.status(200).json({
      ok: true,
      source: 'coinbase',
      fetchedAt: new Date().toISOString(),
      params: { onlyMovers, minChange, symbolCount: universe.length },
      count: coins.length,
      failedCount: failed.length,
      failed,         // failed symbols are returned, not silently dropped
      coins,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
}
