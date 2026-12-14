// Selective Momentum Sprint — a risk-controlled paper bot for the pump.fun 6h replay.
//
// Idea: most launches die within minutes, and buying everything (the equal-weight baseline)
// pays ~2.5% round-trip fees plus curve impact on hundreds of corpses. This bot instead waits
// for evidence that a launch is real — many distinct buyers, buy volume dominating sell volume,
// a growing real SOL reserve, no creator dump, no single wallet dominating flow — and only then
// buys, early enough that the move is not already vertical. Exits are mechanical: a hard
// stop-loss, a partial take-profit into strength, a trailing stop once a position is well up,
// a momentum-flip exit, and time stops so capital recycles into fresh setups. Position size is
// capped well below the account (max 5 concurrent, <= 0.2 SOL each on 10 SOL), so a string of
// losers cannot threaten the 50% drawdown guardrail, while the entry filter is loose enough to
// clear the >= 20 distinct-coin round-trip guardrail; if entries run scarce late in the window
// the thresholds relax automatically.
//
// Everything is deterministic: decisions depend only on the event stream, ties break by mint
// address, and no randomness, clock, or network is used.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tunables

const SOL = Number(LAMPORTS_PER_SOL);

/** Largest stake per coin, lamports. The harness also caps a buy at 1% of real reserve. */
const MAX_STAKE = 200_000_000n; // 0.2 SOL
/** Smallest stake worth paying two tx fees and ~2.5% curve fees on. Also clears the 0.01 SOL
 *  round-trip guardrail minimum with room to spare. */
const MIN_STAKE = 20_000_000n; // 0.02 SOL
/** Never spend the account below this cash buffer. */
const CASH_BUFFER = 500_000_000n; // 0.5 SOL

const BUY_SLIPPAGE_BPS = 800; // refuse a fill if price ran >8% during the 2-slot latency
const SELL_SLIPPAGE_BPS = 2_000; // exits must fill; a refused stop-loss is worse than a bad price

// Entry filter (normal mode).
const MIN_AGE_SEC = 30; // let the first sniper burst settle before judging flow
const MAX_AGE_SEC = 900; // momentum entries only; older coins are someone else's exit liquidity
const MIN_REAL_RESERVE_SOL = 5; // proven demand: real money already committed to the curve
const MAX_REAL_RESERVE_SOL = 60; // past this the curve is late-stage; upside left is thin
const MIN_TRADES = 25;
const MIN_BUYERS = 15;
const MIN_FLOW_RATIO = 2.5; // recent buy volume / recent sell volume
const MIN_BUY_SHARE = 0.7; // share of recent trades that are buys
const MAX_GAIN_FROM_LAUNCH = 2.5; // price multiple vs first observed trade; above = chasing
const MIN_PEAK_RATIO = 0.92; // price must still be near its peak, not already dumping
const MIN_MOMENTUM = 0.05; // price change over the lookback window, lower bound
const MAX_MOMENTUM = 0.45; // ...and upper bound: vertical candles mean-revert on latency
const MAX_CREATOR_SELL_SHARE = 0.1; // creator sell volume vs total buy volume
const MAX_SINGLE_BUYER_SHARE = 0.35; // one wallet dominating buys smells bundled
const MIN_RESERVE_GROWTH = 1.15; // real reserve vs a minute ago: fresh money still arriving

// Exit rules, as multiples of position cost (fees included).
const STOP_LOSS = 0.9;
const TAKE_PROFIT = 1.25; // sell half here, let the rest ride the trailing stop
const TRAIL_ARM = 1.15; // trailing stop arms once peak value reaches this multiple
const TRAIL_GIVEBACK = 0.9; // sell when value falls to this share of its peak
const TIME_STOP_SEC = 600; // if still not meaningfully up after this long, leave
const TIME_STOP_MIN_MULT = 1.15;
const HARD_TIME_STOP_SEC = 3_600; // leave regardless; the window is only 6 hours
const RESERVE_DROP_EXIT = 0.65; // real reserve fell below this share of entry reserve: run

