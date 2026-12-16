import fs from 'node:fs';
import path from 'node:path';
import { loadDevDataset, sliceEventsByTime, makeHello, runBotReplay } from './offline_sim.mjs';

const { manifest, events } = loadDevDataset();
const totalMints = new Set(events.filter(e => e.event === 'CreateEvent').map(e => e.mint)).size;
const tMin = manifest.window.first_block_time;
const dur = manifest.window.last_block_time - tMin;
const slices = [0, 1, 2, 3].map(i => {
  const lo = tMin + Math.floor(i * dur / 4);
  const hi = i === 3 ? manifest.window.last_block_time + 1 : tMin + Math.floor((i + 1) * dur / 4);
  return sliceEventsByTime(events, lo, hi);
});

function bootStats(perTokenPnl, nCopies = 200) {
  const arr = perTokenPnl.map(x => Number(x.pnl) / 1e9);
  while (arr.length < totalMints) arr.push(0);
  const n = arr.length;
  let s = 123456789n;
  const nextInt = (mod) => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return Number((s >> 16n) % BigInt(mod));
  };
  const sums = [];
  for (let c = 0; c < nCopies; c++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += arr[nextInt(n)];
    sums.push(sum);
  }
  sums.sort((a, b) => a - b);
  return { p10: sums[Math.floor(nCopies * 0.1)], med: sums[Math.floor(nCopies * 0.5)], losing: sums.filter(x => x <= 0).length };
}

