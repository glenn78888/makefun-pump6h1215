import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';

const datasetDir = path.resolve('kit/dataset');
const manifest = JSON.parse(fs.readFileSync(path.join(datasetDir, 'manifest.json'), 'utf8'));
const excluded = new Set((manifest.excluded_mints || []).map(x => typeof x === 'string' ? x : x.mint));

const events = [];
for (const f of manifest.files) {
  const buf = zlib.gunzipSync(fs.readFileSync(path.join(datasetDir, f.path)));
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    const ev = JSON.parse(line);
    if (excluded.has(ev.mint)) continue;
    events.push(ev);
  }
}

const tMin = manifest.window.first_block_time;
const dur = manifest.window.last_block_time - tMin;

const mints = new Map();
const creatorCounts = new Map();
for (const e of events) {
  if (e.event === 'CreateEvent') {
    creatorCounts.set(e.creator, (creatorCounts.get(e.creator) || 0) + 1);
    mints.set(e.mint, {
      mint: e.mint, creator: e.creator, createSlot: e.slot, createTime: e.block_time,
      initRt: Number(e.real_token_reserves), initVq: Number(e.virtual_quote_reserves), initVt: Number(e.virtual_token_reserves),
      name: e.name, symbol: e.symbol, uri: e.uri, depth: e.depth,
      isHolderReward: e.is_holder_reward,
      trades: [], completed: false, completeSlot: null,
    });
  } else if (e.event === 'TradeEvent') {
    const m = mints.get(e.mint);
    if (!m) continue;
    m.trades.push({
      slot: e.slot, isBuy: e.is_buy,
      q: Number(e.quote_amount) / 1e9,
      t: Number(e.token_amount),
      rq: Number(e.real_quote_reserves) / 1e9,
      rt: Number(e.real_token_reserves),
      vq: Number(e.virtual_quote_reserves),
      vt: Number(e.virtual_token_reserves),
      user: e.user,
      ix: e.ix_name,
    });
  } else if (e.event === 'CompleteEvent') {
    const m = mints.get(e.mint);
    if (m) { m.completed = true; m.completeSlot = e.slot; }
  }
}

// 1. Check creator serial deployers
let singleCrMints = 0, singleCrMax20 = 0, serialCrMints = 0, serialCrMax20 = 0;
for (const m of mints.values()) {
  const maxRq = m.trades.reduce((a,t) => Math.max(a, t.rq), 0);
  if (creatorCounts.get(m.creator) === 1) { singleCrMints++; if (maxRq >= 20) singleCrMax20++; }
  else { serialCrMints++; if (maxRq >= 20) serialCrMax20++; }
}
console.log(`Single-mint creators: ${singleCrMints} (>=20 SOL: ${singleCrMax20}, ${(100*singleCrMax20/singleCrMints).toFixed(1)}%)`);
console.log(`Serial creators (>=2): ${serialCrMints} (>=20 SOL: ${serialCrMax20}, ${(100*serialCrMax20/serialCrMints).toFixed(1)}%)`);

