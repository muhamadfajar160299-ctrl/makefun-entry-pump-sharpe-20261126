// Pump.fun Sharpe Sprint paper bot.
//
// Reads agent-fun/replay/v2 messages on stdin (hello, batch..., done) and
// writes one reply per batch on stdout. Fully deterministic: no clocks, no
// randomness, no network, no file access, no environment reads.
//
// Strategy, in brief:
// - Trade only newborn tokens, entered the first time a token's latest real
//   reserves reach the band (reserves build over its opening trades).
// - Full size when real reserves are at least 17 SOL: the smaller of 2% of
//   capital and 95% of 1% of real reserves. In the 13-17 SOL band, buy only
//   0.02 SOL. Backup: a first trade of at least 0.5 SOL uses the same band
//   rule at once. A token first seen as a bare creation still counts as
//   newborn; a token seen only in marks before any creation or trade
//   predates the window and is never bought.
// - Exits: take profit +20%, stop loss -10%, trailing stop 6% off the peak
//   (only once the price has risen above entry), at most 120 of the token's
//   own trades, a 3000-batch backstop, and an immediate exit when the
//   bonding curve completes. At most 5 open positions; when full, evict
//   the worst position to make room for a new buy.
// - At most one pending sell per mint. A sell rejected for zero amount or
//   insufficient tokens marks the mint dead for 200 batches.

const LAMPORT = 1000000000n;
const SOL_13 = 13n * LAMPORT;
const SOL_17 = 17n * LAMPORT;
const SOL_HALF = 500000000n;
const SMALL_BUY = 20000000n;
const MIN_BUY = 10000000n;
const TAKE_PROFIT = 1.2;
const STOP_LOSS = 0.9;
const TRAIL_DROP = 0.94;
const MAX_HOLD_TRADES = 120;
const BACKSTOP_BATCHES = 3000;
const DEAD_BATCHES = 200;
const SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 2000;

type BuyOrder = {
  side: "buy";
  client_id: string;
  mint: string;
  quote_lamports: string;
  max_slippage_bps: number;
};

type SellOrder = {
  side: "sell";
  client_id: string;
  mint: string;
  token_amount: string;
  max_slippage_bps: number;
};

type Order = BuyOrder | SellOrder;

interface Position {
  mint: string;
  tokens: bigint;
  cost: bigint;
  entryPrice: number;
  peakPrice: number;
  lastPrice: number;
  hasPrice: boolean;
  entrySeq: number;
  tradeBase: number;
  lastFillSeq: number;
}

interface PendingBuy {
  mint: string;
  entrySeq: number;
  tradeBase: number;
}

interface Candidate {
  mint: string;
  size: bigint;
  realReserve: bigint;
}

let capital = 10000000000n;
let maxOpen = 5;
let maxOrdersPerBatch = 16;
let maxOrderBps = 100;
let cash = 0n;

const positions = new Map<string, Position>();
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, string>();
const pendingSellMints = new Set<string>();
const newborn = new Set<string>();
const qualified = new Set<string>();
const crossTc = new Map<string, number>();
const firstTrade = new Map<string, { sol: bigint; reserve: bigint }>();
const attempted = new Set<string>();
const seenAny = new Set<string>();
const ineligible = new Set<string>();
const latestR = new Map<string, bigint>();
const deadUntil = new Map<string, number>();
const tradeTotal = new Map<string, number>();

function lamports(value: string): bigint {
  return BigInt(value);
}

function priceOf(virtualQuote: string, virtualToken: string): number {
  const quote = Number(lamports(virtualQuote));
  const token = Number(lamports(virtualToken));
  if (token <= 0 || quote <= 0) return 0;
  return quote / token;
}

function openSlotCount(): number {
  const buying = new Set<string>();
  for (const pending of pendingBuys.values()) buying.add(pending.mint);
  return positions.size + buying.size;
}

function hasPendingBuy(mint: string): boolean {
  for (const pending of pendingBuys.values()) {
    if (pending.mint === mint) return true;
  }
  return false;
}

function isDead(mint: string, seq: number): boolean {
  const until = deadUntil.get(mint);
  return until !== undefined && seq < until;
}

