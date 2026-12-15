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

// Core Mature Decentralized Supply-Absorption Engine (Tier 1)
const CORE_MIN_AGE = 150;
const CORE_MIN_RQ = 8n * LAMPORTS_PER_SOL;
const CORE_MAX_RQ = 80n * LAMPORTS_PER_SOL;
const CORE_SCALE_MAX_RQ = 78n * LAMPORTS_PER_SOL;
const CORE_MAX_TOP3 = 0.32;
const CORE_MAX_SNIPER = 0.15;
const CORE_MIN_BUYERS_3S = 3;
const CORE_MIN_SELL_3S = 1_500_000_000n; // 1.5 SOL sold in last 3 slots
const CORE_MAX_DROP_6S = 0.14;
const CORE_HOLD_SLOTS = 200;
const CORE_MAX_TRANCHES = 5;
const CORE_SCALE_WINDOW_SLOTS = 30;
const CORE_MAX_CHASE_MULT = 1.12;
const CORE_MAX_POS_EQUITY_BPS = 3000n; // Max 30% of current equity per core position

// Drawdown risk throttles (far below the 50% competition cap)
const DD_REDUCE_THRESHOLD = 0.14;
const DD_PAUSE_SCALE_THRESHOLD = 0.22;

// Secondary Guardrail Diversification Engine (Tier 2)
const TARGET_QUAL_MINTS = 24;
const GUARD_URGENT_ELAPSED_SEC = 13_500; // 3.75h into a 6h window (deterministic chain block_time)
const GUARD_MIN_AGE = 60;
const GUARD_MIN_RQ = 2n * LAMPORTS_PER_SOL;
const GUARD_MAX_RQ = 75n * LAMPORTS_PER_SOL;
const GUARD_MAX_TOP3 = 0.42;
const GUARD_MAX_SNIPER = 0.25;
const GUARD_MIN_SELL_3S = 400_000_000n;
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
}

interface ScalePlan {
  mint: Pubkey;
  startSlot: number;
  maxTranches: number;
  sentTranches: number;
  lastSentSlot: number;
  entryPrice: number;
  targetPosLamports: bigint;
  sentLamports: bigint;
}

interface OpenMeta {
  tier: 'core' | 'guard';
  openedSlot: number;
  targetExitSlot: number;
  boughtLamports: bigint;
  sellAttempts: number;
}

interface PendingBuyInfo {
  tier: 'core' | 'guard';
  mint: Pubkey;
  quoteLamports: bigint;
}

interface Candidate {
  mint: Pubkey;
  tier: 'core' | 'guard';
  score: number;
  spendLamports: bigint;
  maxSlippageBps: number;
  maxTranches: number;
  entryPrice: number;
}

function priceFromReserves(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function estimateEquityLamports(state: BotState): bigint {
  let equity = state.cash;
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves <= 0n || pos.token_amount <= 0n) continue;
    const rawOut = (pos.token_amount * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + pos.token_amount);
    const cappedOut = rawOut > curve.real_quote_reserves ? curve.real_quote_reserves : rawOut;
    const netOut = (cappedOut * 9875n) / 10_000n;
    if (netOut > state.txFeeLamports()) {
      equity += netOut - state.txFeeLamports();
    }
  }
  return equity;
}

