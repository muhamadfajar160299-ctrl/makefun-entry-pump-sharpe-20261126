// Cleanest Paper Bot — Pump.fun Sharpe Sprint
//
// Idea: a pump.fun token does almost all of its rising in its first
// few trades. The curve starts low, the first buyers push the price
// up fast, and afterwards most tokens grind down — and by the time a
// bot can buy one (the reply to the batch that created it, filled
// two slots later) most of that pump is already gone, so what is
// left is noise with a slight downward drift that fees eat. The one
// thing that still predicts a continuation is how explosive the
// launch itself was: a newborn token whose first batch already holds
// 17 SOL or more of real buying keeps climbing after entry, while
// ordinary launches do not. So this bot buys a newborn token only
// when its first batch already shows at least 17 SOL of real
// reserves, at full size — and, at a token size, tokens in the
// 13–17 SOL band, which roughly break even but keep the bot
// trading enough distinct coins. It never chases anything older.
// The one exception is a token whose creation buy could not go
// through: it may still be bought on a serious first trade (a buy
// of at least 0.5 SOL), subject to the same reserve band.
//
// Two things the dev data forced on this design:
//
//   - Slots are scarce (five open positions) and losers sit in
//     them: a position in a token that stops trading never exits
//     on its own, so a bot that only buys when a slot is free
//     ends up holding stale losers and missing every fresh token.
//     When a new token arrives and no slot is free, this bot
//     sells its worst open position on the spot to make room.
//     Rotating into fresh edge beats nursing losers.
//   - A buy is capped by the harness at 1% of the token's real SOL
//     reserves, so the order is sized from those reserves (at
//     creation they are still zero, so no order goes out blind —
//     the buy waits until the first trades have built them up).
//
// Risk control: tiny fixed size (2% of starting capital per buy,
// further capped as above), at most the harness's cap on open
// positions, never all-in on one token; wide exits, because one
// trade here moves the price several percent and a tight stop is
// just noise (+20% take-profit, -10% stop, a 6% trailing give-back
// guard, a hard maximum hold of 120 of the token's own trades, and
// a batch-age backstop for a token that stops trading); an
// immediate exit when the token's curve completes; one sell order
// at a time per mint.
//
// The bot only talks the replay protocol v2: newline JSON on stdin
// (hello, then one batch at a time, then done) and exactly one reply
// per batch echoing its seq. All u64 amounts travel as decimal
// strings; reserve math uses BigInt and only price ratios become
// floats. Prices come from trade events themselves — this replay
// sends no separate price marks — so every trade updates the book.

import * as readline from "node:readline";

type U64 = string;