// Helper: simulate a simple entry + TP/SL/Trail/MaxHold with exact 2-slot entry AND 2-slot exit latency and 2.5% round-trip fee!
function simEventTrigger(name, findTriggerFn, exitOpts = {}) {
  const { sl = -0.10, tp = 0.40, trailArm = 0.08, trailDrop = 0.07, maxHold = 250, flowExit = false } = exitOpts;
  const pnls = [];
  const h0 = [], h1 = [];
  const slicePnls = [[], [], [], []];
  const rqs = [];

  for (const m of mints.values()) {
    const idx = findTriggerFn(m);
    if (idx === -1) continue;
    const decSlot = m.trades[idx].slot;
    const fillSlot = decSlot + 2;
    if (m.completed && m.completeSlot <= fillSlot) continue;

    let eIdx = idx;
    while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
    const entryTr = m.trades[eIdx];
    const entryP = entryTr.vq / entryTr.vt;
    const decP = m.trades[idx].vq / m.trades[idx].vt;
    // Slippage filter on buy: skip if price jumped > 6% in 2 slots
    if (entryP > decP * 1.06) continue;

    let peakP = entryP;
    let exitDecSlot = fillSlot + maxHold;
    let exitedOnComplete = false;

    for (let j = eIdx + 1; j < m.trades.length; j++) {
      const tr = m.trades[j];
      if (tr.slot > fillSlot + maxHold) break;
      const p = tr.vq / tr.vt;
      if (p > peakP) peakP = p;
      const ret = p / entryP - 1;
      const ddFromPeak = 1 - p / peakP;

      if (ret <= sl || ret >= tp || (peakP / entryP - 1 >= trailArm && ddFromPeak >= trailDrop)) {
        exitDecSlot = tr.slot;
        break;
      }
      if (flowExit && !tr.isBuy && tr.q >= 2.0 && ret < 0.05) {
        exitDecSlot = tr.slot;
        break;
      }
    }
    const exitFillSlot = exitDecSlot + 2;
    let exitP;
    if (m.completed && m.completeSlot <= exitFillSlot) {
      exitedOnComplete = true;
      const last = m.trades[m.trades.length - 1];
      exitP = last.vq / last.vt;
    } else {
      let cur = entryTr;
      for (let j = eIdx + 1; j < m.trades.length; j++) {
        if (m.trades[j].slot <= exitFillSlot) cur = m.trades[j];
        else break;
      }
      exitP = cur.vq / cur.vt;
    }
    // Net return after ~2.6% total fee + small impact
    const netRet = (exitP / entryP) * (1 - 0.026) - 1;
    // Size proportional to decision rq (1% of rq)
    const size = Math.min(1.0, 0.01 * m.trades[idx].rq);
    const pnlSol = size * netRet;
    pnls.push({ netRet, pnlSol, size, rq: m.trades[idx].rq, exitedOnComplete });
    rqs.push(m.trades[idx].rq);
    const slIdx = Math.min(3, Math.floor((m.createTime - tMin) / (dur / 4)));
    slicePnls[slIdx].push(pnlSol);
    if (slIdx < 2) h0.push(pnlSol); else h1.push(pnlSol);
  }
  const sum = a => a.reduce((x,y)=>x+y,0);
  const totalSol = sum(pnls.map(p=>p.pnlSol));
  const avgRet = pnls.length ? (100 * sum(pnls.map(p=>p.netRet)) / pnls.length).toFixed(2)+'%' : 'n/a';
  const wr = pnls.length ? (100 * pnls.filter(p=>p.pnlSol > 0).length / pnls.length).toFixed(0)+'%' : 'n/a';
  const slStr = slicePnls.map((s,i) => `S${i}(${s.length}):${sum(s).toFixed(3)}`).join(' ');
  console.log(`${name.padEnd(50)} n=${String(pnls.length).padStart(3)} | PnL=${totalSol.toFixed(4).padStart(8)} SOL | avgRet=${avgRet.padStart(7)} WR=${wr.padStart(4)} | H0=${sum(h0).toFixed(3)} H1=${sum(h1).toFixed(3)} | ${slStr}`);
}

// Helper to build per-trade causal state on a mint
function withCausal(m, fn) {
  const bal = new Map();
  const snipers = new Set();
  let peakRq = 0, peakP = 0, minRqAfterPeak = Infinity;
  let buyVol = 0, sellVol = 0;
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    const age = tr.slot - m.createSlot;
    const prev = bal.get(tr.user) || 0;
    const next = tr.isBuy ? prev + tr.t : Math.max(0, prev - tr.t);
    if (next > 1) bal.set(tr.user, next); else bal.delete(tr.user);
    if (age <= 2 && tr.isBuy) snipers.add(tr.user);
    if (tr.isBuy) buyVol += tr.q; else sellVol += tr.q;
    const p = tr.vq / tr.vt;
    if (tr.rq > peakRq) { peakRq = tr.rq; minRqAfterPeak = tr.rq; }
    else if (tr.rq < minRqAfterPeak) minRqAfterPeak = tr.rq;
    if (p > peakP) peakP = p;

    const heldTotal = Math.max(1, m.initRt - tr.rt);
    let sniperHeld = 0;
    for (const sw of snipers) sniperHeld += (bal.get(sw) || 0);
    const sniperShare = sniperHeld / heldTotal;
    const creatorShare = (bal.get(m.creator) || 0) / heldTotal;

    if (fn(tr, i, { age, bal, holders: bal.size, sniperShare, creatorShare, peakRq, peakP, minRqAfterPeak, buyVol, sellVol, heldTotal })) {
      return i;
    }
  }
  return -1;
}

