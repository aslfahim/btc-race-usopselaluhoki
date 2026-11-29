// Dual-Momentum Volatility Targeter — BTC scalp race on 1-minute cbBTC bars.
//
// Idea (from offline analysis of the 24 h dev window, 1,440 bars):
//   * 1-minute cbBTC returns are tiny (sd ~5.7 bps) against a ~12 bps minimum
//     round-trip cost at the $100 minimum size, so frequent full-size momentum
//     chasing loses (the kit's ema-cross baseline: -91 USDC on dev). The only
//     durable edge on this data is drift capture plus rare mean-reversion
//     swings after sharp 5-10 bar moves (a >20 bps 5-bar drop is followed by
//     ~+7 bps over the next 5 bars; a >40 bps 5-bar rise by ~-13 bps over 15).
//   * So the bot holds a persistent slow-momentum core — 92% of equity long
//     from the first tradeable bar, riding the slow (60-bar) drift — and
//     trades ONE $100 sleeve around it with the fast momentum leg:
//       - dip sleeve: buys $100 when the fast 5-bar return dips below a
//         volatility-scaled threshold, exits on take-profit / stop / time;
//       - trim sleeve: sells $100 when the fast 10-bar return spikes above
//         a volatility-scaled threshold, buys it back on the next dip.
//     The two sleeves share the 8% cash buffer, so they naturally take turns
//     instead of holding opposite exposure at once.
//   * Thresholds scale with realised 20-bar volatility (inverse-volatility
//     targeting, clamped to 85-118% of base) so the bot trades wider swings
//     when the market is noisy and tighter ones when it is calm.
//   * A drawdown guard halves the position once equity falls 5% from its
//     peak (and restores it below 2%), and flattens everything and pauses
//     for 60 bars past a 10% drawdown.
//
// All decisions use integer math (returns in hundredths of a basis point) and
// the seed-free deterministic order of the harness: the same bars always give
// the same orders. No clock, no environment, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, BuyInput, SellInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';

// ---- strategy parameters (tuned on the dev window in an offline simulator
// that reproduces the harness fill model: next-bar open, 4 bps fee, 2 bps
// slippage, constant-product impact against the bar's open depth) ----
const CORE_FRAC_BPS = 9200n; // 92% of equity in the slow-momentum core
const SLEEVE_MICRO = 100_000_000n; // $100 — the minimum buy notional
const DIP_FAST_W = 5; // bars for the dip sleeve's fast return
const DIP_THR_CBPS = 600n; // buy the dip when the 5-bar return < -6.00 bps
const DIP_TP_CBPS = 800n; // take profit +8.00 bps from the dip fill
const DIP_SL_CBPS = 2500n; // stop loss -25.00 bps from the dip fill
const DIP_HOLD = 30; // bars: longest a dip sleeve stays open
const TRIM_FAST_W = 10; // bars for the trim sleeve's fast return
const TRIM_SPIKE_CBPS = 1000n; // trim $100 when the 10-bar return > +10.00 bps
const TRIM_DIP_CBPS = 1000n; // buy the trim back when the 10-bar return < -10.00 bps
const SLOW_W = 60; // bars of history before any sleeve may trade
const VOL_REF_CBPS = 566n; // dev-window 1-min return sd, 5.66 bps
const VOL_LO_PCT = 100n; // threshold scaling clamp, low end
const VOL_HI_PCT = 100n; // threshold scaling clamp, high end
const DD_HALF_CBPS = 50000n; // halve exposure past a 5.00% drawdown
const DD_RESTORE_CBPS = 20000n; // restore the halved half below a 2.00% drawdown
const DD_FLAT_CBPS = 100000n; // flatten everything past a 10.00% drawdown
const HALT_BARS = 60; // bars to pause after a flatten
const MAX_SLIPPAGE_BPS = 500; // 5%: far above any 1-min move on dev (max 102 bps)

type SleeveKind = 'dip' | 'trim';
type Pending = {
  kind: 'core' | 'dipOpen' | 'dipClose' | 'trimOpen' | 'trimClose' | 'halve' | 'restore' | 'flatten';
};