interface HelloMsg {
  type: "hello";
  protocol: string;
  seed: string;
  universe: unknown;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface FillMsg {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface PositionMsg {
  mint: string;
  token_amount: U64;
  cost_lamports: U64;
}

interface BatchMsg {
  type: "batch";
  seq: number;
  slot: number;
  events: any[];
  marks: any[];
  fills: FillMsg[];
  account: { cash_lamports: U64; positions: PositionMsg[] };
}

type Order =
  | {
      side: "buy";
      client_id: string;
      mint: string;
      quote_lamports: U64;
      max_slippage_bps: number;
    }
  | {
      side: "sell";
      client_id: string;
      mint: string;
      token_amount: U64;
      max_slippage_bps: number;
    }
;

// ---- Tunables: plain round numbers. The entry edge (a newborn
// token whose first batch already holds >= 17 SOL of real buying,
// exit +20% / -10% / trail 6%) is positive in its median on each
// half of the dev window on its own, so it is not tuned to one
// stretch. ----
const CFG = {
  // A serious first trade, in lamports (0.5 SOL), for the backup
  // entry when the creation buy could not go through.
  firstBuyMinLamports: 500_000_000n,
  // Real SOL reserves (lamports) a newborn token's first batch
  // must already show for a full-size buy, and the lower band
  // that still earns a token-size buy.
  minRealFullLamports: 17_000_000_000n,
  minRealSmallLamports: 13_000_000_000n,
  // Token size for the lower band, in lamports (0.02 SOL).
  smallQuoteLamports: 20_000_000n,
  // Slice of starting capital risked on any single full-size buy.
  riskPerTrade: 0.02,
  // Orders below this size are dust the harness rejects; skip them.
  minQuoteLamports: 5_000_000n,
  // At most this many buys in one batch reply.
  maxBuysPerBatch: 2,
  // Exits, measured from the filled entry price.
  takeProfit: 0.2,
  stopLoss: 0.1,
  trailGiveBack: 0.06,
  maxHoldTrades: 120,
  // Backstop for a token that stops trading: batches since entry.
  maxHoldBatches: 3000,
  // Slippage we accept. A fill two slots after the decision can
  // already be a few percent away, so a tight limit only rejects
  // the fills we want — worst of all on exits, which must land.
  buySlippageBps: 500,
  sellSlippageBps: 1000,
};

interface TokenState {
  trades: number;
  firstPrice: number;
  lastPrice: number;
  lastRealQuote: bigint;
  lastBatch: number;
  completed: boolean;
}

interface OpenPos {
  entryPrice: number;
  peakPrice: number;
  entryTrades: number;
  entryBatch: number;
  entryQuote: bigint;
}

interface Retry {
  quote: bigint;
  batchesLeft: number;
  shrink: boolean;
}

const tokens = new Map<string, TokenState>();
const open = new Map<string, OpenPos>();
const pendingBuys = new Set<string>();
const pendingSells = new Set<string>();
const retries = new Map<string, Retry>();
// Mints whose sells the harness turned down as zero_amount /
// insufficient_tokens: the position is already gone in the
// harness's view, so do not keep re-sending sells for them
// (value = batch after which the ban expires).
const deadSells = new Map<string, number>();

let capitalLamports = 0n;
let maxOpenPositions = 1;
let maxOrderBps = 0;
let maxOrdersPerBatch = 0;
let batchNo = 0;
let orderSeq = 0;

function priceFromReserves(quote: U64, token: U64): number {
  const q = Number(BigInt(quote));
  const t = Number(BigInt(token));
  if (t <= 0 || q <= 0) return NaN;
  return q / t;
}

function toBigint(v: unknown): bigint {
  try {
    const b = BigInt(v as U64);
    return b > 0n ? b : 0n;
  } catch {
    return 0n;
  }
}

// Largest buy the harness's per-order reserve cap should allow for
// this token: maxOrderBps of its real SOL reserves, with a small
// safety margin. Returns 0n when the reserves are not known yet —
// then no order goes out at all, rather than a blind oversized one.
function capQuote(st: TokenState): bigint {
  if (maxOrderBps <= 0) return 0n;
  if (st.lastRealQuote <= 0n) return 0n;
  return (st.lastRealQuote * BigInt(maxOrderBps) * 95n) / 10000n / 100n;
}

// Buy size for a signal, tiered by how explosive the launch
// already looks from the token's real SOL reserves at the end of
// the signal batch: below the lower band, no order at all; in the
// band, a token-size buy; at or above the full band, a full-size
// buy (2% of starting capital, capped by the reserve limit).
function entryQuote(st: TokenState, cash: bigint): bigint {
  const real = st.lastRealQuote;
  if (real < CFG.minRealSmallLamports) return 0n;
  const cap = capQuote(st);
  if (cap <= 0n) return 0n;
  let quote: bigint;
  if (real >= CFG.minRealFullLamports) {
    quote =
      (capitalLamports * BigInt(Math.round(CFG.riskPerTrade * 10000))) /
      10000n;
  } else {
    quote = CFG.smallQuoteLamports;
  }
  if (cap < quote) quote = cap;
  const spendable = cash / 4n;
  if (quote > spendable) quote = spendable;
  if (quote < CFG.minQuoteLamports) return 0n;
  return quote;
}

function processBatch(b: BatchMsg): Order[] {
  batchNo++;
  const orders: Order[] = [];
  // New-token signals seen in this batch.
  const signals = new Set<string>();

  for (const ev of b.events ?? []) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.event === "CreateEvent") {
      const mint = ev.mint as string;
      let st = tokens.get(mint);
      if (!st) {
        const p = priceFromReserves(
          ev.virtual_sol_reserves as U64,
          ev.virtual_token_reserves as U64,
        );
        if (Number.isFinite(p) && p > 0) {
          st = {
            trades: 0,
            firstPrice: p,
            lastPrice: p,
            lastRealQuote: 0n,
            lastBatch: batchNo,
            completed: false,
          };
          tokens.set(mint, st);
        }
      }
      // Buy the newborn token now; its first trades are its pump.
      if (st) signals.add(mint);
      continue;
    }
    if (ev.event === "CompleteEvent") {
      const st = tokens.get(ev.mint as string);
      if (st) st.completed = true;
      continue;
    }
    if (ev.event !== "TradeEvent") continue;
    const mint = ev.mint as string;
    let st = tokens.get(mint);
    const price = priceFromReserves(
      ev.virtual_sol_reserves as U64,
      ev.virtual_token_reserves as U64,
    );
    if (!st) {
      if (!Number.isFinite(price) || price <= 0) continue;
      st = {
        trades: 0,
        firstPrice: price,
        lastPrice: price,
        lastRealQuote: toBigint(ev.real_sol_reserves),
        lastBatch: batchNo,
        completed: false,
      };
      tokens.set(mint, st);
    }
    st.trades++;
    st.lastBatch = batchNo;
    if (Number.isFinite(price) && price > 0) st.lastPrice = price;
    const rq = toBigint(ev.real_sol_reserves);
    if (rq > 0n) st.lastRealQuote = rq;
    // Backup entry: the token's first observed trade, a serious
    // buy, for when the creation buy could not go through.
    if (st.trades === 1 && ev.is_buy === true) {
      try {
        if (BigInt(ev.sol_amount as U64) >= CFG.firstBuyMinLamports) {
          signals.add(mint);
        }
      } catch {
        // malformed amount: ignore this event
      }
    }
  }

