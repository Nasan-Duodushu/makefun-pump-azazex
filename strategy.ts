// Flow-and-depth scalper for the pump.fun paper replay.
//
// Idea, in one breath: most newborn curves die quietly, and chasing the first
// green candle mostly donates the curve fee to whoever sells next. So this bot
// waits until a coin already has real SOL depth, then only joins when the
// recent tape is broadly bought -- many distinct buyers, buy SOL clearly
// ahead of sell SOL, price climbing but not yet vertical -- and leaves fast:
// a modest take-profit, a tighter stop, a trailing give-back rule, and a
// clock that refuses to babysit a stalled position. Fees on this venue run
// roughly 1.25% a side plus a fixed ticket charge, so every rule below is
// sized to need a real move, not a wiggle, before a trade can pay for itself.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number; // SOL, as a float; precision is plenty for flow ratios
  user: string;
  price: number; // virtual quote per virtual token, scaled
}

interface CoinWatch {
  prints: TapePrint[];
  lastSeenSlot: number;
  cooldownUntil: number;
  entries: number;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number;
  peakRatio: number;
  costSol: number;
}

export interface FlowParams {
  windowPrints: number;
  minTradesSeen: number;
  minReserveSol: number;
  maxReserveSol: number;
  minBuyShare: number;
  minDistinctBuyers: number;
  maxSingleBuyShare: number;
  minWindowGain: number;
  maxWindowGain: number;
  sizeReserveBps: number;
  maxTicketSol: number;
  minTicketSol: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailGiveBack: number;
  maxHoldSlots: number;
  stallSlots: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  maxEntriesTotal: number;
}

export const DEFAULT_PARAMS: FlowParams = {
  windowPrints: 14,
  minTradesSeen: 26,
  minReserveSol: 7,
  maxReserveSol: 64,
  minBuyShare: 0.73,
  minDistinctBuyers: 6,
  maxSingleBuyShare: 0.36,
  minWindowGain: 0.04,
  maxWindowGain: 0.2,
  sizeReserveBps: 80,
  maxTicketSol: 0.4,
  minTicketSol: 0.035,
  takeProfit: 0.16,
  stopLoss: -0.065,
  trailArm: 0.055,
  trailGiveBack: 0.038,
  maxHoldSlots: 1500,
  stallSlots: 500,
  cooldownSlots: 2600,
  maxEntriesPerCoin: 2,
  maxEntriesTotal: 55,
};

function spotPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale by 1e9 before dividing so the float keeps useful digits.
  return Number((virtualQuote * 1_000_000_000n) / virtualToken) / 1_000_000_000;
}