function applyFills(msg: any, seq: number): void {
  const fills = msg.fills as any[] | undefined;
  if (!fills) return;
  for (const fill of fills) {
    const clientId = fill.client_id as string;
    if (clientId.startsWith("_")) continue;
    const pendingBuy = pendingBuys.get(clientId);
    if (pendingBuy !== undefined) {
      pendingBuys.delete(clientId);
      if (fill.status === "filled") {
        const tokens = lamports(fill.token_amount);
        const quote = lamports(fill.quote_lamports);
        if (tokens > 0n) {
          const existing = positions.get(pendingBuy.mint);
          if (existing !== undefined) {
            const newTokens = existing.tokens + tokens;
            const newCost = existing.cost + quote;
            existing.tokens = newTokens;
            existing.cost = newCost;
            existing.entryPrice = Number(newCost) / Number(newTokens);
            existing.peakPrice = Math.max(existing.peakPrice, existing.entryPrice);
            existing.lastFillSeq = seq;
          } else {
            const entryPrice = Number(quote) / Number(tokens);
            positions.set(pendingBuy.mint, {
              mint: pendingBuy.mint,
              tokens,
              cost: quote,
              entryPrice,
              peakPrice: entryPrice,
              lastPrice: entryPrice,
              hasPrice: false,
              entrySeq: pendingBuy.entrySeq,
              tradeBase: pendingBuy.tradeBase,
              lastFillSeq: seq,
            });
          }
        }
      }
      continue;
    }
    const sellMint = pendingSells.get(clientId);
    if (sellMint !== undefined) {
      pendingSells.delete(clientId);
      pendingSellMints.delete(sellMint);
      if (fill.status === "filled") {
        const sold = lamports(fill.token_amount);
        const pos = positions.get(sellMint);
        if (pos !== undefined) {
          if (sold >= pos.tokens) {
            positions.delete(sellMint);
          } else {
            const remaining = pos.tokens - sold;
            pos.cost = (pos.cost * remaining) / pos.tokens;
            pos.tokens = remaining;
            pos.lastFillSeq = seq;
          }
        }
      } else if (fill.status === "rejected" || fill.status === "failed") {
        if (fill.reason === "zero_amount" || fill.reason === "insufficient_tokens") {
          deadUntil.set(sellMint, seq + DEAD_BATCHES);
          positions.delete(sellMint);
        }
      }
    }
  }
}

function syncAccount(msg: any, seq: number): void {
  const account = msg.account as any | undefined;
  if (!account) return;
  cash = lamports(account.cash_lamports);
  const held = new Map<string, { tokens: bigint; cost: bigint }>();
  const list = account.positions as any[] | undefined;
  if (list) {
    for (const item of list) {
      held.set(item.mint as string, {
        tokens: lamports(item.token_amount),
        cost: lamports(item.cost_lamports),
      });
    }
  }
  for (const mint of [...positions.keys()]) {
    const pos = positions.get(mint);
    if (pos === undefined) continue;
    const accountPos = held.get(mint);
    if (accountPos === undefined) {
      if (pos.lastFillSeq !== seq) positions.delete(mint);
    } else if (accountPos.tokens <= 0n) {
      positions.delete(mint);
    } else {
      pos.tokens = accountPos.tokens;
      pos.cost = accountPos.cost;
    }
  }
  for (const [mint, accountPos] of held) {
    if (accountPos.tokens <= 0n) continue;
    if (!positions.has(mint)) {
      const entryPrice = Number(accountPos.cost) / Number(accountPos.tokens);
      positions.set(mint, {
        mint,
        tokens: accountPos.tokens,
        cost: accountPos.cost,
        entryPrice,
        peakPrice: entryPrice,
        lastPrice: entryPrice,
        hasPrice: false,
        entrySeq: seq,
        tradeBase: tradeTotal.get(mint) ?? 0,
        lastFillSeq: -1,
      });
    }
  }
}

function entrySize(realReserve: bigint): bigint | null {
  if (realReserve >= SOL_17) {
    const byCapital = (capital * 2n) / 100n;
    const byReserve = (realReserve * 95n) / 10000n;
    return byCapital < byReserve ? byCapital : byReserve;
  }
  if (realReserve >= SOL_13) return SMALL_BUY;
  return null;
}