  // Marks carry no prices in this replay, but honour them if a
  // future window sends any.
  for (const m of b.marks ?? []) {
    const st = tokens.get(m.mint as string);
    if (!st) continue;
    const p = priceFromReserves(
      m.virtual_quote_reserves as U64,
      m.virtual_token_reserves as U64,
    );
    if (Number.isFinite(p) && p > 0) st.lastPrice = p;
    const rq = toBigint(m.real_quote_reserves);
    if (rq > 0n) st.lastRealQuote = rq;
  }

  // Learn entry prices from our fills (authoritative execution),
  // and queue retries for buys the harness turned down.
  for (const f of b.fills ?? []) {
    if (f.side === "buy") {
      pendingBuys.delete(f.mint);
      if (f.status === "filled") {
        retries.delete(f.mint);
        const tok = BigInt(f.token_amount);
        const quote = BigInt(f.quote_lamports);
        if (tok > 0n && quote > 0n) {
          const execPrice = Number(quote) / Number(tok);
          const st = tokens.get(f.mint);
          const pos = open.get(f.mint);
          if (pos) {
            pos.entryPrice = execPrice;
            pos.peakPrice = Math.max(pos.peakPrice, execPrice);
          } else {
            open.set(f.mint, {
              entryPrice: execPrice,
              peakPrice: execPrice,
              entryTrades: st?.trades ?? 0,
              entryBatch: batchNo,
              entryQuote: quote,
            });
          }
        }
      } else {
        const st = tokens.get(f.mint);
        const young = (st?.trades ?? 99) <= 8;
        // Bounded retries: never overwrite an existing retry, or a
        // token whose buys keep being turned down would be retried
        // forever, one order per batch.
        if (young && !open.has(f.mint) && !retries.has(f.mint)) {
          if (f.reason === "max_order_size") {
            retries.set(f.mint, { quote: 0n, batchesLeft: 2, shrink: true });
          } else if (f.reason === "max_open_positions") {
            retries.set(f.mint, { quote: 0n, batchesLeft: 10, shrink: false });
          } else {
            retries.set(f.mint, { quote: 0n, batchesLeft: 3, shrink: false });
          }
        }
      }
    } else {
      // Any outcome of a sell clears the pending flag: filled means
      // the position is gone, rejected/failed means we may retry —
      // except when the harness says there is nothing to sell
      // (zero_amount / insufficient_tokens), which means the
      // position is already gone in its view: treat it as closed
      // and stop re-sending sells for this mint for a while.
      pendingSells.delete(f.mint);
      if (f.status === "filled") {
        open.delete(f.mint);
      } else if (
        f.reason === "zero_amount" ||
        f.reason === "insufficient_tokens"
      ) {
        open.delete(f.mint);
        deadSells.set(f.mint, batchNo + 200);
      }
    }
  }

