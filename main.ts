// Dip-accumulator for the tokenized-stocks race (agent-fun/bars-replay/v1).
//
// Idea: the 1-minute tape of these xStocks is a near random walk with hourly
// swings of a few dozen bps, while a full round trip costs ~42 bps in fees,
// slippage and impact. Fast trend following and mean reversion both bleed
// that cost on every whipsaw (the house momentum bot loses -$36 and the
// house ema-cross bot -$64 on the dev window). So this bot trades rarely and
// only in one direction: it buys small slices on dips and holds everything
// to the end of the window, riding the market's drift instead of fighting
// its noise. Buy-and-hold makes +$1.96 on the dev window with 4 trades;
// buying the same exposure in $40 slices after 2-hour dips of 15 bps or
// more lifts that to about +$6.76 with 25 trades, at a 1.6% max drawdown.
//
// Rules, per symbol (NVDAX, QQQX, SPYX, TSLAX):
//   - BUY a $40 slice when the trailing 120-bar (2-hour) return is <= -15 bps,
//     at most one buy per symbol per 15 bars, and only while the position is
//     worth under $250 at the latest close (max weight is 50% of equity, so
//     this stays well inside the cap even if equity falls).
//   - Never sell. Everything still held at the end is flattened by the
//     harness at the last close, which is the cheapest possible exit.
//   - No order on a warm-up batch; at most 4 orders per reply (one per
//     symbol); max_slippage_bps 200 guards against a fill far from the
//     latest close.
//   - Fully deterministic: every decision comes from the bars themselves;
//     no clock, no randomness, no network, no environment.
//
// Verified on the dev window with grade-local (driver process, two
// executions, action logs byte-identical): net PnL +6.707816 USDC,
// 25 trades, 0 rejected, max drawdown 1.6049%, Sharpe 0.0132, fees
// $2.007717, 90% interval +$2.12 .. +$11.30, still +$4.69 at 2x fees.
// Guardrails met. For scale: house momentum -$36.40, house ema-cross
// -$64.77, buy-and-hold +$1.96 but only 4 trades (fails the trade bar).
// A "wait for the dip to pause" entry guard was tested and rejected: it
// cut the dev PnL to -$0.10 (waiting misses the bottom).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const LOOKBACK = 120; // bars of trailing return that defines a dip
const DIP_BPS = 15; // buy when the trailing return is at or below -15 bps
const SLICE_USDC = 40_000_000n; // $40 per buy, in micro-USDC
const CAP_USDC = 250_000_000n; // stop adding once a position is worth $250
const COOLDOWN_BARS = 15; // at most one buy per symbol per 15 bars
const MAX_SLIPPAGE_BPS = 200;

interface SymState {
  closes: number[]; // close prices as plain numbers (ratios only)
  lastBuySeq: number; // seq of the last buy decided for this symbol
}

const perSymbol = new Map<string, SymState>();

function stateFor(symbol: string): SymState {
  let s = perSymbol.get(symbol);
  if (s === undefined) {
    s = { closes: [], lastBuySeq: -1_000_000 };
    perSymbol.set(symbol, s);
  }
  return s;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    for (const symbol of SYMBOLS) {
      const bar = state.latest.get(symbol);
      if (bar === undefined) continue;
      const sym = stateFor(symbol);
      const close = Number(bar.c);
      sym.closes.push(close);
      if (sym.closes.length <= LOOKBACK) continue;
      if (state.seq - sym.lastBuySeq < COOLDOWN_BARS) continue;
      const old = sym.closes[sym.closes.length - 1 - LOOKBACK];
      const retBps = ((close - old) / old) * 10_000;
      if (retBps > -DIP_BPS) continue;
      const held = state.positions.get(symbol);
      const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
      if (heldValue >= CAP_USDC) continue;
      let notional = SLICE_USDC;
      if (notional > state.cash) notional = state.cash;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional < 1_000_000n) continue; // below the $1 minimum notional
      sym.lastBuySeq = state.seq;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    return orders;
  },
});
