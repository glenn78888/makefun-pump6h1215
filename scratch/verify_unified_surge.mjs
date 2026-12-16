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
for (const e of events) {
  if (e.event === 'CreateEvent') {
    mints.set(e.mint, {
      mint: e.mint, creator: e.creator, createSlot: e.slot, createTime: e.block_time,
      initRt: Number(e.real_token_reserves), isHR: e.is_holder_reward,
      trades: [], completed: false, completeSlot: null,
      slice: Math.min(3, Math.floor((e.block_time - tMin) / (dur / 4))),
    });
  } else if (e.event === 'TradeEvent') {
    const m = mints.get(e.mint);
    if (!m) continue;
    m.trades.push({
      slot: e.slot, isBuy: e.is_buy,
      q: Number(e.quote_amount) / 1e9, t: Number(e.token_amount),
      rq: Number(e.real_quote_reserves) / 1e9, rt: Number(e.real_token_reserves),
      vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves),
      user: e.user, ix: e.ix_name,
    });
  } else if (e.event === 'CompleteEvent') {
    const m = mints.get(e.mint);
    if (m) { m.completed = true; m.completeSlot = e.slot; }
  }
}

function evalStrat(label, findFn, exitCfg) {
  const { sl = -0.99, tp = 0.60, trailArm = 0.14, trailDrop = 0.06, maxHold = 15, maxSlip = 0.15, sizeMult = 1.0 } = exitCfg;
  const slPnl = [0, 0, 0, 0], slCnt = [0, 0, 0, 0], rows = [];
  for (const m of mints.values()) {
    const idx = findFn(m);
    if (idx === -1) continue;
    const decTr = m.trades[idx];
    const fillSlot = decTr.slot + 2;
    if (m.completed && m.completeSlot <= fillSlot) continue;
    let eIdx = idx;
    while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
    const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
    const dp = decTr.vq / decTr.vt;
    if (ep > dp * (1 + maxSlip)) continue;

    let peakP = ep, exitDec = fillSlot + maxHold;
    for (let j = eIdx + 1; j < m.trades.length; j++) {
      const tr = m.trades[j];
      if (tr.slot > fillSlot + maxHold) break;
      const pj = tr.vq / tr.vt;
      if (pj > peakP) peakP = pj;
      const r = pj / ep - 1;
      if (r <= sl || r >= tp || (peakP/ep - 1 >= trailArm && 1 - pj/peakP >= trailDrop)) { exitDec = tr.slot; break; }
    }
    const ef = exitDec + 2;
    let exitP;
    if (m.completed && m.completeSlot <= ef) {
      const last = m.trades[m.trades.length - 1]; exitP = last.vq / last.vt;
    } else {
      let cur = m.trades[eIdx];
      for (let j = eIdx + 1; j < m.trades.length; j++) {
        if (m.trades[j].slot <= ef) cur = m.trades[j]; else break;
      }
      exitP = cur.vq / cur.vt;
    }
    const netRet = (exitP / ep) * (1 - 0.0255) - 1;
    const size = Math.min(1.0, 0.01 * decTr.rq * sizeMult);
    const pnl = size * netRet - 0.00021;
    slPnl[m.slice] += pnl; slCnt[m.slice]++;
    rows.push({ mint: m.mint, slice: m.slice, netRet, pnl, rq: decTr.rq, age: decTr.slot - m.createSlot });
  }
  const tot = rows.reduce((a,x)=>a+x.pnl,0);
  const sorted = [...rows].sort((a,b)=>b.pnl-a.pnl);
  const top3 = sorted.slice(0,3).reduce((a,x)=>a+x.pnl,0);
  const exTop3 = tot - top3;
  const avgR = rows.length ? (100*rows.reduce((a,x)=>a+x.netRet,0)/rows.length).toFixed(2)+'%' : 'n/a';
  const wr = rows.length ? (100*rows.filter(x=>x.pnl>0).length/rows.length).toFixed(0)+'%' : 'n/a';
  const pos = slPnl.filter(x=>x>0).length;
  console.log(`${label.padEnd(50)} n=${String(rows.length).padStart(3)} | PnL=${(tot>=0?'+':'')+tot.toFixed(4).padStart(7)} exT3=${(exTop3>=0?'+':'')+exTop3.toFixed(3).padStart(7)} avgR=${avgR.padStart(7)} WR=${wr.padStart(4)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(3)}`).join(' ')} (${pos}/4)`);
  return rows;
}

// Unified Violent Inflow Shock: within a window of W slots, net inflow >= minNet, low creator share, >= minBuyers, rq in [minRq, 76], at end of slot
function unifiedInflow(W, minNet, minRq, maxCrSh, minBuyers, maxSellRatio = 0.25) {
  return (m) => {
    const bal = new Map();
    for (let i = 0; i < m.trades.length; i++) {
      const tr = m.trades[i];
      const prev = bal.get(tr.user) || 0;
      const next = tr.isBuy ? prev + tr.t : Math.max(0, prev - tr.t);
      if (next > 1) bal.set(tr.user, next); else bal.delete(tr.user);
      const endOfSlot = (i + 1 === m.trades.length || m.trades[i + 1].slot !== tr.slot);
      if (!endOfSlot || tr.rq < minRq || tr.rq > 76) continue;
      let bSol = 0, sSol = 0, crBuy = 0;
      const bu = new Set();
      for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= W; j--) {
        const tj = m.trades[j];
        if (tj.isBuy) { bSol += tj.q; bu.add(tj.user); if (tj.user === m.creator) crBuy += tj.q; }
        else sSol += tj.q;
      }
      const net = bSol - sSol;
      const heldTotal = Math.max(1, m.initRt - tr.rt);
      const crHoldSh = (bal.get(m.creator) || 0) / heldTotal;
      if (net >= minNet && bu.size >= minBuyers && sSol <= bSol * maxSellRatio && (crBuy / Math.max(0.01, bSol)) <= maxCrSh && crHoldSh <= maxCrSh) {
        return i;
      }
    }
    return -1;
  };
}

console.log('=== Unified Violent Inflow Shock (ANY age, including slot 0!) ===');
for (const W of [0, 1, 2, 3, 5]) {
  for (const minNet of [12, 14, 16, 18]) {
    evalStrat(`Inflow W=${W} net>=${minNet} cr<=0.5 b>=3 hold=14`, unifiedInflow(W, minNet, 14, 0.5, 3, 0.25), { maxHold: 14, tp: 0.60, trailArm: 0.14, trailDrop: 0.06 });
  }
}

console.log('\n=== Sensitivity to Hold Time & Exit on Unified W=3 net>=14 ===');
for (const [lbl, cfg] of [
  ['W=3 net>=14 hold=8  noTrail', { maxHold: 8, tp: 0.80, trailArm: 0.99, trailDrop: 0.10 }],
  ['W=3 net>=14 hold=10 noTrail', { maxHold: 10, tp: 0.80, trailArm: 0.99, trailDrop: 0.10 }],
  ['W=3 net>=14 hold=12 noTrail', { maxHold: 12, tp: 0.80, trailArm: 0.99, trailDrop: 0.10 }],
  ['W=3 net>=14 hold=15 noTrail', { maxHold: 15, tp: 0.80, trailArm: 0.99, trailDrop: 0.10 }],
  ['W=3 net>=14 hold=18 noTrail', { maxHold: 18, tp: 0.80, trailArm: 0.99, trailDrop: 0.10 }],
  ['W=3 net>=14 hold=12 trail 10/5', { maxHold: 12, tp: 0.60, trailArm: 0.10, trailDrop: 0.05 }],
  ['W=3 net>=14 hold=15 trail 12/5', { maxHold: 15, tp: 0.60, trailArm: 0.12, trailDrop: 0.05 }],
  ['W=3 net>=14 hold=18 trail 12/5', { maxHold: 18, tp: 0.60, trailArm: 0.12, trailDrop: 0.05 }],
  ['W=3 net>=14 hold=18 trail 15/6', { maxHold: 18, tp: 0.60, trailArm: 0.15, trailDrop: 0.06 }],
  ['W=3 net>=14 hold=18 trail 15/6 sl=-15', { maxHold: 18, tp: 0.60, trailArm: 0.15, trailDrop: 0.06, sl: -0.15 }],
  ['W=3 net>=14 hold=18 trail 15/6 sl=-25', { maxHold: 18, tp: 0.60, trailArm: 0.15, trailDrop: 0.06, sl: -0.25 }],
]) {
  evalStrat(lbl, unifiedInflow(3, 14, 14, 0.5, 3, 0.25), cfg);
}

console.log('\n=== Check Minimum-Drag Tier-2 Guardrail Signals (at 0.011 SOL fixed size) ===');
// What is the lowest-loss (or positive!) way to get >= 25 distinct coins per 6h slice at 0.011 SOL?
for (const [lbl, findFn, hold] of [
  ['T2: Any rq>=2, immediate 2-slot flip (hold=0)', m => m.trades.findIndex(t => t.isBuy && t.rq >= 2), 0],
  ['T2: Any rq>=5, immediate 2-slot flip (hold=0)', m => m.trades.findIndex(t => t.isBuy && t.rq >= 5), 0],
  ['T2: rq>=8, age>=10, immediate flip (hold=0)', m => m.trades.findIndex(t => t.isBuy && t.rq >= 8 && t.slot - m.createSlot >= 10), 0],
  ['T2: rq>=8, age>=10, hold=4', m => m.trades.findIndex(t => t.isBuy && t.rq >= 8 && t.slot - m.createSlot >= 10), 4],
  ['T2: rq>=8, age>=20, sniper<0.25, hold=0', m => {
    const bal = new Map(), sn = new Set();
    for (let i = 0; i < m.trades.length; i++) {
      const tr = m.trades[i]; const age = tr.slot - m.createSlot;
      const p = bal.get(tr.user) || 0; const nx = tr.isBuy ? p + tr.t : Math.max(0, p - tr.t);
      if (nx > 1) bal.set(tr.user, nx); else bal.delete(tr.user);
      if (age <= 2 && tr.isBuy) sn.add(tr.user);
      let sh = 0; for (const u of sn) sh += bal.get(u) || 0;
      if (tr.isBuy && tr.rq >= 8 && age >= 20 && sh / Math.max(1, m.initRt - tr.rt) < 0.25) return i;
    }
    return -1;
  }, 0],
  ['T2: rq>=5, buy_exact_quote_in, hold=3', m => m.trades.findIndex(t => t.isBuy && t.ix === 'buy_exact_quote_in' && t.rq >= 5 && t.slot - m.createSlot >= 5), 3],
  ['T2: rq>=10, net3s>=5, hold=6', unifiedInflow(3, 5, 10, 0.5, 3, 0.25), 6],
  ['T2: rq>=8, net3s>=4, hold=5', unifiedInflow(3, 4, 8, 0.5, 3, 0.25), 5],
]) {
  // Eval at fixed 0.011 SOL size
  const slPnl = [0, 0, 0, 0], slCnt = [0, 0, 0, 0], rets = [];
  for (const m of mints.values()) {
    const idx = findFn(m);
    if (idx === -1) continue;
    const decTr = m.trades[idx];
    const fillSlot = decTr.slot + 2;
    if (m.completed && m.completeSlot <= fillSlot) continue;
    let eIdx = idx;
    while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
    const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
    const ef = fillSlot + hold + 2;
    let cur = m.trades[eIdx];
    for (let j = eIdx + 1; j < m.trades.length; j++) {
      if (m.trades[j].slot <= ef) cur = m.trades[j]; else break;
    }
    const netRet = ((cur.vq / cur.vt) / ep) * (1 - 0.0255) - 1;
    const pnl = 0.011 * netRet - 0.00021;
    slPnl[m.slice] += pnl; slCnt[m.slice]++; rets.push(netRet);
  }
  const tot = slPnl.reduce((a,b)=>a+b,0);
  const avgR = rets.length ? (100*rets.reduce((a,b)=>a+b,0)/rets.length).toFixed(2)+'%' : 'n/a';
  console.log(`${lbl.padEnd(46)} n=${String(rets.length).padStart(3)} | 24hPnL=${tot.toFixed(4).padStart(8)} avgR=${avgR.padStart(7)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(4)}`).join(' ')}`);
}
