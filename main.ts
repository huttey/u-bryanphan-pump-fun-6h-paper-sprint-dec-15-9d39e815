// Selective momentum bot for the pump.fun 6h paper sprint (pumpfun-replay/v2).
//
// How a run flows: the harness sends one hello message (capital, caps, fees),
// then a batch per slot that carries events. For each batch this bot returns
// orders; an order decided on the batch for slot s fills at slot s + latency.
//
// Most new pump.fun coins die within minutes, so this bot never buys a fresh
// create. A coin must first prove real demand: enough real SOL reserve, a
// burst of net buying from several distinct buyers in a short slot window,
// and a price that is rising but has not already run too far. Entries start
// small and only add while that demand persists, because the per-batch buy
// cap (1% of real reserve) makes one big order impossible anyway. Exits are
// mechanical: stop loss, trailing stop once in profit, a hard take profit,
// a time stop, an instant exit if the creator sells, and a flow-fade exit
// when net selling takes over. No new entries late in the 6h window, and
// everything is sold before the window ends so the flatten price (with its
// fees) is not left to chance.
//
// Paper money only. No secrets, no network, no files: hello, batch and slot
// data from the harness are the only inputs, orders are the only output.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  // Entry signal, measured over the last `flowSlots` slots of tape.
  flowSlots: number;
  minNetBuySol: number;
  minBuys: number;
  minBuyers: number;
  maxSellShare: number;
  minRealSol: number;
  maxRealSol: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minRunup: number;
  maxRunup: number;
  nearHigh: number;
  // Sizing.
  firstBuySol: number;
  addBuySol: number;
  maxStakeSol: number;
  minBuySol: number;
  maxExposureSol: number;
  maxBuysPerBatch: number;
  buySlippageBps: number;
  // Exits, as fractions of cost unless noted.
  stopLoss: number;
  takeProfit: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
  staleHoldSlots: number;
  fadeSlots: number;
  fadeNetSellSol: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  // Window pacing, seconds since the first batch with a block time.
  entryCutoffSecs: number;
  flattenSecs: number;
}

// Tuned on the kit dev window with a local sim port. The first version used
// a 45-slot flow window, a low reserve floor and a young minimum age, and
// lost about 2 SOL: by the time 45 slots of net buying printed, the move
// was over and entries bought the top, mostly on coins that then died.
// Sweeps over four separate 6h slices of the dev day (not just the first,
// which flattered loose settings) favoured a short 8-slot burst window, a
// coin at least ~250 slots old with 13+ SOL of real reserve, a near-high
// price filter, and exits that let a rare runner run. Values below sit in
// the middle of flat sweep regions, not on single best cells. The bot
// trades rarely by design: a handful of round trips per 6h window.
export const DEFAULT_PARAMS: Params = {
  flowSlots: 8,
  minNetBuySol: 2,
  minBuys: 7,
  minBuyers: 5,
  maxSellShare: 0.35,
  minRealSol: 13,
  maxRealSol: 70,
  minAgeSlots: 250,
  maxAgeSlots: 4000,
  minRunup: 0.15,
  maxRunup: 2.5,
  nearHigh: 0.92,
  firstBuySol: 0.12,
  addBuySol: 0.25,
  maxStakeSol: 0.9,
  minBuySol: 0.02,
  maxExposureSol: 4,
  maxBuysPerBatch: 2,
  buySlippageBps: 500,
  stopLoss: 0.2,
  takeProfit: 1.3,
  trailArm: 0.3,
  trailDrop: 0.17,
  maxHoldSlots: 2600,
  staleHoldSlots: 700,
  fadeSlots: 25,
  fadeNetSellSol: 0.5,
  cooldownSlots: 600,
  maxEntriesPerCoin: 2,
  entryCutoffSecs: 5 * 3600 + 900,
  flattenSecs: 5 * 3600 + 3000,
};