// Guardrail quota mode: if entries are scarce well into the window, relax the filter so the
// >= 20 distinct-coin round-trip minimum is met even in a quiet market.
const QUOTA_TARGET = 24;
const QUOTA_AFTER_SEC = 7_200;

// ------------------------------------------------------------------ per-coin tracking

interface FlowTrade {
  ts: number;
  buy: boolean;
  sol: number; // SOL amount of the trade
}

interface Coin {
  mint: string;
  creator: string | null;
  createdTs: number | null;
  firstTs: number;
  lastTs: number;
  trades: number;
  buyers: Set<string>;
  buyVolByUser: Map<string, number>;
  totalBuyVol: number;
  creatorSellVol: number;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  realReserveSol: number;
  recent: FlowTrade[]; // last ~40 trades, oldest first
  priceTrail: { ts: number; price: number; reserveSol: number }[]; // sampled, oldest first
  complete: boolean;
}

const coins = new Map<string, Coin>();
/** Mints we have ever bought (or have a buy pending for): one entry per coin, ever. */
const entered = new Set<string>();
/** Mints with a sell order in flight, so we never double-sell the same tokens. */
const sellPending = new Set<string>();
/** Per-position bookkeeping keyed by mint. */
interface PositionNote {
  entryTs: number;
  entryReserveSol: number;
  peakValue: number; // lamports, marked at curve price before fees/impact
  tookProfit: boolean;
}
const notes = new Map<string, PositionNote>();

let firstBatchTs: number | null = null;
let nowTs = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken); // lamports per token unit
}

function coinFor(mint: string, ts: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      creator: null,
      createdTs: null,
      firstTs: ts,
      lastTs: ts,
      trades: 0,
      buyers: new Set(),
      buyVolByUser: new Map(),
      totalBuyVol: 0,
      creatorSellVol: 0,
      firstPrice: 0,
      peakPrice: 0,
      lastPrice: 0,
      realReserveSol: 0,
      recent: [],
      priceTrail: [],
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Price/reserve snapshot closest to `lookbackSec` ago (the oldest kept if none is that old). */
function trailAt(c: Coin, lookbackSec: number): { price: number; reserveSol: number } | null {
  const target = nowTs - lookbackSec;
  let best: { ts: number; price: number; reserveSol: number } | null = null;
  for (const p of c.priceTrail) {
    if (p.ts <= target) best = p;
    else break;
  }
  return best ?? c.priceTrail[0] ?? null;
}

// ------------------------------------------------------------------ event ingestion

function ingest(state: BotState, events: readonly unknown[]): void {
  for (const raw of events) {
    const e = raw as {
      event: string;
      mint: string;
      timestamp: string;
      creator?: string;
      user?: string;
      is_buy?: boolean;
      sol_amount?: string;
    };
    const ts = Number(e.timestamp);
    if (Number.isFinite(ts) && ts > 0) {
      nowTs = Math.max(nowTs, ts);
      if (firstBatchTs === null) firstBatchTs = ts;
    }
    const c = coinFor(e.mint, ts);
    c.lastTs = Math.max(c.lastTs, ts);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator ?? e.user ?? null;
      c.createdTs = ts;
      continue;
    }
    if (e.event === 'CompleteEvent') {
      c.complete = true;
      continue;
    }
    if (e.event !== 'TradeEvent') continue;

    const curve = state.curves.get(e.mint);
    const sol = Number(BigInt(e.sol_amount ?? '0')) / SOL;
    c.trades += 1;
    if (e.is_buy) {
      c.buyers.add(e.user ?? '');
      c.totalBuyVol += sol;
      c.buyVolByUser.set(e.user ?? '', (c.buyVolByUser.get(e.user ?? '') ?? 0) + sol);
    } else if (c.creator !== null && e.user === c.creator) {
      c.creatorSellVol += sol;
    }
    c.recent.push({ ts, buy: e.is_buy === true, sol });
    if (c.recent.length > 40) c.recent.splice(0, c.recent.length - 40);

    if (curve !== undefined) {
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      c.realReserveSol = Number(curve.real_quote_reserves) / SOL;
      if (price > 0) {
        if (c.firstPrice === 0) c.firstPrice = price;
        c.lastPrice = price;
        c.peakPrice = Math.max(c.peakPrice, price);
        const last = c.priceTrail[c.priceTrail.length - 1];
        if (last === undefined || ts - last.ts >= 10) {
          c.priceTrail.push({ ts, price, reserveSol: c.realReserveSol });
          if (c.priceTrail.length > 180) c.priceTrail.splice(0, c.priceTrail.length - 180);
        }
      }
    }
  }
}

