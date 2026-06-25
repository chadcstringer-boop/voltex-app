# VOLTEX

Personal Coinbase market scanner + paper-trading dashboard, built as the **safe
first step toward automated real-money trading**.

**Phase 1 (this build) is paper trading only.** No Coinbase API keys, no live
orders. The goal of Phase 1 is to prove a strategy makes *real profit after fees,
spread, and slippage* before a single dollar is ever at risk. The live-execution
seam is built and stubbed so that going live later is a config change, not a
rewrite.

## What it does

- **Scanner** (`/api/scan`) runs server-side on Vercel, fetches real Coinbase
  Exchange data (no browser CORS issues), scores each pair, and classifies it:
  - `LONG` — strong mover still breaking upward
  - `SHORT` — overextended mover starting to fail
  - `NO_TRADE` — moving but messy / wide spread / illiquid / risky / recent listing
- **Strategy engine** (`/public/paper-bot.js`) runs in your browser. It consumes
  the scanner output, decides entries/exits, and routes every order through an
  **executor**. In v1 the only executor is the paper simulator. It only acts on
  clean `LONG` setups (shorts are wired but OFF by default) and logs every trade.
- **Execution adapter** (`/api/execute.js`) — the seam to a real exchange. In v1
  it's a **safe stub** that can never place a real order. It's where Coinbase
  Advanced Trade order placement will live in Phase 2.
- **Dashboard** (`/index.html`) — start/stop, scan now, close all, live stats,
  scanner view, rules, and a **Live Readiness Gate**.

## Project structure

```
/api/scan.js          Coinbase scanner (Vercel serverless function)
/api/execute.js       Execution adapter — SAFE STUB in v1, never trades live
/public/index.html    Dashboard UI (served at /)
/public/paper-bot.js  Browser strategy + paper trade engine (served at /paper-bot.js)
/tests/               Browser-based engine test suite (not deployed-critical)

(Vercel serves the `public/` directory at the site root, and `/api/*` as
serverless functions. That's why index.html lives in public/.)
/package.json
/vercel.json
/README.md
```

## Deploy (one time)

1. Go to https://vercel.com and sign up (free).
2. "Add New… → Project" and import this repo (or drag the folder onto the dashboard).
3. Framework preset: **Other**. No build command needed. Click **Deploy**.
4. You'll get a URL like `https://voltex-xxx.vercel.app`.

## First run

1. Open your Vercel URL on your phone (or any browser).
2. Go to the **Rules** tab → paste your scan endpoint:
   `https://voltex-xxx.vercel.app/api/scan` → **Save URL**.
3. Tap **Scan Now** — you should see live Coinbase coins with LONG/SHORT/NO TRADE tags.
4. Tap **Start Bot** — it paper-trades LONG setups automatically (re-scans every 60s).

Add to your phone's home screen (Share → Add to Home Screen) to use it like an app.

## Scanner API options

```
/api/scan
/api/scan?onlyMovers=true
/api/scan?onlyMovers=true&minChange=10
/api/scan?symbols=BTC-USD,ETH-USD,SOL-USD
```

Returns JSON: price, 24h change, volume, relative volume (uses 30-day avg when
available), spread, liquidity, risk, momentum, recent-listing flag, plus the
classification and the list of any symbols that failed to fetch.

## Default strategy rules (editable in `public/paper-bot.js`)

- Paper only · no leverage
- Max position $25 · max 1 open trade
- Only acts on a clean `LONG` (never buys just because price is up)
- Stop loss 1.5% · take profit 3.0% · time stop 20 min
- Skip wide spreads (>1%), low liquidity, high risk, recent listings
- Fees 0.6%/side + 0.1% slippage modeled into every trade — **P/L is after costs**
- Daily kill switch after $5 of realized loss · cooldown after a loss · never averages down

## Closed-trade log shape

Every closed trade is logged as:

```json
{ "symbol": "...", "direction": "LONG|SHORT", "entryPrice": 0, "exitPrice": 0,
  "sizeUsd": 0, "pnl": 0, "reason": "...", "mode": "paper", "openedAt": "...", "closedAt": "..." }
```

`mode` is `"paper"` in v1 and will be `"live"` once real execution exists.

## Tests

`tests/engine-test.html` runs the engine headless in a browser (no Node needed):
entry, stop, take profit, time stop, kill switch, shorts-stay-off,
paper-can't-place-real-orders, and trade-log shape. To run locally you can serve
the folder with `tests/serve.ps1` and open `/tests/engine-test.html` — a green
"ALL TESTS PASSED" banner means the engine is sound.

## The road to real money (and the gate that controls it)

- **Phase 1 (this build):** paper trading. Prove profitability after costs.
- **Phase 2:** implement `api/execute.js` against Coinbase Advanced Trade; paper-test
  the live code path with tiny amounts.
- **Phase 3:** enable live with $10–$25 **limit** orders, one position, all the same guardrails.
- **Phase 4:** only if Phase 3 holds — scale size, consider Kraken for shorting/margin, add shorts.

### Live Readiness Gate (the bar before real money)

Live trading is refused until **all** of these are true. They're enforced in two
places (`VOLTEX_LIVE_GATE` in `public/paper-bot.js` and `getGate()` in
`api/execute.js`) and shown on the Rules tab:

| Criterion | Default threshold | Why |
|---|---|---|
| Closed trades | **≥ 30** | A meaningful sample, not a few lucky trades |
| Win rate | **≥ 45%** | With ~2:1 reward:risk, 45% is solidly profitable |
| Net P/L after fees | **> $0** | Must be net-positive once all costs are paid |

Make these stricter, never looser. Even when they pass, going live ALSO requires:

1. Writing the real order code in `api/execute.js` (Phase 2),
2. Setting `LIVE_TRADING_ENABLED=true` in Vercel env vars,
3. Adding trade-only Coinbase API keys (no withdrawal permissions).

Until all of that is deliberately done, **no real order is possible.**
