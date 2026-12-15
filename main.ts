import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const MIN_QUAL_BUY_LAMPORTS = 10_000_000n;
const SAFE_MIN_BUY_LAMPORTS = 11_500_000n;
const MAX_SINGLE_BUY_LAMPORTS = 1_500_000_000n;

// Core Absorption Engine (Tier 1) parameters — center of the validated plateau
const CORE_MIN_AGE = 150;
const CORE_MIN_RQ = 8n * LAMPORTS_PER_SOL;
const CORE_MAX_RQ = 80n * LAMPORTS_PER_SOL;
const CORE_MAX_TOP3 = 0.32;
const CORE_MAX_SNIPER = 0.15;
const CORE_MIN_BUYERS_3S = 3;
const CORE_MIN_SELL_3S = 1_500_000_000n; // 1.5 SOL sold in last 3 slots
const CORE_MAX_DROP_6S = 0.14;
const CORE_HOLD_SLOTS = 200;

// Secondary Guardrail Diversification Engine (Tier 2) parameters
const TARGET_QUAL_MINTS = 26;
const GUARD_MIN_AGE = 45;
const GUARD_MIN_RQ = 2n * LAMPORTS_PER_SOL;
const GUARD_MAX_RQ = 75n * LAMPORTS_PER_SOL;
const GUARD_MAX_TOP3 = 0.45;
const GUARD_MAX_SNIPER = 0.25;
const GUARD_HOLD_SLOTS = 8;

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  quoteLamports: bigint;
  user: Pubkey;
  price: number;
}

interface MintTrack {
  mint: Pubkey;
  creator: Pubkey;
  createSlot: number;
  initRealTokens: bigint;
  balances: Map<Pubkey, bigint>;
  snipers: Set<Pubkey>;
  recent: RecentTrade[];
  enteredCore: boolean;
  enteredGuard: boolean;
  lastExitSlot: number;
}

interface OpenMeta {
  tier: 'core' | 'guard';
  openedSlot: number;
  targetExitSlot: number;
  boughtLamports: bigint;
  sellAttempts: number;
}

interface Candidate {
  mint: Pubkey;
  tier: 'core' | 'guard';
  score: number;
  spendLamports: bigint;
  maxSlippageBps: number;
}