function genBotSource(cfg) {
  return `
import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput, type Pubkey } from '../vendor/makefun-bot.ts';

const CFG = ${JSON.stringify(cfg)};
const MIN_QUAL = 10_000_000n;
const SAFE_MIN = 11_500_000n;

interface RecentTrade { slot: number; isBuy: boolean; q: bigint; user: Pubkey; price: number; }
interface MintTrack {
  mint: Pubkey; creator: Pubkey; createSlot: number; initRt: bigint;
  bal: Map<Pubkey, bigint>; snipers: Set<Pubkey>; recent: RecentTrade[];
  enteredCore: boolean; enteredGuard: boolean; lastExitSlot: number;
}
interface OpenMeta {
  tier: 'core' | 'guard'; openedSlot: number; targetExitSlot: number; bought: bigint;
  tranchesDone: number; maxTranches: number; lastTrancheSlot: number; entryPrice: number;
  sellAttempts: number; extended: boolean;
}

function priceOf(vq: bigint, vt: bigint): number { return vt <= 0n ? 0 : Number(vq) / Number(vt); }

function makeBot() {
  const tracks = new Map<Pubkey, MintTrack>();
  const openMeta = new Map<Pubkey, OpenMeta>();
  const pendingBuy = new Map<string, { tier: 'core' | 'guard'; mint: Pubkey; maxTranches: number; entryPrice: number }>();
  const qualMints = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 0n;

  function hmOf(tr: MintTrack, curRt: bigint) {
    const held = tr.initRt > curRt ? Number(tr.initRt - curRt) : 1;
    let t1 = 0, t2 = 0, t3 = 0, sn = 0;
    for (const [w, b] of tr.bal) {
      const a = Number(b); if (a <= 0) continue;
      const sh = a / held;
      if (sh > t1) { t3 = t2; t2 = t1; t1 = sh; } else if (sh > t2) { t3 = t2; t2 = sh; } else if (sh > t3) { t3 = sh; }
      if (tr.snipers.has(w)) sn += a;
    }
    return { top3: t1 + t2 + t3, sn: sn / held, holders: tr.bal.size };
  }

  function hasPending(state: BotState, mint: Pubkey, side?: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && (!side || p.order.side === side)) return true;
    return false;
  }

  function estEquity(state: BotState): bigint {
    let eq = state.cash;
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (!c || c.virtual_token_reserves <= 0n) continue;
      const q = (pos.token_amount * c.virtual_quote_reserves) / (c.virtual_token_reserves + pos.token_amount);
      eq += (q * 987n) / 1000n;
    }
    return eq;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // Process fills
      for (const f of batch.fills) {
        const pb = pendingBuy.get(f.client_id);
        if (pb) pendingBuy.delete(f.client_id);
        if (f.side === 'buy') {
          if (f.status === 'filled') {
            const paid = BigInt(f.quote_lamports);
            const ex = openMeta.get(f.mint);
            if (ex) {
              ex.bought += paid;
              ex.tranchesDone++;
            } else {
              const tier = pb?.tier ?? 'guard';
              const hold = tier === 'core' ? CFG.coreHold : CFG.guardHold;
              openMeta.set(f.mint, {
                tier, openedSlot: f.slot, targetExitSlot: f.slot + hold, bought: paid,
                tranchesDone: 1, maxTranches: pb?.maxTranches ?? 1, lastTrancheSlot: f.decided_slot,
                entryPrice: pb?.entryPrice ?? 0, sellAttempts: 0, extended: false,
              });
              const tr = tracks.get(f.mint);
              if (tr) { if (tier === 'core') tr.enteredCore = true; else tr.enteredGuard = true; }
            }
          }
        } else if (f.side === 'sell' && f.status === 'filled') {
          const pos = state.positions.get(f.mint);
          if (!pos || pos.token_amount === 0n) {
            const meta = openMeta.get(f.mint);
            if (meta && meta.bought >= MIN_QUAL) qualMints.add(f.mint);
            openMeta.delete(f.mint);
            const tr = tracks.get(f.mint);
            if (tr) tr.lastExitSlot = f.slot;
          }
        }
      }

      // Ingest events
      const active = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tracks.set(e.mint, {
            mint: e.mint, creator: e.creator, createSlot: e.slot, initRt: BigInt(e.real_token_reserves),
            bal: new Map(), snipers: new Set(), recent: [], enteredCore: false, enteredGuard: false, lastExitSlot: -1,
          });
        } else if (e.event === 'TradeEvent') {
          const tr = tracks.get(e.mint); if (!tr) continue;
          active.add(e.mint);
          const tok = BigInt(e.token_amount);
          const prev = tr.bal.get(e.user) ?? 0n;
          const next = e.is_buy ? prev + tok : (prev > tok ? prev - tok : 0n);
          if (next > 0n) tr.bal.set(e.user, next); else tr.bal.delete(e.user);
          if (e.is_buy && e.slot - tr.createSlot <= 2) tr.snipers.add(e.user);
          tr.recent.push({ slot: e.slot, isBuy: e.is_buy, q: BigInt(e.quote_amount), user: e.user, price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)) });
        }
      }
      const cut = batch.slot - 12;
      for (const mint of active) {
        const tr = tracks.get(mint)!;
        let k = 0; while (k < tr.recent.length && tr.recent[k]!.slot < cut) k++;
        if (k > 0) tr.recent.splice(0, k);
      }

      const eq = estEquity(state);
      if (eq > peakEquity) peakEquity = eq;
      const curDd = peakEquity > 0n ? Number(peakEquity - eq) / Number(peakEquity) : 0;

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();

      // 1. Exits
      const held = [...state.positions.keys()].sort();
      for (const mint of held) {
        if (orders.length >= maxOrders) break;
        const pos = state.positions.get(mint)!;
        const c = state.curves.get(mint);
        if (pos.token_amount <= 0n || !c || c.complete || hasPending(state, mint, 'sell')) continue;
        const meta = openMeta.get(mint);
        let shouldExit = !meta || batch.slot >= meta.targetExitSlot;
        // Optional graduation extension
        if (shouldExit && meta && meta.tier === 'core' && CFG.gradExtend > 0 && !meta.extended && c.real_quote_reserves >= 68n * LAMPORTS_PER_SOL) {
          meta.targetExitSlot = batch.slot + CFG.gradExtend;
          meta.extended = true;
          shouldExit = false;
        }
        if (shouldExit && freeCash >= txFee) {
          const slip = (meta?.sellAttempts ?? 0) === 0 ? 3500 : 6000;
          if (meta) meta.sellAttempts++;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: slip });
          freeCash -= txFee;
        }
      }

      // 2. Scale-in tranches on existing Core positions!
      const maxPosLamports = (eq * BigInt(Math.round(CFG.maxPosFrac * 1000))) / 1000n;
      for (const mint of held) {
        if (orders.length >= maxOrders) break;
        const meta = openMeta.get(mint);
        if (!meta || meta.tier !== 'core') continue;
        if (meta.tranchesDone >= meta.maxTranches) continue;
        if (curDd >= 0.20) continue;
        if (batch.slot - meta.openedSlot > CFG.scaleWindow) continue;
        if (batch.slot <= meta.lastTrancheSlot) continue;
        if (hasPending(state, mint)) continue;
        const c = state.curves.get(mint);
        if (!c || c.complete || c.real_quote_reserves > 78n * LAMPORTS_PER_SOL) continue;
        const curP = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
        if (meta.entryPrice > 0 && curP > meta.entryPrice * 1.12) continue;
        const maxBuy = (state.maxBuyLamports(mint) * 97n) / 100n;
        const room = maxPosLamports > meta.bought ? maxPosLamports - meta.bought : 0n;
        const spend = maxBuy < room ? maxBuy : room;
        if (spend < SAFE_MIN || freeCash < spend + txFee * 2n) continue;
        const cid = state.clientId();
        pendingBuy.set(cid, { tier: 'core', mint, maxTranches: meta.maxTranches, entryPrice: meta.entryPrice });
        meta.lastTrancheSlot = batch.slot;
        orders.push({ side: 'buy', client_id: cid, mint, quote_lamports: spend, max_slippage_bps: 900 });
        freeCash -= spend + txFee;
      }

      // 3. New entries
      const maxOpen = state.hello.caps.max_open_positions;
      let committed = state.committedPositionCount();
      if (committed >= maxOpen || orders.length >= maxOrders) return orders;

      const elapsedSec = firstTime !== null && lastTime !== null ? lastTime - firstTime : 0;
      const needGuard = qualMints.size + openMeta.size < CFG.targetQual;
      const urgentGuard = needGuard && elapsedSec >= 13500;

      const cands: { mint: Pubkey; tier: 'core' | 'guard'; score: number; spend: bigint; slip: number; maxTranches: number; entryPrice: number }[] = [];
      for (const mint of [...active].sort()) {
        if (state.positions.has(mint) || hasPending(state, mint)) continue;
        const tr = tracks.get(mint);
        const c = state.curves.get(mint);
        if (!tr || !c || c.complete || tr.recent.length === 0) continue;
        const age = batch.slot - tr.createSlot;
        const rq = c.real_quote_reserves;
        const maxBuy = (state.maxBuyLamports(mint) * 98n) / 100n;
        if (maxBuy < SAFE_MIN) continue;

        let sell3 = 0n, buy3 = 0n, maxP6 = 0, curP = 0;
        const bu3 = new Set<Pubkey>();
        for (let i = tr.recent.length - 1; i >= 0; i--) {
          const r = tr.recent[i]!;
          const dt = batch.slot - r.slot;
          if (i === tr.recent.length - 1) curP = r.price;
          if (dt <= 6 && r.price > maxP6) maxP6 = r.price;
          if (dt <= 3) {
            if (r.isBuy) { buy3 += r.q; bu3.add(r.user); } else sell3 += r.q;
          }
          if (dt > 6) break;
        }
        const drop6 = maxP6 > 0 ? 1 - curP / maxP6 : 1;

        const canReenter = CFG.reenterCooldown > 0 && tr.lastExitSlot > 0 && (batch.slot - tr.lastExitSlot >= CFG.reenterCooldown);
        if (
          (!tr.enteredCore || canReenter) &&
          age >= 150 &&
          rq >= 8n * LAMPORTS_PER_SOL &&
          rq <= 80n * LAMPORTS_PER_SOL &&
          bu3.size >= 3 &&
          sell3 >= 1_500_000_000n &&
          drop6 <= 0.14
        ) {
          const hm = hmOf(tr, c.real_token_reserves);
          if (hm.top3 <= 0.32 && hm.sn <= 0.15) {
            const spend = maxBuy > maxPosLamports ? maxPosLamports : maxBuy;
            if (spend >= SAFE_MIN) {
              const effTranches = curDd >= 0.20 ? 1 : (curDd >= 0.12 ? Math.min(2, CFG.tranches) : CFG.tranches);
              cands.push({
                mint, tier: 'core', score: 100 + Number(rq) / 1e9 + (1 - hm.top3) * 10 + bu3.size,
                spend, slip: 900, maxTranches: effTranches, entryPrice: curP,
              });
              continue;
            }
          }
        }

        // Tier 2: Relaxed absorption (or urgent fallback late in window)
        if (needGuard && !tr.enteredCore && !tr.enteredGuard) {
          const relaxedAbsorb =
            age >= 60 && rq >= 2n * LAMPORTS_PER_SOL && rq <= 75n * LAMPORTS_PER_SOL &&
            bu3.size >= 2 && sell3 >= 400_000_000n && drop6 <= 0.14;
          const fallback =
            urgentGuard && age >= 30 && rq >= 1_500_000_000n && rq <= 75n * LAMPORTS_PER_SOL &&
            bu3.size >= 1 && buy3 >= 150_000_000n && drop6 <= 0.08;
          if (relaxedAbsorb || fallback) {
            const hm = hmOf(tr, c.real_token_reserves);
            if (hm.top3 <= (fallback ? 0.50 : 0.42) && hm.sn <= (fallback ? 0.30 : 0.25) && hm.holders >= 12) {
              cands.push({
                mint, tier: 'guard', score: (relaxedAbsorb ? 20 : 5) + (1 - hm.top3) * 5,
                spend: SAFE_MIN, slip: 700, maxTranches: 1, entryPrice: curP,
              });
            }
          }
        }
      }

      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      for (const c of cands) {
        if (committed >= maxOpen || orders.length >= maxOrders) break;
        if (c.tier === 'guard' && committed >= maxOpen - 1) continue;
        if (freeCash < c.spend + txFee * 2n) continue;
        const cid = state.clientId();
        pendingBuy.set(cid, { tier: c.tier, mint: c.mint, maxTranches: c.maxTranches, entryPrice: c.entryPrice });
        orders.push({ side: 'buy', client_id: cid, mint: c.mint, quote_lamports: c.spend, max_slippage_bps: c.slip });
        freeCash -= c.spend + txFee;
        committed++;
      }
      return orders;
    },
  };
}
await runBot(makeBot());
`;
}