  // Reconcile open positions with the harness account snapshot.
  const held = new Map<string, bigint>();
  let cash = 0n;
  try {
    cash = BigInt(b.account.cash_lamports);
    for (const pos of b.account.positions ?? []) {
      held.set(pos.mint, BigInt(pos.token_amount));
    }
  } catch {
    cash = 0n;
  }
  for (const mint of [...open.keys()]) {
    if (!held.has(mint)) open.delete(mint);
  }
  for (const [mint, amt] of held) {
    if (amt <= 0n) continue;
    if (!open.has(mint)) {
      const st = tokens.get(mint);
      const now = st?.lastPrice;
      if (now !== undefined && Number.isFinite(now)) {
        open.set(mint, {
          entryPrice: now,
          peakPrice: now,
          entryTrades: st?.trades ?? 0,
          entryBatch: batchNo,
          entryQuote: 0n,
        });
      }
    }
  }

  // Exits first: take-profit, stop, trailing guard, hold limits,
  // and an immediate exit when the curve completes. One sell per
  // mint at a time. Mints whose sells were already turned down as
  // zero_amount / insufficient_tokens are skipped.
  for (const [mint, amt] of held) {
    if (amt <= 0n) continue;
    if (pendingSells.has(mint)) continue;
    const deadUntil = deadSells.get(mint);
    if (deadUntil !== undefined) {
      if (deadUntil >= batchNo) continue;
      deadSells.delete(mint);
    }
    const st = tokens.get(mint);
    const pos = open.get(mint);
    const now = st?.lastPrice;
    if (!pos || now === undefined || !Number.isFinite(now)) continue;
    if (now > pos.peakPrice) pos.peakPrice = now;
    const gain = now / pos.entryPrice - 1;
    const giveBack = now / pos.peakPrice - 1;
    const heldTrades = (st?.trades ?? 0) - pos.entryTrades;
    const heldBatches = batchNo - pos.entryBatch;
    const shouldExit =
      gain >= CFG.takeProfit ||
      gain <= -CFG.stopLoss ||
      giveBack <= -CFG.trailGiveBack ||
      heldTrades >= CFG.maxHoldTrades ||
      heldBatches >= CFG.maxHoldBatches ||
      st?.completed === true;
    if (shouldExit && orders.length < maxOrdersPerBatch) {
      orderSeq++;
      orders.push({
        side: "sell",
        client_id: `s${batchNo}-${orderSeq}`,
        mint,
        token_amount: amt.toString(),
        max_slippage_bps: CFG.sellSlippageBps,
      });
      pendingSells.add(mint);
    }
  }