// ------------------------------------------------------------------ entry filter

interface Candidate {
  mint: string;
  score: number;
}

/** Returns a ranking score when the coin passes every entry check, else null. */
function evaluate(c: Coin, quotaMode: boolean): number | null {
  if (c.complete || entered.has(c.mint)) return null;
  const born = c.createdTs ?? c.firstTs;
  const age = nowTs - born;
  if (age < MIN_AGE_SEC || age > MAX_AGE_SEC) return null;
  if (c.trades < (quotaMode ? 8 : MIN_TRADES)) return null;
  if (c.buyers.size < (quotaMode ? 5 : MIN_BUYERS)) return null;
  if (c.realReserveSol < (quotaMode ? 1 : MIN_REAL_RESERVE_SOL)) return null;
  if (c.realReserveSol > MAX_REAL_RESERVE_SOL) return null;
  if (c.firstPrice <= 0 || c.lastPrice <= 0) return null;

  // Not chasing a vertical launch, and not catching a dump already in progress.
  if (c.lastPrice / c.firstPrice > MAX_GAIN_FROM_LAUNCH) return null;
  if (c.lastPrice < c.peakPrice * MIN_PEAK_RATIO) return null;

  // Creator dumping into the launch is the classic rug tell.
  if (c.totalBuyVol > 0 && c.creatorSellVol > c.totalBuyVol * MAX_CREATOR_SELL_SHARE) return null;

  // One wallet supplying most of the buy volume: bundled supply, not organic demand.
  let topBuyer = 0;
  for (const v of c.buyVolByUser.values()) topBuyer = Math.max(topBuyer, v);
  if (c.totalBuyVol > 0 && topBuyer > c.totalBuyVol * MAX_SINGLE_BUYER_SHARE) return null;

  // Recent flow must be buy-dominated in both volume and count.
  const window = c.recent.slice(-20);
  let buyVol = 0;
  let sellVol = 0;
  let buyCount = 0;
  for (const t of window) {
    if (t.buy) {
      buyVol += t.sol;
      buyCount += 1;
    } else {
      sellVol += t.sol;
    }
  }
  if (window.length === 0 || buyCount / window.length < MIN_BUY_SHARE) return null;
  const flowRatio = buyVol / Math.max(sellVol, 0.01);
  if (flowRatio < (quotaMode ? 1.3 : MIN_FLOW_RATIO)) return null;

  // Momentum over the last minute: rising, but not parabolic; reserve must be growing too.
  const past = trailAt(c, 60);
  if (past === null || past.price <= 0) return null;
  const momentum = c.lastPrice / past.price - 1;
  if (momentum < (quotaMode ? 0 : MIN_MOMENTUM) || momentum > MAX_MOMENTUM) return null;
  if (c.realReserveSol < past.reserveSol * (quotaMode ? 1 : MIN_RESERVE_GROWTH)) return null;

  // Rank same-batch candidates by flow strength, breadth of buyers, and momentum.
  return Math.min(flowRatio, 6) + Math.min(c.buyers.size, 40) / 10 + momentum * 4;
}

// ------------------------------------------------------------------ exit rules