const configs = [
  { name: 'tranches=1 (clean v1+)', tranches: 1, maxPosFrac: 0.25, scaleWindow: 15, coreHold: 200, guardHold: 80, targetQual: 23, reenterCooldown: 0, gradExtend: 0 },
  { name: 'tranches=2', tranches: 2, maxPosFrac: 0.25, scaleWindow: 15, coreHold: 200, guardHold: 80, targetQual: 23, reenterCooldown: 0, gradExtend: 0 },
  { name: 'tranches=3', tranches: 3, maxPosFrac: 0.25, scaleWindow: 20, coreHold: 200, guardHold: 80, targetQual: 23, reenterCooldown: 0, gradExtend: 0 },
  { name: 'tranches=4', tranches: 4, maxPosFrac: 0.28, scaleWindow: 25, coreHold: 200, guardHold: 80, targetQual: 23, reenterCooldown: 0, gradExtend: 0 },
  { name: 'tranches=5', tranches: 5, maxPosFrac: 0.30, scaleWindow: 30, coreHold: 200, guardHold: 80, targetQual: 23, reenterCooldown: 0, gradExtend: 0 },
  { name: 'tranches=6', tranches: 6, maxPosFrac: 0.32, scaleWindow: 35, coreHold: 200, guardHold: 80, targetQual: 23, reenterCooldown: 0, gradExtend: 0 },
  { name: 'tranches=4 + gradExtend=60', tranches: 4, maxPosFrac: 0.28, scaleWindow: 25, coreHold: 200, guardHold: 80, targetQual: 23, reenterCooldown: 0, gradExtend: 60 },
  { name: 'tranches=4 + reenter=300', tranches: 4, maxPosFrac: 0.28, scaleWindow: 25, coreHold: 200, guardHold: 80, targetQual: 23, reenterCooldown: 300, gradExtend: 0 },
];