  // Entries: fresh signals first, then retries of turned-down buys.
  // When no slot is free, sell the worst open position to make room
  // for the fresh token — rotating into new edge beats nursing a
  // stale loser, and a token that stopped trading would otherwise
  // hold its slot for hours.
  let room = maxOpenPositions - held.size;
  const tryBuy = (mint: string, fixedQuote: bigint | null): boolean => {
    if (orders.length >= maxOrdersPerBatch) return false;
    const st = tokens.get(mint);
    if (!st || st.completed) return false;
    if (held.has(mint) || pendingBuys.has(mint)) return false;
    let quote = fixedQuote;
    if (quote === null) {
      quote = entryQuote(st, cash);
      if (quote <= 0n) return false;
    } else if (quote <= 0n) {
      quote = entryQuote(st, cash);
      if (quote <= 0n) return false;
    }
    orderSeq++;
    orders.push({
      side: "buy",
      client_id: `b${batchNo}-${orderSeq}`,
      mint,
      quote_lamports: quote.toString(),
      max_slippage_bps: CFG.buySlippageBps,
    });
    pendingBuys.add(mint);
    return true;
  };
  const evictWorst = (): boolean => {
    let worstMint: string | null = null;
    let worstGain = Infinity;
    for (const [mint, amt] of held) {
      if (amt <= 0n || pendingSells.has(mint)) continue;
      const deadUntil = deadSells.get(mint);
      if (deadUntil !== undefined && deadUntil >= batchNo) continue;
      const st = tokens.get(mint);
      const pos = open.get(mint);
      const now = st?.lastPrice;
      const gain =
        pos && now !== undefined && Number.isFinite(now) && pos.entryPrice > 0
          ? now / pos.entryPrice - 1
          : 0;
      if (gain < worstGain) {
        worstGain = gain;
        worstMint = mint;
      }
    }
    if (worstMint === null) return false;
    if (orders.length >= maxOrdersPerBatch) return false;
    const amt = held.get(worstMint);
    if (amt === undefined || amt <= 0n) return false;
    orderSeq++;
    orders.push({
      side: "sell",
      client_id: `s${batchNo}-${orderSeq}`,
      mint: worstMint,
      token_amount: amt.toString(),
      max_slippage_bps: CFG.sellSlippageBps,
    });
    pendingSells.add(worstMint);
    return true;
  };

  if (cash > 0n) {
    let buys = 0;
    for (const mint of signals) {
      if (buys >= CFG.maxBuysPerBatch) break;
      if (room <= 0) {
        if (!evictWorst()) break;
        room++;
      }
      if (tryBuy(mint, null)) {
        room--;
        buys++;
      }
    }
    // Retries: only while the token is still young.
    for (const [mint, r] of [...retries.entries()]) {
      if (buys >= CFG.maxBuysPerBatch) break;
      const st = tokens.get(mint);
      if (!st || (st.trades ?? 99) > 8 || held.has(mint)) {
        retries.delete(mint);
        continue;
      }
      if (r.batchesLeft <= 0) {
        retries.delete(mint);
        continue;
      }
      r.batchesLeft--;
      if (room <= 0) {
        if (!evictWorst()) break;
        room++;
      }
      let q: bigint | null = null;
      if (r.shrink) {
        const full = entryQuote(st, cash);
        q = full > 0n ? full / 2n : 0n;
        if (q <= 0n) {
          retries.delete(mint);
          continue;
        }
      }
      if (tryBuy(mint, q)) {
        room--;
        buys++;
        retries.delete(mint);
      }
    }
  }

  // Forget tokens idle for a long while to bound memory.
  if (batchNo % 5000 === 0) {
    for (const [mint, st] of tokens) {
      if (batchNo - st.lastBatch > 20000 && !held.has(mint)) {
        tokens.delete(mint);
      }
    }
  }
  return orders;
}

async function main(): Promise<void> {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    const text = line.trim();
    if (text.length === 0) continue;
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      continue;
    }
    if (msg?.type === "hello") {
      const h = msg as HelloMsg;
      try {
        capitalLamports = BigInt(h.capital.lamports);
      } catch {
        capitalLamports = 0n;
      }
      maxOpenPositions = Math.max(1, h.caps?.max_open_positions ?? 1);
      maxOrderBps = h.caps?.max_order_bps_of_real_reserve ?? 0;
      maxOrdersPerBatch = Math.max(0, h.caps?.max_orders_per_batch ?? 0);
      continue;
    }
    if (msg?.type === "batch") {
      const orders = processBatch(msg as BatchMsg);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
      continue;
    }
    if (msg?.type === "done") {
      break;
    }
  }
}

main().catch(() => {
  process.exit(1);
});
