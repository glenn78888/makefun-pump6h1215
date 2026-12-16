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
      initRt: Number(e.real_token_reserves),
      trades: [], completed: false, completeSlot: null,
    });
  } else if (e.event === 'TradeEvent') {
    const m = mints.get(e.mint);
    if (!m) continue;
    m.trades.push({
      slot: e.slot, isBuy: e.is_buy,
      q: Number(e.quote_amount) / 1e9, t: Number(e.token_amount),
      rq: Number(e.real_quote_reserves) / 1e9, rt: Number(e.real_token_reserves),
      vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves),
      user: e.user,
    });
  } else if (e.event === 'CompleteEvent') {
    const m = mints.get(e.mint);
    if (m) { m.completed = true; m.completeSlot = e.slot; }
  }
}

function testRule(name, triggerFn, exitCfg) {
  const { sl = -0.25, tp = 0.15, trailArm = 0.08, trailDrop = 0.04, maxHold = 40, maxSlipBuy = 0.08 } = exitCfg;
  const trades = [];
  const slPnl = [0, 0, 0, 0];
  const slCnt = [0, 0, 0, 0];

  for (const m of mints.values()) {
    const idxs = triggerFn(m); // allow 1 or multiple triggers (array)
    const list = Array.isArray(idxs) ? idxs : (idxs === -1 ? [] : [idxs]);
    let nextAllowedSlot = -1;
    for (const idx of list) {
      const decTr = m.trades[idx];
      if (decTr.slot < nextAllowedSlot) continue;
      const fillSlot = decTr.slot + 2;
      if (m.completed && m.completeSlot <= fillSlot) continue;

      let eIdx = idx;
      while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
      const entryTr = m.trades[eIdx];
      const entryP = entryTr.vq / entryTr.vt;
      const decP = decTr.vq / decTr.vt;
      if (entryP > decP * (1 + maxSlipBuy)) continue;

      let peakP = entryP;
      let exitDecSlot = fillSlot + maxHold;
      for (let j = eIdx + 1; j < m.trades.length; j++) {
        const tr = m.trades[j];
        if (tr.slot > fillSlot + maxHold) break;
        const p = tr.vq / tr.vt;
        if (p > peakP) peakP = p;
        const ret = p / entryP - 1;
        const dd = 1 - p / peakP;
        if (ret <= sl || ret >= tp || (peakP / entryP - 1 >= trailArm && dd >= trailDrop)) {
          exitDecSlot = tr.slot; break;
        }
      }
      const exitFillSlot = exitDecSlot + 2;
      nextAllowedSlot = exitFillSlot + 20;
      let exitP;
      if (m.completed && m.completeSlot <= exitFillSlot) {
        const last = m.trades[m.trades.length - 1];
        exitP = last.vq / last.vt;
      } else {
        let cur = entryTr;
        for (let j = eIdx + 1; j < m.trades.length; j++) {
          if (m.trades[j].slot <= exitFillSlot) cur = m.trades[j]; else break;
        }
        exitP = cur.vq / cur.vt;
      }
      const netRet = (exitP / entryP) * (1 - 0.0255) - 1;
      const size = Math.min(1.0, 0.01 * decTr.rq);
      const pnl = size * netRet - 0.00021;
      const slIdx = Math.min(3, Math.floor((m.createTime - tMin) / (dur / 4)));
      slPnl[slIdx] += pnl; slCnt[slIdx]++;
      trades.push({ mint: m.mint, netRet, pnl, size, slIdx });
    }
  }
  const uniqM = new Set(trades.map(t => t.mint)).size;
  const tot = trades.reduce((a,x) => a + x.pnl, 0);
  const avgR = trades.length ? (100 * trades.reduce((a,x) => a + x.netRet, 0) / trades.length).toFixed(2)+'%' : 'n/a';
  const wr = trades.length ? (100 * trades.filter(x => x.pnl > 0).length / trades.length).toFixed(0)+'%' : 'n/a';
  const posS = slPnl.filter(x => x > 0).length;
  console.log(`${name.padEnd(48)} n=${String(trades.length).padStart(3)}(m=${String(uniqM).padStart(3)}) | PnL=${(tot>=0?'+':'')+tot.toFixed(4).padStart(7)} | avgR=${avgR.padStart(7)} WR=${wr.padStart(4)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(3)}`).join(' ')} (${posS}/4)`);
}

function causalScanAll(m, pred) {
  const bal = new Map();
  const snipers = new Set();
  const res = [];
  let peakP = 0, peakRq = 0;
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    const age = tr.slot - m.createSlot;
    const prev = bal.get(tr.user) || 0;
    const next = tr.isBuy ? prev + tr.t : Math.max(0, prev - tr.t);
    if (next > 1) bal.set(tr.user, next); else bal.delete(tr.user);
    if (age <= 2 && tr.isBuy) snipers.add(tr.user);
    const p = tr.vq / tr.vt;
    if (p > peakP) peakP = p;
    if (tr.rq > peakRq) peakRq = tr.rq;
    const heldTotal = Math.max(1, m.initRt - tr.rt);
    let sniperHeld = 0;
    for (const sw of snipers) sniperHeld += (bal.get(sw) || 0);
    if (pred(tr, i, { age, bal, holders: bal.size, sniperSh: sniperHeld / heldTotal, creatorSh: (bal.get(m.creator)||0)/heldTotal, peakP, peakRq, p, heldTotal, sellerLeft: next })) {
      res.push(i);
    }
  }
  return res;
}

console.log('=== 1. Panic Flush Refinement (multiple trades allowed per mint, cooldown 20s) ===');
for (const win of [3, 6, 10, 15]) {
  for (const drop of [0.15, 0.18, 0.20, 0.22]) {
    testRule(`Flush win=${win}s drop>=${(drop*100)|0}% rq>=10 h>=30`, m => causalScanAll(m, (tr, i, st) => {
      if (tr.isBuy || tr.rq < 10 || st.age < 30 || st.holders < 30 || st.sniperSh > 0.25) return false;
      let maxP = st.p;
      for (let j = i - 1; j >= 0 && tr.slot - m.trades[j].slot <= win; j--) {
        const pj = m.trades[j].vq / m.trades[j].vt;
        if (pj > maxP) maxP = pj;
      }
      return st.p <= maxP * (1 - drop);
    }), { sl: -0.25, tp: 0.15, trailArm: 0.08, trailDrop: 0.04, maxHold: 40 });
  }
}

console.log('\n=== 2. Panic Flush with Active Retail Filter & Exit Variations ===');
const flushBase = (minActUsers, minPreBuys, maxCreatorSh, dropMin, dropMax) => (m) => causalScanAll(m, (tr, i, st) => {
  if (tr.isBuy || tr.rq < 8 || st.age < 25 || st.holders < 25 || st.sniperSh > 0.25 || st.creatorSh > maxCreatorSh) return false;
  let maxP = st.p;
  for (let j = i - 1; j >= 0 && tr.slot - m.trades[j].slot <= 8; j--) {
    const pj = m.trades[j].vq / m.trades[j].vt;
    if (pj > maxP) maxP = pj;
  }
  const d = 1 - st.p / maxP;
  if (d < dropMin || d > dropMax) return false;
  // Check pre-flush organic activity in last 60 slots
  const u60 = new Set();
  let buys60 = 0;
  for (let j = i - 1; j >= 0 && tr.slot - m.trades[j].slot <= 60; j--) {
    u60.add(m.trades[j].user);
    if (m.trades[j].isBuy) buys60++;
  }
  return u60.size >= minActUsers && buys60 >= minPreBuys;
});

for (const [label, fn, ex] of [
  ['Flush 18..35% actU>=12 buys60>=8 hold=30', flushBase(12, 8, 0.10, 0.18, 0.35), { sl: -0.25, tp: 0.15, trailArm: 0.08, trailDrop: 0.04, maxHold: 30 }],
  ['Flush 18..35% actU>=12 buys60>=8 hold=60', flushBase(12, 8, 0.10, 0.18, 0.35), { sl: -0.25, tp: 0.20, trailArm: 0.08, trailDrop: 0.04, maxHold: 60 }],
  ['Flush 18..35% actU>=15 buys60>=12 hold=40', flushBase(15, 12, 0.10, 0.18, 0.35), { sl: -0.25, tp: 0.18, trailArm: 0.08, trailDrop: 0.04, maxHold: 40 }],
  ['Flush 15..35% actU>=15 buys60>=12 hold=25', flushBase(15, 12, 0.10, 0.15, 0.35), { sl: -0.20, tp: 0.14, trailArm: 0.07, trailDrop: 0.035, maxHold: 25 }],
  ['Flush 15..35% actU>=20 buys60>=15 hold=40', flushBase(20, 15, 0.10, 0.15, 0.35), { sl: -0.25, tp: 0.18, trailArm: 0.08, trailDrop: 0.04, maxHold: 40 }],
  ['Flush 18..40% actU>=10 buys60>=6 noSL hold=20', flushBase(10, 6, 0.10, 0.18, 0.40), { sl: -0.90, tp: 0.15, trailArm: 0.08, trailDrop: 0.04, maxHold: 20 }],
  ['Flush 18..40% actU>=10 buys60>=6 noSL hold=40', flushBase(10, 6, 0.10, 0.18, 0.40), { sl: -0.90, tp: 0.18, trailArm: 0.09, trailDrop: 0.04, maxHold: 40 }],
  ['Flush 18..40% actU>=10 buys60>=6 noSL hold=80', flushBase(10, 6, 0.10, 0.18, 0.40), { sl: -0.90, tp: 0.22, trailArm: 0.10, trailDrop: 0.05, maxHold: 80 }],
]) {
  testRule(label, fn, ex);
}

console.log('\n=== 3. Late-Stage / High-Reserve Momentum with Tighter Exits ===');
for (const [label, minRq, maxHold, sl, tp, trailArm, trailDrop] of [
  ['Grad rq>=50 h>=40 net10>=3 hold=60 sl=-12', 50, 60, -0.12, 0.30, 0.08, 0.04],
  ['Grad rq>=50 h>=40 net10>=3 hold=150 sl=-15', 50, 150, -0.15, 0.50, 0.10, 0.05],
  ['Grad rq>=55 h>=40 net10>=3 hold=100 sl=-12', 55, 100, -0.12, 0.50, 0.08, 0.04],
  ['Grad rq>=60 h>=35 net10>=2 hold=150 sl=-15', 60, 150, -0.15, 0.60, 0.10, 0.05],
  ['Grad rq>=45 h>=50 net10>=4 hold=100 sl=-12', 45, 100, -0.12, 0.40, 0.08, 0.04],
]) {
  testRule(label, m => causalScanAll(m, (tr, i, st) => {
    if (!tr.isBuy || tr.rq < minRq || tr.rq > 80 || st.age < 30 || st.holders < 35 || st.sniperSh > 0.20) return false;
    let net = 0;
    for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 10; j--) net += m.trades[j].isBuy ? m.trades[j].q : -m.trades[j].q;
    return net >= 2.5;
  }), { sl, tp, trailArm, trailDrop, maxHold });
}

console.log('\n=== 4. Absorption (Big sell >= 3 SOL immediately followed by buy >= 0.5 SOL within 2 slots) ===');
for (const [label, minSell, minRq, maxHold] of [
  ['Absorb sell>=2.5 + buy>=0.5, rq>=10, hold=30', 2.5, 10, 30],
  ['Absorb sell>=3.0 + buy>=0.5, rq>=12, hold=40', 3.0, 12, 40],
  ['Absorb sell>=4.0 + buy>=0.5, rq>=15, hold=40', 4.0, 15, 40],
  ['Absorb sell>=2.0 + buy>=1.0, rq>=12, hold=30', 2.0, 12, 30],
]) {
  testRule(label, m => causalScanAll(m, (tr, i, st) => {
    if (!tr.isBuy || tr.q < 0.5 || tr.rq < minRq || st.age < 25 || st.holders < 25 || st.sniperSh > 0.25) return false;
    let bigSell = false;
    for (let j = i - 1; j >= 0 && tr.slot - m.trades[j].slot <= 2; j--) {
      if (!m.trades[j].isBuy && m.trades[j].q >= minSell) { bigSell = true; break; }
    }
    return bigSell;
  }), { sl: -0.20, tp: 0.18, trailArm: 0.08, trailDrop: 0.04, maxHold });
}