for (const cfg of configs) {
  const tmpPath = path.resolve('scratch/tmp_bot.ts');
  fs.writeFileSync(tmpPath, genBotSource(cfg));
  const r = await runBotReplay(tmpPath, events, makeHello(manifest));
  const r2x = await runBotReplay(tmpPath, events, makeHello(manifest), { feeMultiplier: 2 });
  const bs = bootStats(r.perTokenPnl, 200);
  const sRes = [];
  for (let i = 0; i < 4; i++) {
    const rs = await runBotReplay(tmpPath, slices[i], makeHello(manifest, String(1000 + i)));
    sRes.push(rs);
  }
  const passAll = sRes.filter(x => x.qualMints >= 20 && x.maxDrawdown <= 0.5 && x.netPnlSol > 0).length;
  const sStr = sRes.map((x, i) => `S${i}:${x.netPnlSol >= 0 ? '+' : ''}${x.netPnlSol.toFixed(2)}(m=${x.qualMints},dd=${(100*x.maxDrawdown).toFixed(0)}%)`).join(' ');
  console.log(`${cfg.name.padEnd(28)} | 24h=${r.netPnlSol >= 0 ? '+' : ''}${r.netPnlSol.toFixed(3).padStart(6)} 2x=${r2x.netPnlSol.toFixed(2).padStart(6)} exT3=${r.exTop3PnlSol.toFixed(2).padStart(5)} DD=${(100*r.maxDrawdown).toFixed(1).padStart(4)}% | p10=${bs.p10.toFixed(2)} lose=${bs.losing}/200 | ${sStr} (${passAll}/4)`);
}