const SOL = Number(LAMPORTS_PER_SOL);
const CURVE_FEE = 0.0125; // protocol + creator fallback bps from hello, approx.

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  createdSlot: number | null;
  /** First slot this bot saw the coin trade; covers coins created before
   * the window opened, whose CreateEvent never arrives in a batch. */
  seenSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  firstPrice: number;
  peakPrice: number;
  ticks: Tick[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  spentSol: number;
  peakValueSol: number;
  exiting: boolean;
  lastBuySlot: number;
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  let startSecs: number | null = null;

  const coinOf = (mint: string): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        createdSlot: null,
        seenSlot: null,
        creator: null,
        creatorSold: false,
        firstPrice: 0,
        peakPrice: 0,
        ticks: [],
        entries: 0,
        lastExitSlot: -1_000_000,
      };
      coins.set(mint, c);
    }
    return c;
  };

  // Net flow, buy count and distinct buyers over the last `slots` slots.
  const flow = (c: Coin, now: number, slots: number) => {
    let net = 0;
    let buys = 0;
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i];
      if (t.slot <= now - slots) break;
      if (t.buy) {
        net += t.sol;
        buySol += t.sol;
        buys += 1;
        buyers.add(t.user);
      } else {
        net -= t.sol;
        sellSol += t.sol;
      }
    }
    return { net, buys, buyers: buyers.size, buySol, sellSol };
  };

  // What selling the whole position now would return, fees included.
  const closeValueSol = (state: BotState, mint: string): number | null => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return null;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves) / SOL;
    if (tokens <= 0 || vt <= 0 || vq <= 0) return null;
    const gross = (tokens * vq) / (vt + tokens);
    return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / SOL;
  };

  const signalOk = (state: BotState, mint: string, now: number): boolean => {
    const c = coinOf(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || c.creatorSold) return false;
    // Age from the CreateEvent when we saw it. A coin created before the
    // window has no create in any batch: require a long observed tape
    // instead, so its runup is measured against prices we actually saw.
    if (c.createdSlot !== null) {
      const age = now - c.createdSlot;
      if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    } else if (c.seenSlot === null || now - c.seenSlot < 300) {
      return false;
    }
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    const price =
      Number(curve.virtual_quote_reserves) / Math.max(1, Number(curve.virtual_token_reserves));
    if (c.firstPrice <= 0 || c.peakPrice <= 0) return false;
    const runup = price / c.firstPrice - 1;
    if (runup < p.minRunup || runup > p.maxRunup) return false;
    if (price < c.peakPrice * p.nearHigh) return false;
    const f = flow(c, now, p.flowSlots);
    if (f.net < p.minNetBuySol || f.buys < p.minBuys || f.buyers < p.minBuyers) return false;
    const total = f.buySol + f.sellSol;
    if (total > 0 && f.sellSol / total > p.maxSellShare) return false;
    return true;
  };

  return {
    onHello() {
      // The hello message fixes capital and caps; nothing to prepare.
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;

      // Fold this batch into the tape before deciding any orders.
      for (const e of batch.events) {
        if (startSecs === null && e.block_time !== null) startSecs = e.block_time;
        const c = coinOf(e.mint);
        if (e.event === 'CreateEvent') {
          c.createdSlot = e.slot;
          c.creator = e.creator;
          const vt = Number(e.virtual_token_reserves);
          if (vt > 0) c.firstPrice = Number(e.virtual_quote_reserves) / vt;
          c.peakPrice = c.firstPrice;
        } else if (e.event === 'TradeEvent') {
          if (c.seenSlot === null) c.seenSlot = e.slot;
          const curve = state.curves.get(e.mint);
          if (curve !== undefined) {
            const price =
              Number(curve.virtual_quote_reserves) /
              Math.max(1, Number(curve.virtual_token_reserves));
            if (c.firstPrice <= 0) c.firstPrice = price;
            if (price > c.peakPrice) c.peakPrice = price;
          }
          c.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.quote_amount) / SOL,
            user: e.user,
          });
          if (c.ticks.length > 400) c.ticks.splice(0, c.ticks.length - 400);
          if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSold = true;
        }
      }
      // A fill for a coin we no longer hold clears its held record.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          const pendingBuy = [...state.pending.values()].some(
            (o) => o.order.side === 'buy' && o.order.mint === mint,
          );
          if (!pendingBuy) held.delete(mint);
        }
      }

      const elapsed =
        startSecs === null ? 0 : Math.max(0, (batch.events.at(-1)?.block_time ?? startSecs) - startSecs);
      const flatten = elapsed >= p.flattenSecs;
      const entriesOpen = elapsed < p.entryCutoffSecs;

      // Exits first: freeing a position slot matters more than a new entry.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= orderCap) break;
        const h = held.get(mint) ?? {
          openedSlot: now,
          spentSol: Number(pos.cost_lamports) / SOL,
          peakValueSol: 0,
          exiting: false,
          lastBuySlot: now,
        };
        held.set(mint, h);
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost > h.spentSol) h.spentSol = cost;
        const value = closeValueSol(state, mint);
        if (value === null || h.exiting) continue;
        if (value > h.peakValueSol) h.peakValueSol = value;
        const c = coinOf(mint);
        const age = now - h.openedSlot;
        const fade = flow(c, now, p.fadeSlots);
        const exit =
          flatten ||
          c.creatorSold ||
          value <= cost * (1 - p.stopLoss) ||
          value >= cost * (1 + p.takeProfit) ||
          (h.peakValueSol >= cost * (1 + p.trailArm) &&
            value <= h.peakValueSol * (1 - p.trailDrop)) ||
          age >= p.maxHoldSlots ||
          (age >= p.staleHoldSlots && value < cost * 1.04) ||
          (fade.net <= -p.fadeNetSellSol && value < cost * 1.1);
        if (exit) {
          h.exiting = true;
          c.lastExitSlot = now;
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10_000,
          });
        }
      }

      if (!entriesOpen || flatten) return orders;

      // Exposure across held coins plus buys still in flight.
      let exposure = 0;
      for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / SOL;
      for (const o of state.pending.values()) {
        if (o.order.side === 'buy') exposure += Number(o.order.quote_lamports) / SOL;
      }
      let free = state.freeCashLamports();
      const tx = state.txFeeLamports();
      let positionSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let buysSent = 0;

      // Candidates: coins traded in this batch, strongest net flow first.
      const touched = [...new Set(batch.events.map((e) => e.mint))];
      const ranked = touched
        .map((mint) => ({ mint, net: flow(coinOf(mint), now, p.flowSlots).net }))
        .sort((a, b) => b.net - a.net);

      for (const { mint } of ranked) {
        if (orders.length >= orderCap || buysSent >= p.maxBuysPerBatch) break;
        const c = coinOf(mint);
        const h = held.get(mint);
        const isAdd = state.positions.has(mint) || h !== undefined;
        if (h?.exiting) continue;
        if (!isAdd) {
          if (positionSlots <= 0) continue;
          if (c.entries >= p.maxEntriesPerCoin) continue;
          if (now - c.lastExitSlot < p.cooldownSlots) continue;
        }
        if (!signalOk(state, mint, now)) continue;
        const spent = h?.spentSol ?? 0;
        if (spent >= p.maxStakeSol) continue;
        if (exposure >= p.maxExposureSol) continue;
        const wantSol = Math.min(
          isAdd ? p.addBuySol : p.firstBuySol,
          p.maxStakeSol - spent,
          p.maxExposureSol - exposure,
        );
        const cap = state.maxBuyLamports(mint);
        let amount = BigInt(Math.floor(wantSol * SOL));
        if (amount > cap) amount = cap;
        if (amount < BigInt(Math.floor(p.minBuySol * SOL))) continue;
        if (free < amount + tx) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: p.buySlippageBps,
        });
        free -= amount + tx;
        exposure += Number(amount) / SOL;
        buysSent += 1;
        if (!isAdd) {
          positionSlots -= 1;
          c.entries += 1;
          held.set(mint, {
            openedSlot: now,
            spentSol: Number(amount) / SOL,
            peakValueSol: 0,
            exiting: false,
            lastBuySlot: now,
          });
        } else if (h !== undefined) {
          h.spentSol += Number(amount) / SOL;
          h.lastBuySlot = now;
        }
      }
      return orders;
    },
  };
}

// The grader runs `node /bot/main.ts`; importing this file (local sim) must
// not start the bot, so only run when this file is the entrypoint.
const entry = process.argv[1] ?? '';
if (entry.endsWith('main.ts')) {
  await runBot(createBot());
}
