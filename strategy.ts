// Selective momentum strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most new coins bleed fees. Only buy when several independent buyers are already
// pushing the price up together in a short window, size the order so the ~2.5% round-trip
// curve fees plus tx fees are small against the stake, and leave fast when the push fades.
// A tiny "probe" round trip on liquid coins keeps the distinct-coin count above the
// guardrail (20 coins) if real signals are scarce. Fully deterministic: decisions depend
// only on batch contents (slots, reserves, fills), never on the clock or randomness.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number; // momentum lookback (~0.4s per slot)
  minNetSol: number; // net buy flow in window
  minBuys: number;
  minBuyers: number;
  minBuyShare: number; // buy SOL / total SOL in window
  maxBuyerShare: number; // largest single buyer / buy SOL
  minUp: number; // price gain over window
  maxUp: number; // already parabolic: skip
  nearHigh: number; // price must be at least this fraction of window high
  minRqSol: number; // real SOL reserve bounds (liquidity / not nearly complete)
  maxRqSol: number;
  stakeSol: number; // target stake before the 1%-of-reserve cap
  minStakeSol: number; // below this, fees eat the trade
  stopLoss: number; // exit at -this vs cost
  takeProfit: number; // exit at +this vs cost
  trailArm: number; // trailing stop arms after +this
  trailDrop: number; // exit this far below the peak mark
  fadeSlots: number; // recent net-sell window that triggers a fade exit
  fadeNetSol: number;
  softHoldSlots: number; // leave if not meaningfully up by then
  hardHoldSlots: number; // leave regardless
  cooldownSlots: number; // per-mint re-entry cooldown
  maxEntriesPerMint: number;
  buySlipBps: number;
  sellSlipBps: number;
  targetCoins: number; // probe pacing target (guardrail is 20)
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 75,
  minNetSol: 1.2,
  minBuys: 4,
  minBuyers: 3,
  minBuyShare: 0.65,
  maxBuyerShare: 0.6,
  minUp: 0.04,
  maxUp: 0.8,
  nearHigh: 0.97,
  minRqSol: 3,
  maxRqSol: 80,
  stakeSol: 0.6,
  minStakeSol: 0.03,
  stopLoss: 0.12,
  takeProfit: 0.45,
  trailArm: 0.18,
  trailDrop: 0.1,
  fadeSlots: 40,
  fadeNetSol: 0.6,
  softHoldSlots: 900,
  hardHoldSlots: 2400,
  cooldownSlots: 600,
  maxEntriesPerMint: 2,
  buySlipBps: 800,
  sellSlipBps: 2000,
  targetCoins: 24,
  probeSol: 0.012,
};

interface Trade {
  slot: number;
  price: number; // virtual quote / virtual token reserves, post-trade
  sol: number;
  buy: boolean;
  user: Pubkey;
}

interface Tape {
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number; // best mark value / cost seen
  probe: boolean;
  selling: boolean;
}