/** Decide sells for held positions. Returns orders and marks their mints sell-pending. */
function exitOrders(state: BotState, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (orders.length >= budget) break;
    if (sellPending.has(mint) || holding.token_amount === 0n) continue;
    const curve = state.curves.get(mint);
    const coin = coins.get(mint);
    if (curve === undefined || curve.complete) continue; // harness closes completed curves itself

    let note = notes.get(mint);
    if (note === undefined) {
      note = {
        entryTs: nowTs,
        entryReserveSol: coin?.realReserveSol ?? Number(curve.real_quote_reserves) / SOL,
        peakValue: 0,
        tookProfit: false,
      };
      notes.set(mint, note);
    }

    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const value = Number(holding.token_amount) * price; // lamports, pre-fee mark
    const cost = Number(holding.cost_lamports);
    if (cost <= 0) continue;
    note.peakValue = Math.max(note.peakValue, value);
    const mult = value / cost;
    const heldSec = nowTs - note.entryTs;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;

    // Momentum flip: recent flow turned sell-dominated while we are not comfortably up.
    let flip = false;
    if (coin !== undefined && mult < 1.1) {
      const window = coin.recent.slice(-15);
      let buyVol = 0;
      let sellVol = 0;
      for (const t of window) {
        if (t.buy) buyVol += t.sol;
        else sellVol += t.sol;
      }
      flip = sellVol > buyVol * 2 && sellVol > 0.2;
    }

    const sellAll =
      mult <= STOP_LOSS ||
      (note.peakValue >= cost * TRAIL_ARM && value <= note.peakValue * TRAIL_GIVEBACK) ||
      flip ||
      (heldSec >= TIME_STOP_SEC && mult < TIME_STOP_MIN_MULT) ||
      heldSec >= HARD_TIME_STOP_SEC ||
      (note.entryReserveSol > 0 && reserveSol < note.entryReserveSol * RESERVE_DROP_EXIT);

    if (sellAll) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      sellPending.add(mint);
    } else if (!note.tookProfit && mult >= TAKE_PROFIT) {
      // Sell half into strength; the remainder rides the trailing stop.
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount / 2n,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      sellPending.add(mint);
      note.tookProfit = true;
    }
  }
  return orders;
}

// ------------------------------------------------------------------ main loop

await runBot({
  onBatch(state, batch) {
    ingest(state, batch.events);

    // Reconcile order outcomes: a resolved sell frees the mint for another exit decision,
    // and a refused partial take-profit may be retried on a later batch.
    for (const fill of batch.fills) {
      if (fill.side === 'sell') {
        sellPending.delete(fill.mint);
        if (fill.status !== 'filled') {
          const note = notes.get(fill.mint);
          if (note !== undefined) note.tookProfit = false;
        }
      }
    }
    // Drop notes for positions that are gone (sold, completed, or flattened).
    for (const mint of notes.keys()) {
      if (!state.positions.has(mint) && !sellPending.has(mint)) notes.delete(mint);
    }

    const caps = state.hello.caps;
    const orders: OrderInput[] = exitOrders(state, caps.max_orders_per_batch);

    // Entries: rank this batch's freshly-traded coins, take the best while slots/cash allow.
    const elapsed = firstBatchTs === null ? 0 : nowTs - firstBatchTs;
    const quotaMode = entered.size < QUOTA_TARGET && elapsed > QUOTA_AFTER_SEC;
    let slots = caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports() - CASH_BUFFER;
    const tx = state.txFeeLamports();

    if (slots > 0 && orders.length < caps.max_orders_per_batch) {
      const touched = new Set<string>();
      for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint)) continue;
        const coin = coins.get(mint);
        if (coin === undefined) continue;
        const score = evaluate(coin, quotaMode);
        if (score !== null) candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      for (const cand of candidates) {
        if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(cand.mint);
        const stake = cap < MAX_STAKE ? cap : MAX_STAKE;
        if (stake < MIN_STAKE) continue; // cap too small yet; a later batch may qualify
        if (free < stake + tx) break;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        entered.add(cand.mint);
        free -= stake + tx;
        slots -= 1;
      }
    }

    // Bound memory over a long window: forget stale coins we never entered.
    if (coins.size > 20_000) {
      for (const [mint, coin] of coins) {
        if (!entered.has(mint) && nowTs - coin.lastTs > 3_600) coins.delete(mint);
      }
    }

    return orders;
  },
});