function processBatch(msg: any): void {
  const seq = msg.seq as number;
  const orders: Order[] = [];
  let counter = 0;
  const nextId = (prefix: string): string => {
    const id = `${prefix}-${seq}-${counter}`;
    counter += 1;
    return id;
  };

  applyFills(msg, seq);
  syncAccount(msg, seq);

  const candidates: Candidate[] = [];
  const exitNow = new Set<string>();
  const touched = new Set<string>();

  const events = (msg.events as any[] | undefined) ?? [];
  for (const ev of events) {
    const mint = ev.mint as string;
    if (ev.event === "CompleteEvent") {
      newborn.delete(mint);
      qualified.delete(mint);
      seenAny.add(mint);
      if (positions.has(mint)) exitNow.add(mint);
      continue;
    }
    if (ev.event === "CreateEvent") {
      // A token created inside this window is newborn and may be bought.
      if (!seenAny.has(mint)) newborn.add(mint);
      seenAny.add(mint);
      continue;
    }
    if (ev.event !== "TradeEvent") continue;
    const tradeCount = (tradeTotal.get(mint) ?? 0) + 1;
    tradeTotal.set(mint, tradeCount);
    latestR.set(mint, lamports(ev.real_sol_reserves));
    touched.add(mint);
    if (tradeCount === 1 && !firstTrade.has(mint)) {
      firstTrade.set(mint, {
        sol: lamports(ev.sol_amount),
        reserve: lamports(ev.real_sol_reserves),
      });
    }
    if (!seenAny.has(mint)) {
      // First sight is a trade with no creation in-window: still treat it
      // as newborn unless marks already showed it before the window.
      if (!ineligible.has(mint)) newborn.add(mint);
      seenAny.add(mint);
    }
  }

  const marks = (msg.marks as any[] | undefined) ?? [];
  for (const mark of marks) {
    const mint = mark.mint as string;
    if (!seenAny.has(mint)) {
      // Seen only in marks, never created or traded in-window: it predates
      // the window, so it is not a newborn and is never bought.
      ineligible.add(mint);
      seenAny.add(mint);
    }
    const reserve = lamports(mark.real_quote_reserves);
    if (reserve > 0n) {
      latestR.set(mint, reserve);
      touched.add(mint);
    }
    const pos = positions.get(mint);
    if (pos !== undefined) {
      const price = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
      if (price > 0) {
        pos.lastPrice = price;
        pos.hasPrice = true;
        if (price > pos.peakPrice) pos.peakPrice = price;
      }
    }
  }

  // Entry: the first time a newborn token's latest real reserves enter the
  // band, buy it — full size at 17 SOL or more, 0.02 SOL in the 13-17 band.
  // A token is judged on its freshest reserves each batch, not only on its
  // very first trade, since reserves build up over its opening trades — but
  // only when the build is genuine: a token whose reserves spike to the band
  // in its first few trades is a single-whale pump that dumps, while one
  // that grinds there over ten or more of its own trades has broad buying
  // behind it. So a token qualifies only if its first crossing of 13 SOL
  // happens between its 10th and 30th trade. Qualification is sticky: a
  // token that qualifies early stays eligible until a slot frees up, so a
  // busy book cannot let its window lapse.
  const MIN_ENTRY_TRADES = 10;
  const MAX_ENTRY_TRADES = 30;
  for (const mint of touched) {
    if (!newborn.has(mint)) continue;
    if (qualified.has(mint)) continue;
    const reserve = latestR.get(mint);
    if (reserve === undefined) continue;
    // Backup path: a first trade of at least 0.5 SOL uses the band rule
    // directly, whatever trade the token is on. This is what makes a
    // lone 20 SOL opening trade a full-size buy.
    const first = firstTrade.get(mint);
    if (first !== undefined && first.sol >= SOL_HALF) {
      if (entrySize(first.reserve) !== null) {
        qualified.add(mint);
        continue;
      }
    }
    if (reserve >= SOL_13 && !crossTc.has(mint)) {
      crossTc.set(mint, tradeTotal.get(mint) ?? 0);
    }
    const crossedAt = crossTc.get(mint);
    if (crossedAt === undefined) continue;
    if (crossedAt < MIN_ENTRY_TRADES || crossedAt > MAX_ENTRY_TRADES) continue;
    if (entrySize(reserve) !== null) qualified.add(mint);
  }

  // Exits first, so an eviction sell and a fresh buy can share one reply.
  for (const pos of [...positions.values()]) {
    if (pos.tokens <= 0n) continue;
    if (isDead(pos.mint, seq)) continue;
    if (pendingSellMints.has(pos.mint)) continue;
    let sell = false;
    if (exitNow.has(pos.mint)) {
      sell = true;
    } else {
      if (pos.hasPrice) {
        const ret = pos.lastPrice / pos.entryPrice;
        if (ret >= TAKE_PROFIT || ret <= STOP_LOSS) {
          sell = true;
        } else if (pos.peakPrice > pos.entryPrice && pos.lastPrice <= pos.peakPrice * TRAIL_DROP) {
          sell = true;
        }
      }
      if (!sell && (tradeTotal.get(pos.mint) ?? 0) - pos.tradeBase >= MAX_HOLD_TRADES) {
        sell = true;
      }
      if (!sell && seq - pos.entrySeq >= BACKSTOP_BATCHES) {
        sell = true;
      }
    }
    if (sell && orders.length < maxOrdersPerBatch) {
      const id = nextId("s");
      orders.push({
        side: "sell",
        client_id: id,
        mint: pos.mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingSells.set(id, pos.mint);
      pendingSellMints.add(pos.mint);
    }
  }

  // Qualified newborns are attempted whenever a slot is free, sized on
  // their freshest reserves; a token whose reserves fell back out of the
  // band waits for them to return.
  for (const mint of qualified) {
    if (attempted.has(mint)) continue;
    if (positions.has(mint)) continue;
    if (hasPendingBuy(mint)) continue;
    if (pendingSellMints.has(mint)) continue;
    if (isDead(mint, seq)) continue;
    const reserve = latestR.get(mint);
    if (reserve === undefined) continue;
    const size = entrySize(reserve);
    if (size === null) continue;
    candidates.push({ mint, size, realReserve: reserve });
  }

  for (const candidate of candidates) {
    if (attempted.has(candidate.mint)) continue;
    if (positions.has(candidate.mint)) continue;
    if (hasPendingBuy(candidate.mint)) continue;
    if (pendingSellMints.has(candidate.mint)) continue;
    if (isDead(candidate.mint, seq)) continue;
    let size = candidate.size;
    const reserveCap = (candidate.realReserve * BigInt(maxOrderBps)) / 10000n;
    if (size > reserveCap) size = reserveCap;
    if (size > cash) size = cash;
    if (size < MIN_BUY) continue;
    if (orders.length >= maxOrdersPerBatch) break;
    if (openSlotCount() >= maxOpen) {
      // Evict the worst open position (lowest mark versus entry; a
      // position with no mark yet counts as flat).
      let worst: Position | null = null;
      let worstRet = Infinity;
      for (const pos of positions.values()) {
        if (pos.tokens <= 0n) continue;
        if (pendingSellMints.has(pos.mint)) continue;
        if (isDead(pos.mint, seq)) continue;
        const ret = pos.hasPrice ? pos.lastPrice / pos.entryPrice : 0;
        if (ret < worstRet) {
          worstRet = ret;
          worst = pos;
        }
      }
      if (worst === null) continue;
      if (orders.length >= maxOrdersPerBatch) break;
      const sellId = nextId("s");
      orders.push({
        side: "sell",
        client_id: sellId,
        mint: worst.mint,
        token_amount: worst.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingSells.set(sellId, worst.mint);
      pendingSellMints.add(worst.mint);
    }
    const buyId = nextId("b");
    orders.push({
      side: "buy",
      client_id: buyId,
      mint: candidate.mint,
      quote_lamports: size.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    attempted.add(candidate.mint);
    qualified.delete(candidate.mint);
    pendingBuys.set(buyId, {
      mint: candidate.mint,
      entrySeq: seq,
      tradeBase: tradeTotal.get(candidate.mint) ?? 0,
    });
    cash -= size;
  }

  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
}

function handleLine(line: string): void {
  if (line.length === 0) return;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    capital = lamports(msg.capital.lamports);
    maxOpen = msg.caps.max_open_positions;
    maxOrdersPerBatch = msg.caps.max_orders_per_batch;
    maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
    cash = capital;
    return;
  }
  if (msg.type === "done") {
    process.stdout.write("", () => process.exit(0));
    return;
  }
  if (msg.type === "batch") {
    processBatch(msg);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    handleLine(line);
    index = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.length > 0) handleLine(buffer);
  process.exit(0);
});