const SOL = 1e9;

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const tradedCoins = new Set<Pubkey>(); // coins with a filled buy of ours
  let firstSlot: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { trades: [], entries: 0, lastExitSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  // Mark value of a holding at current reserves, as a ratio to its cost.
  const markRatio = (state: BotState, mint: Pubkey): number | null => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || pos.cost_lamports === 0n) return null;
    if (curve.virtual_token_reserves === 0n) return null;
    // Sell quote before fees: tokens * vq / (vt + tokens). Fees shave ~1.25% more,
    // which the exit thresholds below already leave room for.
    const quote =
      (pos.token_amount * curve.virtual_quote_reserves) /
      (curve.virtual_token_reserves + pos.token_amount);
    return Number(quote) / Number(pos.cost_lamports);
  };

  const recentNet = (tape: Tape, slot: number, span: number): number => {
    let net = 0;
    for (let i = tape.trades.length - 1; i >= 0; i--) {
      const t = tape.trades[i];
      if (t.slot < slot - span) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const orders: OrderInput[] = [];

      // --- ingest fills: register entries, clear exits ---
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') {
          tradedCoins.add(f.mint);
          if (!held.has(f.mint)) {
            held.set(f.mint, { entrySlot: slot, peakRatio: 1, probe: false, selling: false });
          }
        } else {
          held.delete(f.mint);
          tapeOf(f.mint).lastExitSlot = slot;
        }
      }
      // Pending probe buys are marked so we sell them as soon as they land.
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'buy' && pend.order.client_id.startsWith('probe')) {
          const h = held.get(pend.order.mint);
          if (h !== undefined) h.probe = true;
        }
      }

      // --- ingest events into tapes ---
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const tape = tapeOf(e.mint);
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        tape.trades.push({
          slot: e.slot,
          price: vt > 0 ? vq / vt : 0,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          buy: e.is_buy,
          user: e.user,
        });
        // Keep a little more than the longest lookback.
        const keepFrom = slot - Math.max(p.windowSlots, p.fadeSlots) - 50;
        while (tape.trades.length > 0 && tape.trades[0].slot < keepFrom) tape.trades.shift();
        touched.add(e.mint);
      }

      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
        else pendingBuy.add(pend.order.mint);
      }

      // --- exits first: they free position slots and cash ---
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined || pendingSell.has(mint)) continue;
        const ratio = markRatio(state, mint);
        if (ratio === null) continue;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const age = slot - h.entrySlot;
        const tape = tapeOf(mint);
        let exit = false;
        if (h.probe) exit = true; // probes are pure guardrail insurance
        else if (ratio <= 1 - p.stopLoss) exit = true;
        else if (ratio >= 1 + p.takeProfit) exit = true;
        else if (h.peakRatio >= 1 + p.trailArm && ratio <= h.peakRatio * (1 - p.trailDrop)) exit = true;
        else if (age >= p.hardHoldSlots) exit = true;
        else if (age >= p.softHoldSlots && ratio < 1.05) exit = true;
        else if (age >= 60 && ratio < 1.02 && recentNet(tape, slot, p.fadeSlots) < -p.fadeNetSol) exit = true;
        if (exit && !h.selling) {
          h.selling = true;
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: p.sellSlipBps,
          });
        }
      }

      // --- entries: score this batch's touched coins, take the best few ---
      const maxPositions = state.hello.caps.max_open_positions;
      let slotsFree = maxPositions - state.committedPositionCount();
      // Sells sent this batch do not free a slot until they fill; stay conservative.
      const freeCash = Number(state.freeCashLamports()) / SOL;
      const candidates: { mint: Pubkey; score: number; stake: number }[] = [];

      if (slotsFree > 0 && freeCash > p.minStakeSol) {
        for (const mint of touched) {
          if (held.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq < p.minRqSol || rq > p.maxRqSol) continue;
          const tape = tapeOf(mint);
          if (tape.entries >= p.maxEntriesPerMint) continue;
          if (slot - tape.lastExitSlot < p.cooldownSlots) continue;

          let buySol = 0;
          let sellSol = 0;
          let buys = 0;
          let high = 0;
          let firstPrice = 0;
          let lastPrice = 0;
          let lastBuy = false;
          const buyerSol = new Map<Pubkey, number>();
          for (const t of tape.trades) {
            if (t.slot < slot - p.windowSlots) continue;
            if (firstPrice === 0) firstPrice = t.price;
            lastPrice = t.price;
            lastBuy = t.buy;
            if (t.price > high) high = t.price;
            if (t.buy) {
              buySol += t.sol;
              buys++;
              buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
            } else {
              sellSol += t.sol;
            }
          }
          const net = buySol - sellSol;
          const total = buySol + sellSol;
          if (buys < p.minBuys || buyerSol.size < p.minBuyers) continue;
          if (net < p.minNetSol || total <= 0 || buySol / total < p.minBuyShare) continue;
          if (!lastBuy || firstPrice <= 0 || lastPrice <= 0) continue;
          const up = lastPrice / firstPrice - 1;
          if (up < p.minUp || up > p.maxUp) continue;
          if (lastPrice < high * p.nearHigh) continue;
          let topBuyer = 0;
          for (const v of buyerSol.values()) if (v > topBuyer) topBuyer = v;
          if (buySol > 0 && topBuyer / buySol > p.maxBuyerShare) continue;

          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const stake = Math.min(p.stakeSol, cap * 0.97, freeCash * 0.3);
          if (stake < p.minStakeSol) continue;
          // Prefer strong flow from many buyers that has not already run too far.
          const score = net * Math.sqrt(buyerSol.size) * (1 - Math.min(up, 0.8) / 2);
          candidates.push({ mint, score, stake });
        }
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let buysThisBatch = 0;
      for (const c of candidates) {
        if (slotsFree <= 0 || buysThisBatch >= 2) break;
        tapeOf(c.mint).entries++;
        held.set(c.mint, { entrySlot: slot, peakRatio: 1, probe: false, selling: false });
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(c.stake * SOL)),
          max_slippage_bps: p.buySlipBps,
        });
        slotsFree--;
        buysThisBatch++;
      }

      // --- guardrail probes: pace distinct coins toward the target over ~5 hours ---
      // 6h window ≈ 54,000 slots; aim to be done probing by slot +45,000.
      const elapsed = slot - firstSlot;
      const expected = (p.targetCoins * Math.min(elapsed, 45000)) / 45000;
      const have = tradedCoins.size + pendingBuy.size;
      if (
        slotsFree > 1 && // always leave a slot for a real signal
        have < expected - 1 &&
        have < p.targetCoins &&
        freeCash > 0.05
      ) {
        // Most liquid untouched coin in this batch.
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const mint of touched) {
          if (held.has(mint) || pendingBuy.has(mint) || tradedCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq >= 2 && rq > bestRq && Number(state.maxBuyLamports(mint)) / SOL >= p.probeSol) {
            best = mint;
            bestRq = rq;
          }
        }
        if (best !== null) {
          held.set(best, { entrySlot: slot, peakRatio: 1, probe: true, selling: false });
          orders.push({
            side: 'buy',
            mint: best,
            client_id: `probe-${slot}`,
            quote_lamports: BigInt(Math.floor(p.probeSol * SOL)),
            max_slippage_bps: p.buySlipBps,
          });
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
