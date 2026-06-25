// api/execute.js
//
// VOLTEX execution adapter — THE SEAM between the strategy engine and a real
// exchange. In v1 this is a STUB. It never contacts Coinbase and cannot place a
// real order under any circumstances. Its job right now is to lock down the
// interface so that "going live" later is a configuration change, not a rewrite.
//
// HOW LIVE WILL WORK (Phase 2 — intentionally NOT implemented here):
//   1. Set Vercel env vars (Project → Settings → Environment Variables):
//        LIVE_TRADING_ENABLED = true
//        COINBASE_API_KEY     = <Advanced Trade key, trade-only, NO withdraw>
//        COINBASE_API_SECRET  = <secret>
//   2. Replace the marked TODO block below with a signed Coinbase Advanced Trade
//      LIMIT order call.
//   3. Even then, every guardrail in this file still applies.
//
// Until LIVE_TRADING_ENABLED === 'true' AND the real code below is written, this
// endpoint refuses to do anything but report status and validate orders.

// ── Safety limits (hard-coded; not overridable from the client) ──
const SAFETY = {
  minOrderUsd: 10,            // no dust
  maxOrderUsd: 25,            // small money only, by design
  allowedTypes: ['limit'],   // limit only (market reserved for emergency exits)
  allowMarket: false,        // off in v1
  maxLeverage: 1,            // never any leverage
};

// ── Profitability gate (MUST mirror VOLTEX_LIVE_GATE in public/paper-bot.js) ──
// Live trading is refused unless paper results have cleared ALL of these.
// Env vars can only make the gate STRICTER in practice — defaults are the floor.
function getGate() {
  return {
    minTrades: numEnv('GATE_MIN_TRADES', 30),
    minWinRate: numEnv('GATE_MIN_WIN_RATE', 45),     // percent
    minNetPnlUsd: numEnv('GATE_MIN_NET_PNL', 0.01),  // net positive after fees
  };
}
function numEnv(name, dflt) {
  const v = parseFloat(process.env[name]);
  return Number.isFinite(v) ? v : dflt;
}

function liveEnabled() {
  return process.env.LIVE_TRADING_ENABLED === 'true';
}
function haveKeys() {
  return Boolean(process.env.COINBASE_API_KEY && process.env.COINBASE_API_SECRET);
}

// Validate a proposed order against the hard safety limits.
function validateOrder(order) {
  const errors = [];
  if (!order || typeof order !== 'object') return { ok: false, errors: ['no order body'] };

  const { symbol, side, type, sizeUsd } = order;
  if (!symbol || !/^[A-Z0-9]+-USD$/.test(String(symbol))) errors.push('symbol must look like BTC-USD');
  if (!['buy', 'sell'].includes(side)) errors.push('side must be buy or sell');

  const t = String(type || 'limit').toLowerCase();
  if (!SAFETY.allowedTypes.includes(t)) {
    if (t === 'market' && !SAFETY.allowMarket) errors.push('market orders are disabled (limit only, except emergency exits)');
    else errors.push(`order type "${t}" not allowed`);
  }

  const usd = Number(sizeUsd);
  if (!Number.isFinite(usd)) errors.push('sizeUsd must be a number');
  else if (usd < SAFETY.minOrderUsd) errors.push(`sizeUsd below min $${SAFETY.minOrderUsd}`);
  else if (usd > SAFETY.maxOrderUsd) errors.push(`sizeUsd above max $${SAFETY.maxOrderUsd}`);

  if (order.leverage != null && Number(order.leverage) > SAFETY.maxLeverage) errors.push('leverage not allowed');

  return { ok: errors.length === 0, errors };
}

// Check whether paper stats (sent by the client) clear the profitability gate.
function checkGate(stats) {
  const gate = getGate();
  const trades = Number(stats?.totalTrades) || 0;
  const winRate = Number(stats?.winRate) || 0;
  const netPnl = Number(stats?.realizedPnl) || 0;
  const checks = {
    trades:  { ok: trades >= gate.minTrades,    value: trades,  need: gate.minTrades },
    winRate: { ok: winRate >= gate.minWinRate,  value: winRate, need: gate.minWinRate },
    netPnl:  { ok: netPnl >= gate.minNetPnlUsd, value: netPnl,  need: gate.minNetPnlUsd },
  };
  return { passed: checks.trades.ok && checks.winRate.ok && checks.netPnl.ok, gate, checks };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  const status = {
    mode: 'paper',                 // v1 is ALWAYS paper at this endpoint
    liveImplemented: false,        // the real order code does not exist yet
    liveTradingEnabledFlag: liveEnabled(),
    coinbaseKeysPresent: haveKeys(),
    safety: SAFETY,
    gate: getGate(),
  };

  // GET → report status only.
  if (req.method === 'GET') {
    res.status(200).json({
      ok: true,
      ...status,
      message: 'VOLTEX execute adapter is a safe stub. No real orders are possible in this version.',
    });
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'method not allowed' });
    return;
  }

  // POST → dry-run an order. We validate and gate-check it, then ALWAYS refuse
  // to actually place it in v1. This lets the live code path be exercised safely.
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};

  const order = body.order || {};
  const stats = body.paperStats || {};

  const validation = validateOrder(order);
  const gate = checkGate(stats);

  // ── The four locks that must ALL be open before a real order could fire ──
  const blockers = [];
  if (status.mode !== 'live') blockers.push('engine mode is paper');
  if (!liveEnabled()) blockers.push('LIVE_TRADING_ENABLED env flag is not "true"');
  if (!haveKeys()) blockers.push('Coinbase API keys are not configured');
  if (!status.liveImplemented) blockers.push('live order code is not implemented in this version');
  if (!validation.ok) blockers.push('order failed safety validation');
  if (!gate.passed) blockers.push('paper results have not cleared the profitability gate');

  // In v1, blockers is never empty. This is the safety stop.
  if (blockers.length > 0) {
    res.status(200).json({
      ok: true,
      placed: false,
      simulatedOnly: true,
      reason: 'Live trading is locked. ' + blockers.join('; ') + '.',
      blockers,
      validation,
      gate,
      wouldHaveSent: validation.ok
        ? { ...order, type: String(order.type || 'limit').toLowerCase() }
        : null,
    });
    return;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TODO (PHASE 2): real Coinbase Advanced Trade LIMIT order goes here.
  // This code is UNREACHABLE in v1 because `liveImplemented` is false above.
  //   - Sign the request with COINBASE_API_KEY / COINBASE_API_SECRET
  //   - POST a small LIMIT order ($10–$25), no leverage, no withdrawal scope
  //   - Return the real fill so the engine logs it with mode: "live"
  // ─────────────────────────────────────────────────────────────────────────
  res.status(501).json({ ok: false, placed: false, error: 'live execution not implemented' });
}