function top3AndEff(bal, heldTotal) {
  let t1=0, t2=0, t3=0, sumSq=0;
  for (const v of bal.values()) {
    const sh = v / heldTotal;
    sumSq += sh * sh;
    if (sh > t1) { t3=t2; t2=t1; t1=sh; }
    else if (sh > t2) { t3=t2; t2=sh; }
    else if (sh > t3) { t3=sh; }
  }
  return { top1: t1, top3: t1+t2+t3, eff: sumSq > 0 ? 1/sumSq : 0 };
}

console.log('\n=== Strategy Archetype Sweep (2-slot entry+exit latency, 2.6% fee, 1% rq sizing) ===');

// Archetype A: Big single buy follow (copy whale buy >= 2 SOL on healthy coin)
simEventTrigger('A1: Whale buy>=2 SOL, rq>=10, sniper<0.15, age>=40', m => withCausal(m, (tr, i, st) => {
  if (!tr.isBuy || tr.q < 2.0 || tr.rq < 10 || st.age < 40 || st.sniperShare >= 0.15 || st.holders < 30) return false;
  return true;
}), { sl: -0.08, tp: 0.35, trailArm: 0.08, trailDrop: 0.06, maxHold: 150 });

simEventTrigger('A2: Whale buy>=3 SOL, rq>=15, sniper<0.15, age>=30', m => withCausal(m, (tr, i, st) => {
  if (!tr.isBuy || tr.q < 3.0 || tr.rq < 15 || st.age < 30 || st.sniperShare >= 0.15 || st.holders < 25) return false;
  return true;
}), { sl: -0.08, tp: 0.35, trailArm: 0.08, trailDrop: 0.06, maxHold: 150 });

// Archetype B: Graduation Magnet (rq >= 40..72, broad holders, sniper cleared, positive recent flow)
simEventTrigger('B1: Grad Magnet rq 40..72, holders>=50, sniper<0.15', m => withCausal(m, (tr, i, st) => {
  if (!tr.isBuy || tr.rq < 40 || tr.rq > 72 || st.age < 50 || st.sniperShare >= 0.15 || st.holders < 50) return false;
  let net = 0;
  for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 15; j--) net += m.trades[j].isBuy ? m.trades[j].q : -m.trades[j].q;
  return net >= 3.0;
}), { sl: -0.10, tp: 0.80, trailArm: 0.12, trailDrop: 0.08, maxHold: 400 });

simEventTrigger('B2: Grad Magnet rq 50..78, holders>=40, net10>=3', m => withCausal(m, (tr, i, st) => {
  if (!tr.isBuy || tr.rq < 50 || tr.rq > 78 || st.age < 30 || st.holders < 40) return false;
  let net = 0;
  for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 10; j--) net += m.trades[j].isBuy ? m.trades[j].q : -m.trades[j].q;
  return net >= 3.0;
}), { sl: -0.10, tp: 0.80, trailArm: 0.10, trailDrop: 0.07, maxHold: 400 });

// Archetype C: Clean organic momentum (effHolders>=25, sniper<0.15, net15>=3, rq>=15)
simEventTrigger('C1: Clean Mom rq>=15, eff>=25, sniper<0.15, net15>=3', m => withCausal(m, (tr, i, st) => {
  if (!tr.isBuy || tr.rq < 15 || st.age < 40 || st.sniperShare >= 0.15 || st.holders < 40) return false;
  let net = 0, bCnt = 0;
  for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 15; j--) {
    if (m.trades[j].isBuy) { net += m.trades[j].q; bCnt++; } else net -= m.trades[j].q;
  }
  if (net < 3.0 || bCnt < 4) return false;
  const { eff, top3 } = top3AndEff(st.bal, st.heldTotal);
  return eff >= 25 && top3 < 0.35;
}), { sl: -0.08, tp: 0.50, trailArm: 0.10, trailDrop: 0.07, maxHold: 250 });