function createStrategy() {
  const tracks = new Map<Pubkey, MintTrack>();
  const openMeta = new Map<Pubkey, OpenMeta>();
  const scalePlans = new Map<Pubkey, ScalePlan>();
  const pendingBuyInfo = new Map<string, PendingBuyInfo>();
  const qualifiedMints = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;
  let peakEquity = 0n;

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
      const info = pendingBuyInfo.get(fill.client_id);
      if (info !== undefined) pendingBuyInfo.delete(fill.client_id);

      if (fill.side === 'buy') {
        if (fill.status === 'filled') {
          const paid = BigInt(fill.quote_lamports);
          const existing = openMeta.get(fill.mint);
          if (existing) {
            existing.boughtLamports += paid;
          } else {
            const resolvedTier = info?.tier ?? 'guard';
            const hold = resolvedTier === 'core' ? CORE_HOLD_SLOTS : GUARD_HOLD_SLOTS;
            openMeta.set(fill.mint, {
              tier: resolvedTier,
              openedSlot: fill.slot,
              targetExitSlot: fill.slot + hold,
              boughtLamports: paid,
              sellAttempts: 0,
            });
            const tr = tracks.get(fill.mint);
            if (tr) {
              if (resolvedTier === 'core') tr.enteredCore = true;
              else tr.enteredGuard = true;
            }
          }
        } else if (info && info.tier === 'core') {
          // Reclaim tranche budget if a buy failed or was rejected
          const plan = scalePlans.get(fill.mint);
          if (plan) {
            plan.sentLamports = plan.sentLamports > info.quoteLamports ? plan.sentLamports - info.quoteLamports : 0n;
            if (plan.sentTranches > 0) plan.sentTranches--;
            if (plan.sentTranches === 0 && !state.positions.has(fill.mint)) {
              scalePlans.delete(fill.mint);
            }
          }
        }
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        const pos = state.positions.get(fill.mint);
        if (pos === undefined || pos.token_amount === 0n) {
          const meta = openMeta.get(fill.mint);
          if (meta !== undefined && meta.boughtLamports >= MIN_QUAL_BUY_LAMPORTS) {
            qualifiedMints.add(fill.mint);
          }
          openMeta.delete(fill.mint);
          scalePlans.delete(fill.mint);
        }
      }
    }
  }

  function ingestEvents(batch: Batch): Set<Pubkey> {
    const activeMints = new Set<Pubkey>();
    for (const ev of batch.events) {
      if (ev.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = ev.block_time;
        latestBlockTime = ev.block_time;
      }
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

    // Prune sliding trade window older than 12 slots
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
      processFills(state, batch);
      const activeMints = ingestEvents(batch);

      const equity = estimateEquityLamports(state);
      if (equity > peakEquity) peakEquity = equity;
      const curDrawdown = peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();

      // 1. Evaluate due exits first (deterministic mint order)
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
          scalePlans.delete(mint);
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: slipBps,
          });
          freeCash -= txFee;
        }
      }

      // 2. Sequential scale-in tranches on confirmed Core positions
      const scaleKeys = [...scalePlans.keys()].sort();
      for (const mint of scaleKeys) {
        if (orders.length >= maxOrders) break;
        const plan = scalePlans.get(mint)!;
        const curve = state.curves.get(mint);
        if (
          !curve ||
          curve.complete ||
          batch.slot - plan.startSlot > CORE_SCALE_WINDOW_SLOTS ||
          plan.sentTranches >= plan.maxTranches
        ) {
          scalePlans.delete(mint);
          continue;
        }
        if (curDrawdown >= DD_PAUSE_SCALE_THRESHOLD) continue;
        if (batch.slot <= plan.lastSentSlot) continue;
        // Wait for the previous tranche fill to land before adding the next slice
        if (hasPendingOrder(state, mint)) continue;
        if (!state.positions.has(mint)) {
          scalePlans.delete(mint);
          continue;
        }
        if (curve.real_quote_reserves > CORE_SCALE_MAX_RQ) continue;

        const curPrice = priceFromReserves(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (plan.entryPrice > 0 && curPrice > plan.entryPrice * CORE_MAX_CHASE_MULT) continue;

        const maxBuy = (state.maxBuyLamports(mint) * 96n) / 100n;
        const room = plan.targetPosLamports > plan.sentLamports ? plan.targetPosLamports - plan.sentLamports : 0n;
        const spend = maxBuy < room ? maxBuy : room;
        if (spend < SAFE_MIN_BUY_LAMPORTS || freeCash < spend + txFee * 2n) continue;

        const clientId = state.clientId();
        pendingBuyInfo.set(clientId, { tier: 'core', mint, quoteLamports: spend });
        plan.sentTranches++;
        plan.sentLamports += spend;
        plan.lastSentSlot = batch.slot;
        orders.push({
          side: 'buy',
          client_id: clientId,
          mint,
          quote_lamports: spend,
          max_slippage_bps: 900,
        });
        freeCash -= spend + txFee;
      }

      // 3. Evaluate new entries
      const maxOpen = state.hello.caps.max_open_positions;
      let committedOpen = state.committedPositionCount();
      if (orders.length >= maxOrders) {
        return orders;
      }

      const elapsedSec = firstBlockTime !== null && latestBlockTime !== null ? latestBlockTime - firstBlockTime : 0;
      const needGuardrail = qualifiedMints.size + openMeta.size < TARGET_QUAL_MINTS;
      const urgentGuardrail = needGuardrail && elapsedSec >= GUARD_URGENT_ELAPSED_SEC;
      const maxPosLamports = (equity * CORE_MAX_POS_EQUITY_BPS) / 10_000n;
      const candidates: Candidate[] = [];

      const sortedActive = [...activeMints].sort();
      for (const mint of sortedActive) {
        if (state.positions.has(mint) || hasPendingOrder(state, mint) || scalePlans.has(mint)) continue;
        const tr = tracks.get(mint);
        const curve = state.curves.get(mint);
        if (!tr || !curve || curve.complete || tr.recent.length === 0) continue;

        const age = batch.slot - tr.createSlot;
        const rq = curve.real_quote_reserves;
        const maxBuy = (state.maxBuyLamports(mint) * 98n) / 100n;
        if (maxBuy < SAFE_MIN_BUY_LAMPORTS) continue;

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
            const spend = maxBuy > maxPosLamports ? maxPosLamports : maxBuy;
            if (spend >= SAFE_MIN_BUY_LAMPORTS) {
              const effTranches =
                curDrawdown >= DD_PAUSE_SCALE_THRESHOLD
                  ? 1
                  : curDrawdown >= DD_REDUCE_THRESHOLD
                    ? 2
                    : CORE_MAX_TRANCHES;
              const score = 100 + Number(rq) / 1e9 + (1 - hm.top3) * 10 + buyers3s.size;
              candidates.push({
                mint,
                tier: 'core',
                score,
                spendLamports: spend,
                maxSlippageBps: 900,
                maxTranches: effTranches,
                entryPrice: curPrice,
              });
              continue;
            }
          }
        }

        // Tier 2: Relaxed Absorption Guardrail Diversification (with late-window deterministic fallback)
        if (needGuardrail && !tr.enteredCore && !tr.enteredGuard) {
          const relaxedAbsorb =
            age >= GUARD_MIN_AGE &&
            rq >= GUARD_MIN_RQ &&
            rq <= GUARD_MAX_RQ &&
            buyers3s.size >= 2 &&
            sell3s >= GUARD_MIN_SELL_3S &&
            drop6s <= CORE_MAX_DROP_6S;
          const lateFallback =
            urgentGuardrail &&
            age >= 30 &&
            rq >= 1_500_000_000n &&
            rq <= GUARD_MAX_RQ &&
            buyers3s.size >= 1 &&
            buy3s >= 150_000_000n &&
            drop6s <= 0.08;
          if (relaxedAbsorb || lateFallback) {
            const hm = computeHolderMetrics(tr, curve.real_token_reserves);
            const maxT3 = lateFallback && !relaxedAbsorb ? 0.5 : GUARD_MAX_TOP3;
            const maxSn = lateFallback && !relaxedAbsorb ? 0.3 : GUARD_MAX_SNIPER;
            if (hm.top3 <= maxT3 && hm.sniperShare <= maxSn && hm.holders >= 12) {
              const score = (relaxedAbsorb ? 20 : 5) + (1 - hm.top3) * 5 + Number(rq) / 1e10;
              candidates.push({
                mint,
                tier: 'guard',
                score,
                spendLamports: SAFE_MIN_BUY_LAMPORTS,
                maxSlippageBps: 700,
                maxTranches: 1,
                entryPrice: curPrice,
              });
            }
          }
        }
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

      // If slots are full and a high-conviction Core candidate arrived, proactively close a Tier-2 guard position
      if (committedOpen >= maxOpen && candidates.some((c) => c.tier === 'core') && orders.length < maxOrders) {
        for (const mint of heldMints) {
          if (orders.length >= maxOrders || freeCash < txFee) break;
          const meta = openMeta.get(mint);
          const pos = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (
            meta?.tier === 'guard' &&
            pos &&
            pos.token_amount > 0n &&
            curve &&
            !curve.complete &&
            !hasPendingOrder(state, mint, 'sell') &&
            !orders.some((o) => o.side === 'sell' && o.mint === mint)
          ) {
            meta.sellAttempts++;
            orders.push({
              side: 'sell',
              mint,
              token_amount: pos.token_amount,
              max_slippage_bps: 3500,
            });
            freeCash -= txFee;
            break;
          }
        }
      }

      for (const c of candidates) {
        if (committedOpen >= maxOpen || orders.length >= maxOrders) break;
        if (c.tier === 'guard' && committedOpen >= maxOpen - 1) continue;
        if (freeCash < c.spendLamports + txFee * 2n) continue;

        const clientId = state.clientId();
        pendingBuyInfo.set(clientId, { tier: c.tier, mint: c.mint, quoteLamports: c.spendLamports });
        if (c.tier === 'core' && c.maxTranches > 1) {
          scalePlans.set(c.mint, {
            mint: c.mint,
            startSlot: batch.slot,
            maxTranches: c.maxTranches,
            sentTranches: 1,
            lastSentSlot: batch.slot,
            entryPrice: c.entryPrice,
            targetPosLamports: maxPosLamports,
            sentLamports: c.spendLamports,
          });
        }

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
