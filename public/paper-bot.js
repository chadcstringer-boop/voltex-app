// public/paper-bot.js
//
// VOLTEX paper trading engine — runs entirely in the browser.
// No real money, no Coinbase keys, no live orders. It consumes scanner output
// from /api/scan and simulates LONG trades (shorts wired but disabled by default).
//
// Everything is modeled honestly: entry pays the spread, exits include a fee and
// slippage estimate, so "profit" here means profit AFTER costs — the bar the bot
// must clear before any real trading is ever considered.

(function (global) {
  'use strict';

  // ── Default strategy rules (adjustable from the dashboard) ──
  const DEFAULT_RULES = {
    paperOnly: true,            // hard safety: never place real orders
    shortsEnabled: false,       // shorts are wired but OFF by default

    maxPositionUsd: 25,         // fake position size cap ($10–$25 range)
    maxOpenTrades: 1,           // start with a single position
    leverage: 1,                // no leverage

    // Entry quality
    minMomentum: 45,
    minRelVol: 2,
    maxSpreadPct: 1.0,          // skip anything wider than this at entry
    maxRiskScore: 60,
    avoidRecentListings: true,

    // Exits (percent of entry price)
    stopLossPct: 1.5,           // hard stop ~1–2%
    takeProfitPct: 3.0,         // take profit ~2–5%
    timeStopMinutes: 20,        // bail if no resolution after N minutes

    // Cost model (so paper P/L is realistic)
    feePctPerSide: 0.6,         // Coinbase taker-ish; applied on entry and exit
    slippagePct: 0.1,           // assumed slippage per fill

    // Risk governor
    dailyMaxLossUsd: 5,         // kill switch trips after this much realized loss
    cooldownMinutesAfterLoss: 5,
    neverAverageDown: true,     // documented rule; engine never adds to a loser
  };

  // ── Profitability gate ──────────────────────────────────────────────────
  // The bar paper trading must clear before live trading is even allowed to be
  // considered. These same numbers are enforced server-side in /api/execute.js.
  // Live mode stays off until ALL of these are true (and a human flips the env
  // flag). Adjust to taste — but make them stricter, never looser.
  const LIVE_GATE = {
    minTrades: 30,        // need a meaningful sample, not 3 lucky trades
    minWinRate: 45,       // % wins (with 2:1 reward:risk, ~45% is solidly profitable)
    minNetPnlUsd: 0.01,   // must be net-positive AFTER all fees/slippage
  };

  // ── Execution seam ──────────────────────────────────────────────────────
  // The SAME engine logic runs in paper and (eventually) live. The only thing
  // that changes is which executor fills the order. In v1 there is exactly one
  // executor: the paper simulator below. It is pure, synchronous, and NEVER
  // touches the network — it cannot place a real order even by accident.
  //
  // Phase 2 will add a `live` executor whose submit() POSTs to /api/execute.
  // Because both implement the same submit(order, rules) -> fill contract,
  // going live becomes a config change (mode), not a rewrite.
  const PaperExecutor = {
    mode: 'paper',
    // order: { symbol, side: 'buy'|'sell', price, sizeUsd }
    // returns: { ok, mode, fillPrice, fee, simulated }
    submit(order, rules) {
      const slip = order.price * (rules.slippagePct / 100);
      // Slippage always hurts: you buy a touch higher, sell a touch lower.
      const fillPrice = order.side === 'buy' ? order.price + slip : order.price - slip;
      const fee = order.sizeUsd * (rules.feePctPerSide / 100);
      return { ok: true, mode: 'paper', fillPrice, fee, simulated: true };
    },
  };

  function nowISO() { return new Date().toISOString(); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  class PaperBot {
    constructor(opts = {}) {
      this.rules = Object.assign({}, DEFAULT_RULES, opts.rules || {});
      // Mode is hard-wired to paper in v1. Going live is a deliberate change
      // here AND a server-side env flag — it can never flip on by accident.
      this.mode = 'paper';
      this.executor = opts.executor || PaperExecutor;
      this.state = this._loadState();
    }

    // ── Persistence ──
    _loadState() {
      try {
        const raw = localStorage.getItem('voltex_paperbot');
        if (raw) return JSON.parse(raw);
      } catch (e) {}
      return this._freshState();
    }
    _freshState() {
      return {
        running: false,
        killed: false,
        startedAt: null,
        balanceStart: 1000,         // notional fake bankroll for context
        realizedPnl: 0,
        open: [],                   // open positions
        closed: [],                 // closed trades (the log)
        lastLossAt: null,
        dayKey: this._dayKey(),
        dailyRealized: 0,
        nextId: 1,
      };
    }
    _save() {
      try { localStorage.setItem('voltex_paperbot', JSON.stringify(this.state)); } catch (e) {}
    }
    _dayKey() { return new Date().toISOString().slice(0, 10); }
    _rolloverDay() {
      const k = this._dayKey();
      if (this.state.dayKey !== k) {
        this.state.dayKey = k;
        this.state.dailyRealized = 0;
        this.state.killed = false; // kill switch resets next day
        this._save();
      }
    }

    // ── Controls ──
    start() {
      this._rolloverDay();
      if (this.state.killed) return { ok: false, msg: 'Kill switch active — resets tomorrow' };
      this.state.running = true;
      if (!this.state.startedAt) this.state.startedAt = nowISO();
      this._save();
      return { ok: true, msg: 'Paper bot started' };
    }
    stop() {
      this.state.running = false;
      this._save();
      return { ok: true, msg: 'Paper bot stopped' };
    }
    closeAll(priceMap) {
      let n = 0;
      for (const pos of [...this.state.open]) {
        const px = (priceMap && priceMap[pos.symbol]) || pos.entryPrice;
        this._closePosition(pos, px, 'manual_close');
        n++;
      }
      this._save();
      return { ok: true, msg: `Closed ${n} position(s)`, count: n };
    }
    resetAll() {
      this.state = this._freshState();
      this._save();
      return { ok: true, msg: 'Paper history cleared' };
    }
    updateRules(patch) {
      this.rules = Object.assign({}, this.rules, patch || {});
      // Shorts can never silently enable real trading; paperOnly stays true.
      this.rules.paperOnly = true;
      return this.rules;
    }

    // ── Order routing (the seam) ──
    // Every fill — paper or live — goes through the executor. The engine never
    // computes a fill itself, so the live path will behave identically.
    _submit(symbol, side, price, sizeUsd) {
      return this.executor.submit({ symbol, side, price, sizeUsd }, this.rules);
    }
    // LONG opens with a buy / closes with a sell; SHORT is the mirror.
    _entrySide(direction) { return direction === 'LONG' ? 'buy' : 'sell'; }
    _exitSide(direction) { return direction === 'LONG' ? 'sell' : 'buy'; }

    // ── Core tick: called with latest scanner coins ──
    // coins: array from /api/scan (already scored + classified)
    tick(coins) {
      this._rolloverDay();
      if (!this.state.running || this.state.killed) return this.summary();

      const priceMap = {};
      for (const c of coins) priceMap[c.symbol] = c.price;

      // 1) manage open positions first
      for (const pos of [...this.state.open]) {
        const px = priceMap[pos.symbol];
        if (px == null) continue;
        this._manage(pos, px);
      }

      // 2) consider new entries (longs only unless shorts enabled).
      // Re-check running/killed: managing positions above can trip the kill
      // switch mid-tick, and a killed bot must never open a fresh trade.
      if (this.state.running && !this.state.killed &&
          this.state.open.length < this.rules.maxOpenTrades && !this._inCooldown()) {
        const candidate = this._pickCandidate(coins);
        if (candidate) this._open(candidate);
      }

      this._save();
      return this.summary();
    }

    _inCooldown() {
      if (!this.state.lastLossAt) return false;
      const mins = (Date.now() - new Date(this.state.lastLossAt).getTime()) / 60000;
      return mins < this.rules.cooldownMinutesAfterLoss;
    }

    _pickCandidate(coins) {
      const r = this.rules;
      const wantShort = r.shortsEnabled;
      // already sorted by momentum from the scanner; find first that passes our gates
      for (const c of coins) {
        if (this.state.open.find((p) => p.symbol === c.symbol)) continue; // no stacking
        if (c.spread > r.maxSpreadPct) continue;
        if (c.risk > r.maxRiskScore) continue;
        if (c.relVol < r.minRelVol) continue;
        if (c.momentum < r.minMomentum) continue;
        if (r.avoidRecentListings && c.recentListing) continue;

        if (c.classification === 'LONG') return { coin: c, direction: 'LONG' };
        if (wantShort && c.classification === 'SHORT') return { coin: c, direction: 'SHORT' };
      }
      return null;
    }

    _open({ coin, direction }) {
      const r = this.rules;
      const sizeUsd = r.maxPositionUsd; // fixed cap
      const fill = this._submit(coin.symbol, this._entrySide(direction), coin.price, sizeUsd);
      if (!fill || !fill.ok) return; // executor refused the order — do nothing
      const fillPrice = fill.fillPrice;
      const qty = sizeUsd / fillPrice;
      const entryFee = fill.fee;

      const pos = {
        id: this.state.nextId++,
        symbol: coin.symbol,
        direction,
        entryPrice: +fillPrice.toFixed(8),
        markPrice: +coin.price.toFixed(8),
        qty,
        sizeUsd,
        entryFee: +entryFee.toFixed(4),
        stopPrice: direction === 'LONG'
          ? +(fillPrice * (1 - r.stopLossPct / 100)).toFixed(8)
          : +(fillPrice * (1 + r.stopLossPct / 100)).toFixed(8),
        tpPrice: direction === 'LONG'
          ? +(fillPrice * (1 + r.takeProfitPct / 100)).toFixed(8)
          : +(fillPrice * (1 - r.takeProfitPct / 100)).toFixed(8),
        openedAt: nowISO(),
        reasonOpen: coin.classReason,
      };
      this.state.open.push(pos);
    }

    _manage(pos, currentPrice) {
      pos.markPrice = +currentPrice.toFixed(8);
      const r = this.rules;
      const longish = pos.direction === 'LONG';

      // stop loss
      if (longish ? currentPrice <= pos.stopPrice : currentPrice >= pos.stopPrice) {
        this._closePosition(pos, currentPrice, 'stop_loss');
        return;
      }
      // take profit
      if (longish ? currentPrice >= pos.tpPrice : currentPrice <= pos.tpPrice) {
        this._closePosition(pos, currentPrice, 'take_profit');
        return;
      }
      // time stop
      const heldMin = (Date.now() - new Date(pos.openedAt).getTime()) / 60000;
      if (heldMin >= r.timeStopMinutes) {
        this._closePosition(pos, currentPrice, 'time_stop');
      }
    }

    _closePosition(pos, exitPriceRaw, reason) {
      const exitFill = this._submit(pos.symbol, this._exitSide(pos.direction), exitPriceRaw, pos.sizeUsd);
      const exitPrice = exitFill.fillPrice;
      const exitFee = exitFill.fee;

      // gross P/L by direction
      let gross;
      if (pos.direction === 'LONG') {
        gross = (exitPrice - pos.entryPrice) * pos.qty;
      } else {
        gross = (pos.entryPrice - exitPrice) * pos.qty;
      }
      const pnl = +(gross - pos.entryFee - exitFee).toFixed(4);

      const trade = {
        id: pos.id,
        symbol: pos.symbol,
        direction: pos.direction,
        entryPrice: pos.entryPrice,
        exitPrice: +exitPrice.toFixed(8),
        sizeUsd: pos.sizeUsd,
        qty: pos.qty,
        fees: +(pos.entryFee + exitFee).toFixed(4),
        pnl,
        reason,
        mode: this.mode,          // "paper" in v1; "live" once real execution exists
        openedAt: pos.openedAt,
        closedAt: nowISO(),
      };

      // remove from open, add to closed log
      this.state.open = this.state.open.filter((p) => p.id !== pos.id);
      this.state.closed.unshift(trade);
      if (this.state.closed.length > 500) this.state.closed.pop();

      this.state.realizedPnl = +(this.state.realizedPnl + pnl).toFixed(4);
      this.state.dailyRealized = +(this.state.dailyRealized + pnl).toFixed(4);

      if (pnl < 0) {
        this.state.lastLossAt = nowISO();
        // daily kill switch
        if (-this.state.dailyRealized >= this.rules.dailyMaxLossUsd) {
          this.state.killed = true;
          this.state.running = false;
        }
      }
    }

    // ── Live-readiness gate ──
    // Pure check of whether paper results have cleared the bar. This never
    // enables anything by itself — live trading also needs code (Phase 2) and a
    // server-side env flag. It just tells you "are the numbers good enough yet".
    liveReadiness() {
      const closed = this.state.closed;
      const trades = closed.length;
      const wins = closed.filter((t) => t.pnl > 0).length;
      const winRate = trades ? (wins / trades) * 100 : 0;
      const netPnl = this.state.realizedPnl;
      const checks = {
        trades:  { ok: trades >= LIVE_GATE.minTrades,    value: trades,                  need: LIVE_GATE.minTrades },
        winRate: { ok: winRate >= LIVE_GATE.minWinRate,  value: +winRate.toFixed(1),     need: LIVE_GATE.minWinRate },
        netPnl:  { ok: netPnl >= LIVE_GATE.minNetPnlUsd, value: +netPnl.toFixed(2),      need: LIVE_GATE.minNetPnlUsd },
      };
      const passed = checks.trades.ok && checks.winRate.ok && checks.netPnl.ok;
      return { passed, gate: LIVE_GATE, checks };
    }

    // ── Stats / reporting ──
    summary() {
      const closed = this.state.closed;
      const wins = closed.filter((t) => t.pnl > 0);
      const losses = closed.filter((t) => t.pnl < 0);

      const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);
      const avgWin = wins.length ? sum(wins, (t) => t.pnl) / wins.length : 0;
      const avgLoss = losses.length ? sum(losses, (t) => t.pnl) / losses.length : 0;

      // best/worst coin by total pnl
      const byCoin = {};
      for (const t of closed) {
        byCoin[t.symbol] = (byCoin[t.symbol] || 0) + t.pnl;
      }
      let bestCoin = null, worstCoin = null;
      for (const [sym, p] of Object.entries(byCoin)) {
        if (bestCoin == null || p > byCoin[bestCoin]) bestCoin = sym;
        if (worstCoin == null || p < byCoin[worstCoin]) worstCoin = sym;
      }

      // longest losing streak
      let streak = 0, worstStreak = 0;
      for (const t of [...closed].reverse()) {
        if (t.pnl < 0) { streak++; worstStreak = Math.max(worstStreak, streak); }
        else streak = 0;
      }

      const totalFees = sum(closed, (t) => t.fees || 0);

      return {
        mode: this.mode,
        running: this.state.running,
        killed: this.state.killed,
        rules: this.rules,
        liveReadiness: this.liveReadiness(),
        realizedPnl: +this.state.realizedPnl.toFixed(2),
        dailyRealized: +this.state.dailyRealized.toFixed(2),
        totalTrades: closed.length,
        wins: wins.length,
        losses: losses.length,
        winRate: closed.length ? +((wins.length / closed.length) * 100).toFixed(1) : 0,
        avgWin: +avgWin.toFixed(2),
        avgLoss: +avgLoss.toFixed(2),
        bestCoin,
        worstCoin,
        worstLosingStreak: worstStreak,
        totalFeesPaid: +totalFees.toFixed(2),
        openPositions: clone(this.state.open),
        closedTrades: clone(this.state.closed),
      };
    }
  }

  global.VoltexPaperBot = PaperBot;
  global.VOLTEX_DEFAULT_RULES = DEFAULT_RULES;
  global.VOLTEX_LIVE_GATE = LIVE_GATE;
  global.VOLTEX_PaperExecutor = PaperExecutor;

  // Node/CommonJS export so the engine can be unit-tested headlessly too.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { PaperBot, DEFAULT_RULES, LIVE_GATE, PaperExecutor };
  }
})(typeof window !== 'undefined' ? window : globalThis);
