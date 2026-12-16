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
      initRt: Number(e.real_token_reserves), isHolderReward: e.is_holder_reward,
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

function testFirst(label, findFn, exitCfg) {
  const { sl = -0.25, tp = 0.50, trailArm = 0.12, trailDrop = 0.06, maxHold = 100, maxSlip = 0.10 } = exitCfg;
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
    const size = Math.min(1.0, 0.01 * decTr.rq);
    slPnl[m.slice] += size * netRet - 0.00021;
    slCnt[m.slice]++;
    rets.push(netRet);
  }
  const tot = slPnl.reduce((a,b)=>a+b,0);
  const avgR = rets.length ? (100*rets.reduce((a,b)=>a+b,0)/rets.length).toFixed(2)+'%' : 'n/a';
  const wr = rets.length ? (100*rets.filter(x=>x>0).length/rets.length).toFixed(0)+'%' : 'n/a';
  const pos = slPnl.filter(x=>x>0).length;
  console.log(`${label.padEnd(52)} n=${String(rets.length).padStart(3)} | PnL=${(tot>=0?'+':'')+tot.toFixed(4).padStart(7)} avgR=${avgR.padStart(7)} WR=${wr.padStart(4)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(3)}`).join(' ')} (${pos}/4)`);
}

function scanFirst(m, pred) {
  const bal = new Map();
  let s0BuySol = 0, crS0Sol = 0, retailBuySol = 0, totBuySol = 0;
  let retailBuyCnt = 0, totBuyCnt = 0;
  let peakP = 0, peakRq = 0;
  const buyers = new Set();
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    const age = tr.slot - m.createSlot;
    const prev = bal.get(tr.user) || 0;
    const next = tr.isBuy ? prev + tr.t : Math.max(0, prev - tr.t);
    if (next > 1) bal.set(tr.user, next); else bal.delete(tr.user);
    if (tr.isBuy) {
      buyers.add(tr.user);
      totBuySol += tr.q; totBuyCnt++;
      if (tr.ix === 'buy_exact_quote_in') { retailBuySol += tr.q; retailBuyCnt++; }
      if (age === 0) { s0BuySol += tr.q; if (tr.user === m.creator) crS0Sol += tr.q; }
    }
    const p = tr.vq / tr.vt;
    if (p > peakP) peakP = p;
    if (tr.rq > peakRq) peakRq = tr.rq;
    const heldTotal = Math.max(1, m.initRt - tr.rt);
    const st = {
      age, bal, holders: bal.size, buyers: buyers.size,
      s0BuySol, crS0Sol,
      retailShare: retailBuySol / Math.max(0.001, totBuySol),
      retailCntShare: retailBuyCnt / Math.max(1, totBuyCnt),
      creatorSh: (bal.get(m.creator) || 0) / heldTotal,
      peakP, peakRq, p, heldTotal, isHR: m.isHolderReward,
    };
    if (pred(tr, i, st)) return i;
  }
  return -1;
}

console.log('=== 1. Check is_holder_reward split (first crossing rq>=2) ===');
for (const hr of [false, true]) {
  testFirst(`is_holder_reward=${hr}, rq>=2, hold=100`, m => m.isHolderReward === hr ? m.trades.findIndex(t => t.rq >= 2) : -1, { sl: -0.30, tp: 0.50, trailArm: 0.15, trailDrop: 0.08, maxHold: 100 });
}

console.log('\n=== 2. Slot-0 Heavy Launch Short-Term Ride (s0 >= X, quick exit 4-15 slots!) ===');
for (const s0Min of [10, 15, 20, 25]) {
  for (const hold of [4, 7, 10, 15]) {
    testFirst(`S0Ride s0>=${s0Min} hold=${hold}s (entry slot 0)`, m => scanFirst(m, (tr, i, st) => {
      // Last trade in slot 0? Check when s0BuySol crosses s0Min at age === 0
      const nextDiffSlot = (i + 1 === m.trades.length || m.trades[i + 1].slot !== tr.slot);
      return st.age === 0 && nextDiffSlot && tr.rq >= s0Min && tr.rq <= 75;
    }), { sl: -0.30, tp: 0.40, trailArm: 0.12, trailDrop: 0.05, maxHold: hold, maxSlip: 0.15 });
  }
}

console.log('\n=== 3. Zero/Low Slot-0 Bundle Organic Launches (s0 < 1.5, grows organically!) ===');
for (const s0Max of [1.0, 2.0, 3.0]) {
  for (const minRq of [1.5, 3.0, 5.0, 8.0]) {
    testFirst(`LowS0<${s0Max} rq>=${minRq} hold=120`, m => scanFirst(m, (tr, i, st) => {
      return tr.isBuy && st.age >= 1 && st.s0BuySol < s0Max && tr.rq >= minRq && st.buyers >= 4;
    }), { sl: -0.25, tp: 0.60, trailArm: 0.12, trailDrop: 0.06, maxHold: 120 });
  }
}

console.log('\n=== 4. Retail-Dominated (buy_exact_quote_in) Momentum ===');
for (const minRetSh of [0.55, 0.70, 0.80]) {
  for (const minRq of [3, 6, 10, 15]) {
    testFirst(`RetailSh>=${(minRetSh*100)|0}% rq>=${minRq} s0<4 hold=80`, m => scanFirst(m, (tr, i, st) => {
      if (!tr.isBuy || tr.ix !== 'buy_exact_quote_in' || tr.rq < minRq || st.age < 3 || st.s0BuySol >= 4 || st.buyers < 8) return false;
      return st.retailShare >= minRetSh && st.creatorSh < 0.08;
    }), { sl: -0.25, tp: 0.50, trailArm: 0.12, trailDrop: 0.06, maxHold: 80 });
  }
}

console.log('\n=== 5. Retail-Dominated Burst (recent 10 slots mostly buy_exact_quote_in!) ===');
for (const minRq of [5, 10, 15, 25]) {
  for (const hold of [15, 30, 60, 120]) {
    testFirst(`RetailBurst rq>=${minRq} hold=${hold}`, m => scanFirst(m, (tr, i, st) => {
      if (!tr.isBuy || tr.ix !== 'buy_exact_quote_in' || tr.rq < minRq || st.age < 5 || st.s0BuySol >= 6) return false;
      let rBuy = 0, totBuy = 0, sell = 0, rCnt = 0;
      const rUsers = new Set();
      for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 10; j--) {
        const tj = m.trades[j];
        if (tj.isBuy) {
          totBuy += tj.q;
          if (tj.ix === 'buy_exact_quote_in') { rBuy += tj.q; rCnt++; rUsers.add(tj.user); }
        } else sell += tj.q;
      }
      return rUsers.size >= 4 && rBuy >= 2.0 && rBuy / Math.max(0.01, totBuy) >= 0.75 && rBuy > sell * 2;
    }), { sl: -0.20, tp: 0.40, trailArm: 0.10, trailDrop: 0.05, maxHold: hold });
  }
}