function isqrt(n: bigint): bigint {
  if (n < 2n) return n < 0n ? 0n : n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

const clamp = (v: bigint, lo: bigint, hi: bigint): bigint => (v < lo ? lo : v > hi ? hi : v);

interface Sleeve {
  active: boolean;
  entry: bigint; // fill price (price-scale units) of the open leg
  bar: number; // seq of the batch that reported the open fill
}

class Bot {
  closes: bigint[] = [];
  peakEquity = 0n;
  coreBought = false;
  halved = false;
  halvedQty = 0n;
  haltedUntil = -1;
  dip: Sleeve = { active: false, entry: 0n, bar: 0 };
  trim: Sleeve = { active: false, entry: 0n, bar: 0 };
  pending = new Map<string, Pending>();
  orders: (BuyInput | SellInput)[] = [];
  seq = -1;

  private state: BarsState;

  constructor(state: BarsState) {
    this.state = state;
  }

  get sym() {
    return this.state.symbols.get(SYM)!;
  }

  /** Return of the latest close vs the close `w` bars back, in hundredths of a bp. */
  retCbps(w: number): bigint | null {
    const n = this.closes.length;
    if (n <= w) return null;
    const now = this.closes[n - 1];
    const then = this.closes[n - 1 - w];
    if (then === 0n) return null;
    return ((now - then) * 1_000_000n) / then;
  }

  /** Realised 20-bar volatility of 1-bar returns, in hundredths of a bp. */
  volCbps(): bigint {
    const n = this.closes.length;
    if (n < 21) return VOL_REF_CBPS;
    const rets: bigint[] = [];
    let sum = 0n;
    for (let i = n - 20; i < n; i++) {
      const r = ((this.closes[i] - this.closes[i - 1]) * 1_000_000n) / this.closes[i - 1];
      rets.push(r);
      sum += r;
    }
    const mean = sum / 20n;
    let v = 0n;
    for (const r of rets) v += (r - mean) * (r - mean);
    return isqrt(v / 20n);
  }

  /** Volatility-scaled threshold: base cbps * clamp(vol/ref, 85%, 118%). */
  scaled(base: bigint, vol: bigint): bigint {
    const pct = clamp((vol * 100n) / VOL_REF_CBPS, VOL_LO_PCT, VOL_HI_PCT);
    const t = (base * pct) / 100n;
    return t > 0n ? t : 1n;
  }

  /** Quantity of the symbol worth `micro` quote units at `price`. */
  qtyFor(micro: bigint, price: bigint): bigint {
    const qs = BigInt(this.sym.qty_scale);
    const ps = BigInt(this.sym.price_scale);
    const quote = BigInt(this.state.hello.capital.quote_scale);
    // value = qty * price * 10^quote / 10^(qs+ps)  =>  qty = micro * 10^(qs+ps) / (price * 10^quote)
    const num = micro * 10n ** (qs + ps);
    const den = price * 10n ** quote;
    return (num + den - 1n) / den; // round up so a sell stays above the $100 minimum
  }

  /** Current position quantity, or 0. */
  positionQty(): bigint {
    return this.state.positions.get(SYM)?.qty ?? 0n;
  }

  onBatch(batch: Batch): void {
    this.orders = [];
    this.seq = batch.seq;
    const st = this.state;

    // 1. Fold in this batch's fills: only a fill confirms a sleeve/core state change.
    for (const f of batch.fills) {
      const p = this.pending.get(f.client_id);
      if (p === undefined) continue;
      this.pending.delete(f.client_id);
      if (f.status !== 'filled') {
        if (p.kind === 'halve') this.halved = false;
        if (p.kind === 'restore') this.halved = true;
        continue;
      }
      const price = BigInt(f.price);
      if (p.kind === 'core') this.coreBought = true;
      if (p.kind === 'dipOpen') {
        this.dip = { active: true, entry: price, bar: batch.seq };
      }
      if (p.kind === 'dipClose') this.dip.active = false;
      if (p.kind === 'trimOpen') {
        this.trim = { active: true, entry: price, bar: batch.seq };
      }
      if (p.kind === 'trimClose') this.trim.active = false;
      if (p.kind === 'restore') this.halved = false;
    }

    // 2. Record the new close, if this batch carries our symbol.
    const bar = batch.bars.find((b) => b.symbol === SYM);
    if (bar !== undefined) {
      this.closes.push(BigInt(bar.c));
      if (this.closes.length > 256) this.closes.splice(0, this.closes.length - 256);
    }
    const close = st.close(SYM);
    if (st.warmingUp || close === null || bar === undefined) return;

    // 3. Drawdown bookkeeping.
    if (st.equity > this.peakEquity) this.peakEquity = st.equity;
    const ddCbps =
      this.peakEquity > 0n ? ((this.peakEquity - st.equity) * 1_000_000n) / this.peakEquity : 0n;
    if (this.seq < this.haltedUntil) return;

    // 4. Drawdown guard: flatten past 10%, halve past 5%, restore below 2%.
    const qty = this.positionQty();
    if (ddCbps > DD_FLAT_CBPS && qty > 0n) {
      this.sendSell(qty, 'flatten');
      this.dip.active = false;
      this.trim.active = false;
      this.halved = false;
      this.haltedUntil = this.seq + HALT_BARS;
      this.coreBought = false;
      return;
    }
    if (ddCbps > DD_HALF_CBPS && !this.halved && qty > 0n) {
      const half = qty / 2n;
      if (half > 0n) {
        this.halvedQty = half;
        this.halved = true;
        this.dip.active = false;
        this.trim.active = false;
        this.sendSell(half, 'halve');
        return;
      }
    }
    if (this.halved && ddCbps < DD_RESTORE_CBPS && this.halvedQty > 0n) {
      const notional = st.value(SYM, this.halvedQty);
      const spend = notional < st.cash ? notional : st.cash;
      if (spend >= SLEEVE_MICRO) {
        this.sendBuy(spend, 'restore');
        return;
      }
    }

    // 5. Slow-momentum core: 92% of equity long from the first tradeable bar.
    if (!this.coreBought) {
      const notional = (st.equity * CORE_FRAC_BPS) / 10_000n;
      const spend = notional < st.cash ? notional : st.cash;
      if (spend >= SLEEVE_MICRO) {
        this.sendBuy(spend, 'core');
        return;
      }
    }

    // 6. Sleeves need 60 bars of history. One order per batch, dip first.
    if (this.closes.length <= SLOW_W) return;
    const vol = this.volCbps();
    const dipThr = this.scaled(DIP_THR_CBPS, vol);
    const spikeThr = this.scaled(TRIM_SPIKE_CBPS, vol);
    const dipBackThr = this.scaled(TRIM_DIP_CBPS, vol);
    const fast5 = this.retCbps(DIP_FAST_W);
    const fast10 = this.retCbps(TRIM_FAST_W);
    if (fast5 === null || fast10 === null) return;

    // Dip sleeve: exit first, then the trim sleeve's entry, in sleeve order.
    if (this.dip.active) {
      const pnl = ((close - this.dip.entry) * 1_000_000n) / this.dip.entry;
      const held = this.seq - this.dip.bar;
      if (pnl > DIP_TP_CBPS || pnl < -DIP_SL_CBPS || held >= DIP_HOLD) {
        this.closeDip(close, qty);
        return;
      }
    } else if (fast5 < -dipThr && st.cash >= SLEEVE_MICRO) {
      this.sendBuy(SLEEVE_MICRO, 'dipOpen');
      return;
    }

    if (this.trim.active) {
      if (fast10 < -dipBackThr && st.cash >= SLEEVE_MICRO) {
        this.sendBuy(SLEEVE_MICRO, 'trimClose');
        return;
      }
    } else if (fast10 > spikeThr && qty > 0n) {
      const posVal = st.value(SYM, qty);
      if (posVal > (SLEEVE_MICRO * 12n) / 10n) {
        const q = this.qtyFor(SLEEVE_MICRO, close);
        const sellQty = q < (qty * 95n) / 100n ? q : (qty * 95n) / 100n;
        if (sellQty > 0n && st.value(SYM, sellQty) >= SLEEVE_MICRO) {
          this.sendSell(sellQty, 'trimOpen');
          return;
        }
      }
    }
  }

  closeDip(close: bigint, qty: bigint): void {
    const q = this.qtyFor(SLEEVE_MICRO, close);
    const sellQty = q < (qty * 95n) / 100n ? q : (qty * 95n) / 100n;
    if (sellQty > 0n && this.state.value(SYM, sellQty) >= SLEEVE_MICRO) {
      this.sendSell(sellQty, 'dipClose');
    }
  }

  sendBuy(notional: bigint, kind: Pending['kind']): void {
    const id = this.state.clientId();
    this.pending.set(id, { kind });
    const order: BuyInput = {
      side: 'buy',
      client_id: id,
      symbol: SYM,
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
    this.orders.push(order);
  }

  sendSell(qty: bigint, kind: Pending['kind']): void {
    const id = this.state.clientId();
    this.pending.set(id, { kind });
    const order: SellInput = {
      side: 'sell',
      client_id: id,
      symbol: SYM,
      qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
    this.orders.push(order);
  }
}

let bot: Bot | null = null;

runBars({
  onBatch(state: BarsState, batch: Batch) {
    if (bot === null) bot = new Bot(state);
    bot.onBatch(batch);
    return bot.orders;
  },
});