function priceFromReserves(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function createStrategy() {
  const tracks = new Map<Pubkey, MintTrack>();
  const openMeta = new Map<Pubkey, OpenMeta>();
  const pendingBuyTier = new Map<string, 'core' | 'guard'>();
  const qualifiedMints = new Set<Pubkey>();
  let totalBatches = 0;

  function computeHolderMetrics(tr: MintTrack, curRealTokens: bigint): { top3: number; sniperShare: number; holders: number } {
    const heldTotal = tr.initRealTokens > curRealTokens ? Number(tr.initRealTokens - curRealTokens) : 1;
    let t1 = 0;
    let t2 = 0;
    let t3 = 0;
    let sniperHeld = 0;

    for (const [wallet, bal] of tr.balances) {
      const amt = Number(bal);
      if (amt <= 0) continue;
      const sh = amt / heldTotal;
      if (sh > t1) {
        t3 = t2;
        t2 = t1;
        t1 = sh;
      } else if (sh > t2) {
        t3 = t2;
        t2 = sh;
      } else if (sh > t3) {
        t3 = sh;
      }
      if (tr.snipers.has(wallet)) sniperHeld += amt;
    }

    return {
      top3: t1 + t2 + t3,
      sniperShare: sniperHeld / heldTotal,
      holders: tr.balances.size,
    };
  }

  function hasPendingOrder(state: BotState, mint: Pubkey, side?: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && (side === undefined || p.order.side === side)) {
        return true;
      }
    }
    return false;
  }

  function processFills(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      const tier = pendingBuyTier.get(fill.client_id);
      if (tier !== undefined) pendingBuyTier.delete(fill.client_id);

      if (fill.side === 'buy' && fill.status === 'filled') {
        const paid = BigInt(fill.quote_lamports);
        const existing = openMeta.get(fill.mint);
        if (existing) {
          existing.boughtLamports += paid;
        } else {
          const resolvedTier = tier ?? 'guard';
          const hold = resolvedTier === 'core' ? CORE_HOLD_SLOTS : GUARD_HOLD_SLOTS;
          openMeta.set(fill.mint, {
            tier: resolvedTier,
            openedSlot: fill.slot,
            targetExitSlot: fill.slot + hold,
            boughtLamports: paid,
            sellAttempts: 0,
          });
        }
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        const pos = state.positions.get(fill.mint);
        if (pos === undefined || pos.token_amount === 0n) {
          const meta = openMeta.get(fill.mint);
          if (meta !== undefined && meta.boughtLamports >= MIN_QUAL_BUY_LAMPORTS) {
            qualifiedMints.add(fill.mint);
          }
          openMeta.delete(fill.mint);
          const tr = tracks.get(fill.mint);
          if (tr) tr.lastExitSlot = fill.slot;
        }
      }
    }
  }

  function ingestEvents(batch: Batch): Set<Pubkey> {
    const activeMints = new Set<Pubkey>();
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        tracks.set(ev.mint, {
          mint: ev.mint,
          creator: ev.creator,
          createSlot: ev.slot,
          initRealTokens: BigInt(ev.real_token_reserves),
          balances: new Map(),
          snipers: new Set(),
          recent: [],
          enteredCore: false,
          enteredGuard: false,
          lastExitSlot: -1,
        });
      } else if (ev.event === 'TradeEvent') {
        const tr = tracks.get(ev.mint);
        if (!tr) continue;
        activeMints.add(ev.mint);
        const tok = BigInt(ev.token_amount);
        const q = BigInt(ev.quote_amount);
        const prev = tr.balances.get(ev.user) ?? 0n;
        const next = ev.is_buy ? prev + tok : prev > tok ? prev - tok : 0n;
        if (next > 0n) tr.balances.set(ev.user, next);
        else tr.balances.delete(ev.user);

        if (ev.is_buy && ev.slot - tr.createSlot <= 2) {
          tr.snipers.add(ev.user);
        }

        const p = priceFromReserves(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
        tr.recent.push({
          slot: ev.slot,
          isBuy: ev.is_buy,
          quoteLamports: q,
          user: ev.user,
          price: p,
        });
      }
    }

    // Prune sliding windows for mints active in this slot
    const cutoff = batch.slot - 12;
    for (const mint of activeMints) {
      const tr = tracks.get(mint);
      if (!tr) continue;
      let keepIdx = 0;
      while (keepIdx < tr.recent.length && tr.recent[keepIdx]!.slot < cutoff) {
        keepIdx++;
      }
      if (keepIdx > 0) tr.recent.splice(0, keepIdx);
    }

    return activeMints;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      totalBatches++;
      processFills(state, batch);
      const activeMints = ingestEvents(batch);

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();

      // 1. Evaluate exits first (deterministic mint order)
      const heldMints = [...state.positions.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= maxOrders) break;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || pos.token_amount <= 0n || !curve || curve.complete) continue;
        if (hasPendingOrder(state, mint, 'sell')) continue;

        const meta = openMeta.get(mint);
        const shouldExit = meta === undefined || batch.slot >= meta.targetExitSlot;
        if (shouldExit && freeCash >= txFee) {
          const attempts = meta ? meta.sellAttempts : 0;
          const slipBps = attempts === 0 ? 3500 : 6000;
          if (meta) meta.sellAttempts++;
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: slipBps,
          });
          freeCash -= txFee;
        }
      }

      // 2. Evaluate new entries
      const maxOpen = state.hello.caps.max_open_positions;
      let committedOpen = state.committedPositionCount();
      if (committedOpen >= maxOpen || orders.length >= maxOrders) {
        return orders;
      }

      const needGuardrail = qualifiedMints.size + openMeta.size < TARGET_QUAL_MINTS;
      const candidates: Candidate[] = [];

      const sortedActive = [...activeMints].sort();
      for (const mint of sortedActive) {
        if (state.positions.has(mint) || hasPendingOrder(state, mint)) continue;
        const tr = tracks.get(mint);
        const curve = state.curves.get(mint);
        if (!tr || !curve || curve.complete || tr.recent.length === 0) continue;

        const age = batch.slot - tr.createSlot;
        const rq = curve.real_quote_reserves;
        const maxBuy = (state.maxBuyLamports(mint) * 98n) / 100n;
        if (maxBuy < SAFE_MIN_BUY_LAMPORTS) continue;

        // Compute 3-slot & 6-slot microstructure statistics
        let sell3s = 0n;
        let buy3s = 0n;
        const buyers3s = new Set<Pubkey>();
        let maxPrice6s = 0;
        let curPrice = 0;

        for (let i = tr.recent.length - 1; i >= 0; i--) {
          const r = tr.recent[i]!;
          const dt = batch.slot - r.slot;
          if (i === tr.recent.length - 1) curPrice = r.price;
          if (dt <= 6 && r.price > maxPrice6s) maxPrice6s = r.price;
          if (dt <= 3) {
            if (r.isBuy) {
              buy3s += r.quoteLamports;
              buyers3s.add(r.user);
            } else {
              sell3s += r.quoteLamports;
            }
          }
          if (dt > 6) break;
        }

        const drop6s = maxPrice6s > 0 ? 1 - curPrice / maxPrice6s : 1;

        // Tier 1: Core Mature Decentralized Absorption
        if (
          !tr.enteredCore &&
          age >= CORE_MIN_AGE &&
          rq >= CORE_MIN_RQ &&
          rq <= CORE_MAX_RQ &&
          buyers3s.size >= CORE_MIN_BUYERS_3S &&
          sell3s >= CORE_MIN_SELL_3S &&
          drop6s <= CORE_MAX_DROP_6S
        ) {
          const hm = computeHolderMetrics(tr, curve.real_token_reserves);
          if (hm.top3 <= CORE_MAX_TOP3 && hm.sniperShare <= CORE_MAX_SNIPER) {
            const spend = maxBuy > MAX_SINGLE_BUY_LAMPORTS ? MAX_SINGLE_BUY_LAMPORTS : maxBuy;
            const score = 100 + Number(rq) / 1e9 + (1 - hm.top3) * 10 + buyers3s.size;
            candidates.push({
              mint,
              tier: 'core',
              score,
              spendLamports: spend,
              maxSlippageBps: 900,
            });
            continue;
          }
        }

        // Tier 2: Low-drag Guardrail Diversification (only while building toward 20+ qualifying mints)
        if (
          needGuardrail &&
          !tr.enteredCore &&
          !tr.enteredGuard &&
          age >= GUARD_MIN_AGE &&
          rq >= GUARD_MIN_RQ &&
          rq <= GUARD_MAX_RQ &&
          buyers3s.size >= 2 &&
          buy3s >= 250_000_000n &&
          drop6s <= 0.08 &&
          totalBatches % 3 === 0
        ) {
          const hm = computeHolderMetrics(tr, curve.real_token_reserves);
          if (hm.top3 <= GUARD_MAX_TOP3 && hm.sniperShare <= GUARD_MAX_SNIPER && hm.holders >= 15) {
            const score = 10 + (1 - hm.top3) * 5 + Number(rq) / 1e10;
            candidates.push({
              mint,
              tier: 'guard',
              score,
              spendLamports: SAFE_MIN_BUY_LAMPORTS,
              maxSlippageBps: 600,
            });
          }
        }
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

      for (const c of candidates) {
        if (committedOpen >= maxOpen || orders.length >= maxOrders) break;
        // Reserve at least 1 slot for Core Tier-1 signals unless this IS a Core signal
        if (c.tier === 'guard' && committedOpen >= maxOpen - 1) continue;
        if (freeCash < c.spendLamports + txFee * 2n) continue;

        const clientId = state.clientId();
        pendingBuyTier.set(clientId, c.tier);
        const tr = tracks.get(c.mint)!;
        if (c.tier === 'core') tr.enteredCore = true;
        else tr.enteredGuard = true;

        orders.push({
          side: 'buy',
          client_id: clientId,
          mint: c.mint,
          quote_lamports: c.spendLamports,
          max_slippage_bps: c.maxSlippageBps,
        });
        freeCash -= c.spendLamports + txFee;
        committedOpen++;
      }

      return orders;
    },
  };
}

await runBot(createStrategy());