// Archetype D: Dip reversion on decentralized mature coin (eff>=25, sniper<0.15, sharp short-term drop)
simEventTrigger('D1: Clean Dip rq>=12, eff>=25, sniper<0.15, 15s sell', m => withCausal(m, (tr, i, st) => {
  if (tr.rq < 12 || st.age < 80 || st.sniperShare >= 0.15 || st.holders < 45) return false;
  let net = 0, sellSol = 0;
  for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 15; j--) {
    if (m.trades[j].isBuy) net += m.trades[j].q; else { net -= m.trades[j].q; sellSol += m.trades[j].q; }
  }
  if (net > -3.0 || sellSol < 4.0) return false;
  const { eff, top3 } = top3AndEff(st.bal, st.heldTotal);
  return eff >= 25 && top3 < 0.35;
}), { sl: -0.08, tp: 0.25, trailArm: 0.07, trailDrop: 0.05, maxHold: 150 });

// Archetype D2: Dip + first buy bounce on decentralized coin
simEventTrigger('D2: Clean Dip+Bounce rq>=12, eff>=25, sniper<0.15', m => withCausal(m, (tr, i, st) => {
  if (!tr.isBuy || tr.q < 0.3 || tr.rq < 12 || st.age < 80 || st.sniperShare >= 0.15 || st.holders < 45) return false;
  let sell20 = 0, buy20 = 0;
  for (let j = i - 1; j >= 0 && tr.slot - m.trades[j].slot <= 20; j--) {
    if (m.trades[j].isBuy) buy20 += m.trades[j].q; else sell20 += m.trades[j].q;
  }
  if (sell20 - buy20 < 3.5) return false;
  const { eff, top3 } = top3AndEff(st.bal, st.heldTotal);
  return eff >= 25 && top3 < 0.35;
}), { sl: -0.08, tp: 0.25, trailArm: 0.07, trailDrop: 0.05, maxHold: 150 });

// Archetype E: Fast early-mid breakout with anti-rug filter (rq 8..35, age 15..300, sniper<0.10, creatorShare==0, strong buy surge)
simEventTrigger('E1: Anti-Rug Early Breakout rq 8..35, sniper<0.10', m => withCausal(m, (tr, i, st) => {
  if (!tr.isBuy || tr.rq < 8 || tr.rq > 35 || st.age < 15 || st.age > 300 || st.sniperShare >= 0.10 || st.creatorShare > 0.02 || st.holders < 25) return false;
  let net = 0;
  const wb = new Set();
  for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 10; j--) {
    if (m.trades[j].isBuy) { net += m.trades[j].q; wb.add(m.trades[j].user); } else net -= m.trades[j].q;
  }
  if (net < 2.5 || wb.size < 4) return false;
  const { top3 } = top3AndEff(st.bal, st.heldTotal);
  return top3 < 0.35;
}), { sl: -0.08, tp: 0.45, trailArm: 0.09, trailDrop: 0.06, maxHold: 200 });

// Archetype F: Post-whale-exit recovery (a whale just sold >= 2 SOL AND now has 0 tokens left, coin still has rq >= 10, holders >= 35)
simEventTrigger('F1: Whale Full-Exit Reversion rq>=10, holders>=35', m => withCausal(m, (tr, i, st) => {
  if (tr.isBuy || tr.q < 2.0 || tr.rq < 10 || st.age < 30 || st.holders < 35 || st.sniperShare >= 0.15) return false;
  if ((st.bal.get(tr.user) || 0) > 10) return false; // whale fully exited!
  return true;
}), { sl: -0.08, tp: 0.30, trailArm: 0.07, trailDrop: 0.05, maxHold: 150 });

// Archetype G: High-velocity acceleration (turnover / active trade rate jump on clean coin)
simEventTrigger('G1: Activity Surge rq>=15, sniper<0.15, u15>=10, net>2', m => withCausal(m, (tr, i, st) => {
  if (!tr.isBuy || tr.rq < 15 || st.age < 40 || st.sniperShare >= 0.15 || st.holders < 35) return false;
  let net = 0;
  const u = new Set();
  for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 15; j--) {
    u.add(m.trades[j].user);
    net += m.trades[j].isBuy ? m.trades[j].q : -m.trades[j].q;
  }
  return u.size >= 10 && net >= 2.0;
}), { sl: -0.08, tp: 0.50, trailArm: 0.09, trailDrop: 0.06, maxHold: 250 });
