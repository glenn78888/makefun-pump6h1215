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
      initRt: Number(e.real_token_reserves), initVq: Number(e.virtual_quote_reserves), initVt: Number(e.virtual_token_reserves),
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

// Evaluate a trigger + exit rule with exact 2-slot entry/exit latency and 2.55% fee
function testRule(name, triggerFn, exitCfg) {
  const { sl = -0.35, tp = 3.0, trailArm = 0.25, trailDrop = 0.15, maxHold = 2000, maxSlipBuy = 0.08, stallSlots = 0, exitOnNegFlow = 0 } = exitCfg;
  const trades = [];
  const slPnl = [0, 0, 0, 0];
  const slCnt = [0, 0, 0, 0];

  for (const m of mints.values()) {
    const idx = triggerFn(m);
    if (idx === -1) continue;
    const decTr = m.trades[idx];
    const fillSlot = decTr.slot + 2;
    if (m.completed && m.completeSlot <= fillSlot) continue;

    let eIdx = idx;
    while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
    const entryTr = m.trades[eIdx];
    const entryP = entryTr.vq / entryTr.vt;
    const decP = decTr.vq / decTr.vt;
    if (entryP > decP * (1 + maxSlipBuy)) continue;

    let peakP = entryP;
    let lastHighSlot = fillSlot;
    let exitDecSlot = fillSlot + maxHold;
    for (let j = eIdx + 1; j < m.trades.length; j++) {
      const tr = m.trades[j];
      if (tr.slot > fillSlot + maxHold) break;
      const p = tr.vq / tr.vt;
      if (p > peakP) { peakP = p; lastHighSlot = tr.slot; }
      const ret = p / entryP - 1;
      const dd = 1 - p / peakP;
      if (ret <= sl || ret >= tp || (peakP / entryP - 1 >= trailArm && dd >= trailDrop)) {
        exitDecSlot = tr.slot; break;
      }
      if (stallSlots > 0 && tr.slot - lastHighSlot >= stallSlots && ret < 0.05) {
        exitDecSlot = tr.slot; break;
      }
      if (exitOnNegFlow > 0 && !tr.isBuy && tr.slot - fillSlot >= 10) {
        let net = 0;
        for (let k = j; k >= eIdx && tr.slot - m.trades[k].slot <= 10; k--) {
          net += m.trades[k].isBuy ? m.trades[k].q : -m.trades[k].q;
        }
        if (net <= -exitOnNegFlow) { exitDecSlot = tr.slot; break; }
      }
    }
    const exitFillSlot = exitDecSlot + 2;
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
  const tot = trades.reduce((a,x) => a + x.pnl, 0);
  const avgR = trades.length ? (100 * trades.reduce((a,x) => a + x.netRet, 0) / trades.length).toFixed(2)+'%' : 'n/a';
  const wr = trades.length ? (100 * trades.filter(x => x.pnl > 0).length / trades.length).toFixed(0)+'%' : 'n/a';
  const h0 = slPnl[0] + slPnl[1], h1 = slPnl[2] + slPnl[3];
  const posS = slPnl.filter(x => x > 0).length;
  console.log(`${name.padEnd(46)} n=${String(trades.length).padStart(3)} | PnL=${(tot>=0?'+':'')+tot.toFixed(4).padStart(7)} | avgR=${avgR.padStart(7)} WR=${wr.padStart(4)} | H0=${h0.toFixed(3)} H1=${h1.toFixed(3)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(3)}`).join(' ')} (${posS}/4)`);
}

function causalScan(m, pred) {
  const bal = new Map();
  const snipers = new Set();
  const buyers = new Set();
  let peakP = 0, peakRq = 0;
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    const age = tr.slot - m.createSlot;
    const prev = bal.get(tr.user) || 0;
    const next = tr.isBuy ? prev + tr.t : Math.max(0, prev - tr.t);
    if (next > 1) bal.set(tr.user, next); else bal.delete(tr.user);
    if (age <= 2 && tr.isBuy) snipers.add(tr.user);
    if (tr.isBuy) buyers.add(tr.user);
    const p = tr.vq / tr.vt;
    if (p > peakP) peakP = p;
    if (tr.rq > peakRq) peakRq = tr.rq;
    const heldTotal = Math.max(1, m.initRt - tr.rt);
    let sniperHeld = 0;
    for (const sw of snipers) sniperHeld += (bal.get(sw) || 0);
    if (pred(tr, i, { age, bal, holders: bal.size, buyers: buyers.size, sniperSh: sniperHeld / heldTotal, creatorSh: (bal.get(m.creator)||0)/heldTotal, peakP, peakRq, p, heldTotal })) return i;
  }
  return -1;
}

console.log('=== 1. Panic Flush / Acute Overshoot Mean Reversion ===');
for (const dropPct of [0.12, 0.16, 0.20, 0.25]) {
  for (const minRq of [10, 15, 22]) {
    testRule(`Flush drop>=${(dropPct*100)|0}% in 6s, rq>=${minRq}, h>=30`, m => causalScan(m, (tr, i, st) => {
      if (tr.isBuy || tr.rq < minRq || st.age < 30 || st.holders < 30 || st.sniperSh > 0.25) return false;
      // Price 6 slots ago
      let maxRecentP = st.p;
      for (let j = i - 1; j >= 0 && tr.slot - m.trades[j].slot <= 6; j--) {
        const pj = m.trades[j].vq / m.trades[j].vt;
        if (pj > maxRecentP) maxRecentP = pj;
      }
      return st.p <= maxRecentP * (1 - dropPct);
    }), { sl: -0.25, tp: 0.15, trailArm: 0.08, trailDrop: 0.04, maxHold: 40 });
  }
}

console.log('\n=== 2. Wide-Trail Trend / Graduation Riding (no tight SL!) ===');
for (const minRq of [15, 25, 35, 45, 55]) {
  testRule(`WideTrail rq>=${minRq}, sniper<0.15, h>=40, net15>2`, m => causalScan(m, (tr, i, st) => {
    if (!tr.isBuy || tr.rq < minRq || tr.rq > 78 || st.age < 40 || st.holders < 40 || st.sniperSh >= 0.15) return false;
    let net = 0;
    for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 15; j--) net += m.trades[j].isBuy ? m.trades[j].q : -m.trades[j].q;
    return net >= 2.0;
  }), { sl: -0.35, tp: 4.0, trailArm: 0.20, trailDrop: 0.15, maxHold: 2500 });
}

console.log('\n=== 3. Early Organic Launch (age 1..15, post-slot-0 demand) ===');
for (const minRq of [3, 5, 8, 12]) {
  testRule(`Early age 1..12, rq>=${minRq}, crSh<0.05, s0Sh<0.4`, m => causalScan(m, (tr, i, st) => {
    if (!tr.isBuy || st.age < 1 || st.age > 12 || tr.rq < minRq || st.creatorSh > 0.05) return false;
    // Check slot-0 sniper share vs post-slot-0 buying
    let s0Sol = 0, postSol = 0;
    const postBuyers = new Set();
    for (let j = 0; j <= i; j++) {
      const tj = m.trades[j];
      if (!tj.isBuy) continue;
      if (tj.slot === m.createSlot) s0Sol += tj.q;
      else { postSol += tj.q; postBuyers.add(tj.user); }
    }
    return postBuyers.size >= 5 && postSol >= 2.5 && s0Sol / Math.max(0.1, s0Sol + postSol) < 0.45;
  }), { sl: -0.25, tp: 2.0, trailArm: 0.20, trailDrop: 0.12, maxHold: 400 });
}

console.log('\n=== 4. Second-Wave Recovery (deep flush + strong reclaim) ===');
testRule('2ndWave: peak>=15, dropped<65%pk, reclaim net15>=3', m => {
  let peakRq = 0, hadDeepDip = false;
  return causalScan(m, (tr, i, st) => {
    if (tr.rq > peakRq) peakRq = tr.rq;
    if (peakRq >= 15 && tr.rq <= peakRq * 0.65) hadDeepDip = true;
    if (!hadDeepDip || !tr.isBuy || tr.rq < 12 || st.holders < 40 || st.sniperSh >= 0.15) return false;
    let net = 0, bCnt = 0;
    for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 15; j--) {
      if (m.trades[j].isBuy) { net += m.trades[j].q; bCnt++; } else net -= m.trades[j].q;
    }
    return net >= 3.0 && bCnt >= 5;
  });
}, { sl: -0.30, tp: 3.0, trailArm: 0.20, trailDrop: 0.12, maxHold: 1200 });

console.log('\n=== 5. High-Velocity Breakout (many NEW buyers in last 20s) ===');
for (const minNew of [8, 12, 16]) {
  testRule(`NewBuyers>=${minNew} in 20s, rq>=15, sniper<0.15`, m => {
    const firstSeen = new Map();
    return causalScan(m, (tr, i, st) => {
      if (tr.isBuy && !firstSeen.has(tr.user)) firstSeen.set(tr.user, tr.slot);
      if (!tr.isBuy || tr.rq < 15 || tr.rq > 75 || st.age < 30 || st.sniperSh >= 0.15) return false;
      let newB = 0, net = 0;
      for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 20; j--) {
        const tj = m.trades[j];
        net += tj.isBuy ? tj.q : -tj.q;
        if (tj.isBuy && firstSeen.get(tj.user) === tj.slot) newB++;
      }
      return newB >= minNew && net >= 3.0;
    });
  }, { sl: -0.30, tp: 3.0, trailArm: 0.25, trailDrop: 0.15, maxHold: 1500 });
}