export function createStrategy(params: FlowParams = DEFAULT_PARAMS) {
  const watch = new Map<string, CoinWatch>();
  const open = new Map<string, OpenTrade>();
  const selling = new Set<string>();
  let entriesTotal = 0;

  function watchFor(mint: string): CoinWatch {
    let w = watch.get(mint);
    if (!w) {
      w = { prints: [], lastSeenSlot: -1, cooldownUntil: -1, entries: 0 };
      watch.set(mint, w);
    }
    return w;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const slot = batch.slot;

      // --- ingest the tape -------------------------------------------------
      for (const ev of batch.events) {
        if (ev.event !== 'TradeEvent') continue;
        const w = watchFor(ev.mint);
        w.lastSeenSlot = ev.slot;
        w.prints.push({
          slot: ev.slot,
          buy: ev.is_buy,
          sol: Number(BigInt(ev.sol_amount)) / LAMPORTS,
          user: ev.user,
          price: spotPrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
        });
        if (w.prints.length > 48) w.prints.splice(0, w.prints.length - 48);
      }

      // --- reconcile fills we asked for ------------------------------------
      for (const fill of batch.fills) {
        if (fill.side === 'sell') selling.delete(fill.mint);
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy' && !open.has(fill.mint)) {
          const curve = state.curves.get(fill.mint);
          const price = curve ? spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
          open.set(fill.mint, {
            entrySlot: slot,
            entryPrice: price,
            peakRatio: 1,
            costSol: Number(BigInt(fill.quote_lamports)) / LAMPORTS,
          });
        }
        if (fill.side === 'sell') {
          open.delete(fill.mint);
          const w = watchFor(fill.mint);
          w.cooldownUntil = slot + params.cooldownSlots;
        }
      }
      // Positions the account no longer reports are gone (complete/flatten).
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint)) open.delete(mint);
      }

      // --- exits first: freeing a slot beats opening a new one -------------
      for (const [mint, trade] of open) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!holding || !curve || curve.complete || selling.has(mint)) continue;
        const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || trade.entryPrice <= 0) continue;
        const ratio = price / trade.entryPrice;
        if (ratio > trade.peakRatio) trade.peakRatio = ratio;
        const held = slot - trade.entrySlot;
        const gain = ratio - 1;
        const shouldSell =
          gain >= params.takeProfit ||
          gain <= params.stopLoss ||
          (trade.peakRatio - 1 >= params.trailArm && trade.peakRatio - ratio >= params.trailGiveBack) ||
          held >= params.maxHoldSlots ||
          (held >= params.stallSlots && gain > -0.02 && gain < 0.025);
        if (shouldSell) {
          selling.add(mint);
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: 900,
          });
        }
      }

      // --- entries ----------------------------------------------------------
      const pendingBuys = [...state.pending.values()].filter((p) => p.order.side === 'buy').length;
      let room = state.hello.caps.max_open_positions - state.positions.size - pendingBuys;
      if (room <= 0 || entriesTotal >= params.maxEntriesTotal) return orders;

      interface Candidate { mint: string; score: number; ticketSol: number }
      const candidates: Candidate[] = [];

      for (const [mint, w] of watch) {
        if (open.has(mint) || state.positions.has(mint)) continue;
        if (slot < w.cooldownUntil || w.entries >= params.maxEntriesPerCoin) continue;
        if (w.prints.length < params.minTradesSeen) continue;
        if (slot - w.lastSeenSlot > 90) continue; // tape must be alive right now
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserveSol < params.minReserveSol || reserveSol > params.maxReserveSol) continue;

        const win = w.prints.slice(-params.windowPrints);
        let buySol = 0;
        let sellSol = 0;
        let biggestBuy = 0;
        const buyers = new Set<string>();
        for (const p of win) {
          if (p.buy) {
            buySol += p.sol;
            buyers.add(p.user);
            if (p.sol > biggestBuy) biggestBuy = p.sol;
          } else {
            sellSol += p.sol;
          }
        }
        const flow = buySol + sellSol;
        if (flow <= 0 || buySol / flow < params.minBuyShare) continue;
        if (buyers.size < params.minDistinctBuyers) continue;
        if (biggestBuy / Math.max(buySol, 1e-9) > params.maxSingleBuyShare) continue;
        const first = win[0].price;
        const last = win[win.length - 1].price;
        if (first <= 0 || last <= 0) continue;
        const windowGain = last / first - 1;
        if (windowGain < params.minWindowGain || windowGain > params.maxWindowGain) continue;
        // The newest print should still be a buy: joining after the turn is
        // how a scalper becomes exit liquidity.
        if (!win[win.length - 1].buy) continue;

        const ticketSol = Math.min(
          params.maxTicketSol,
          (reserveSol * params.sizeReserveBps) / 10_000,
        );
        if (ticketSol < params.minTicketSol) continue;
        const score =
          (buySol / flow) * 2 + Math.min(windowGain, 0.15) * 3 + Math.min(buyers.size, 12) / 24;
        candidates.push({ mint, score, ticketSol });
      }

      candidates.sort((a, b) => b.score - a.score);
      const cashSol = Number(state.freeCashLamports()) / LAMPORTS;
      let spent = 0;
      for (const c of candidates) {
        if (room <= 0 || entriesTotal >= params.maxEntriesTotal) break;
        if (spent + c.ticketSol > cashSol * 0.6) continue;
        const cap = state.maxBuyLamports(c.mint);
        let lamports = BigInt(Math.floor(c.ticketSol * LAMPORTS));
        if (lamports > cap) lamports = (cap * 95n) / 100n;
        if (lamports < BigInt(Math.floor(params.minTicketSol * LAMPORTS))) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: lamports,
          max_slippage_bps: 650,
        });
        const w = watchFor(c.mint);
        w.entries += 1;
        entriesTotal += 1;
        spent += c.ticketSol;
        room -= 1;
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
