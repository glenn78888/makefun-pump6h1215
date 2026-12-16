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

function testFirst(label, findFn, exitCfg) {
  const { sl = -0.99, tp = 1.0, trailArm = 0.15, trailDrop = 0.06, maxHold = 15, maxSlip = 0.15, sellDumpExit = 0, netFlipExit = 0 } = exitCfg;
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
      if (sellDumpExit > 0 && !tr.isBuy && tr.q >= sellDumpExit) { exitDec = tr.slot; break; }
      if (netFlipExit > 0 && !tr.isBuy) {
        let net = 0;
        for (let k = j; k >= eIdx && tr.slot - m.trades[k].slot <= 3; k--) net += m.trades[k].isBuy ? m.trades[k].q : -m.trades[k].q;
        if (net <= -netFlipExit) { exitDec = tr.slot; break; }
      }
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
    rets.push({ netRet, pnl: size * netRet - 0.00021, slice: m.slice });
  }
  const tot = slPnl.reduce((a,b)=>a+b,0);
  const h0 = slPnl[0] + slPnl[1], h1 = slPnl[2] + slPnl[3];
  const avgR = rets.length ? (100*rets.reduce((a,b)=>a+b.netRet,0)/rets.length).toFixed(2)+'%' : 'n/a';
  const wr = rets.length ? (100*rets.filter(x=>x.pnl>0).length/rets.length).toFixed(0)+'%' : 'n/a';
  const pos = slPnl.filter(x=>x>0).length;
  console.log(`${label.padEnd(54)} n=${String(rets.length).padStart(3)} | PnL=${(tot>=0?'+':'')+tot.toFixed(4).padStart(7)} avgR=${avgR.padStart(7)} WR=${wr.padStart(4)} | H0=${h0.toFixed(3)} H1=${h1.toFixed(3)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(3)}`).join(' ')} (${pos}/4)`);
}

// 1. Slot-0 & Early-Slot (age 0..3) High-Reserve FOMO Ride!
console.log('=== 1. Launch-Wave (Slot 0..3) High-Reserve Ride ===');
const s0Pred = (minRq, maxCrSh, maxAge = 0) => (m) => {
  let crBuy = 0, totBuy = 0, sells = 0;
  const users = new Set();
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    const age = tr.slot - m.createSlot;
    if (age > maxAge) break;
    users.add(tr.user);
    if (tr.isBuy) { totBuy += tr.q; if (tr.user === m.creator) crBuy += tr.q; }
    else sells += tr.q;
    const endOfSlot = (i + 1 === m.trades.length || m.trades[i + 1].slot !== tr.slot);
    if (endOfSlot && tr.rq >= minRq && tr.rq <= 75 && sells < 1.0 && (crBuy / Math.max(0.01, totBuy)) <= maxCrSh && users.size >= 3) {
      return i;
    }
  }
  return -1;
};

for (const [lbl, minRq, maxCrSh, maxAge, exit] of [
  ['S0 rq>=14 crSh<=0.5 hold=10', 14, 0.5, 0, { maxHold: 10, tp: 0.50, trailArm: 0.15, trailDrop: 0.06 }],
  ['S0 rq>=15 crSh<=0.5 hold=10', 15, 0.5, 0, { maxHold: 10, tp: 0.50, trailArm: 0.15, trailDrop: 0.06 }],
  ['S0 rq>=15 crSh<=0.5 hold=14', 15, 0.5, 0, { maxHold: 14, tp: 0.50, trailArm: 0.15, trailDrop: 0.06 }],
  ['S0 rq>=15 crSh<=0.5 hold=18', 15, 0.5, 0, { maxHold: 18, tp: 0.50, trailArm: 0.15, trailDrop: 0.06 }],
  ['S0 rq>=15 crSh<=0.5 hold=16 netFlip=3', 15, 0.5, 0, { maxHold: 16, tp: 0.60, trailArm: 0.15, trailDrop: 0.06, netFlipExit: 3 }],
  ['S0 rq>=15 crSh<=0.4 hold=14', 15, 0.4, 0, { maxHold: 14, tp: 0.50, trailArm: 0.15, trailDrop: 0.06 }],
  ['S0 rq>=18 crSh<=0.5 hold=12', 18, 0.5, 0, { maxHold: 12, tp: 0.50, trailArm: 0.15, trailDrop: 0.06 }],
  ['S0..2 rq>=15 crSh<=0.5 hold=12', 15, 0.5, 2, { maxHold: 12, tp: 0.50, trailArm: 0.15, trailDrop: 0.06 }],
  ['S0..3 rq>=15 crSh<=0.5 hold=12', 15, 0.5, 3, { maxHold: 12, tp: 0.50, trailArm: 0.15, trailDrop: 0.06 }],
  ['S0..5 rq>=15 crSh<=0.5 hold=12', 15, 0.5, 5, { maxHold: 12, tp: 0.50, trailArm: 0.15, trailDrop: 0.06 }],
  ['S0..3 rq>=18 crSh<=0.5 hold=14', 18, 0.5, 3, { maxHold: 14, tp: 0.50, trailArm: 0.15, trailDrop: 0.06 }],
  ['S0..5 rq>=18 crSh<=0.5 hold=14', 18, 0.5, 5, { maxHold: 14, tp: 0.50, trailArm: 0.15, trailDrop: 0.06 }],
  ['S0..5 rq>=15 crSh<=0.4 hold=15 noTrail', 15, 0.4, 5, { maxHold: 15, tp: 0.80, trailArm: 0.99, trailDrop: 0.10 }],
  ['S0..5 rq>=15 crSh<=0.4 hold=10 noTrail', 15, 0.4, 5, { maxHold: 10, tp: 0.80, trailArm: 0.99, trailDrop: 0.10 }],
]) {
  testFirst(lbl, s0Pred(minRq, maxCrSh, maxAge), exit);
}

// 2. Violent Surge Ignition at ANY age (net buy >= X SOL in 1..3 slots -> ride 5..18 slots!)
console.log('\n=== 2. Sudden Violent Buy Surge (Any Age >= 5, short hold 5..20 slots!) ===');
for (const minNet of [6, 8, 10, 14]) {
  for (const hold of [6, 10, 15, 25]) {
    testFirst(`Surge net3s>=${minNet} age>=5 rq>=15 hold=${hold}`, m => {
      for (let i = 0; i < m.trades.length; i++) {
        const tr = m.trades[i];
        if (!tr.isBuy || tr.slot - m.createSlot < 5 || tr.rq < 15 || tr.rq > 76) continue;
        let net = 0, bCnt = 0;
        const bu = new Set();
        for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 3; j--) {
          const tj = m.trades[j];
          if (tj.isBuy) { net += tj.q; bCnt++; bu.add(tj.user); } else net -= tj.q;
        }
        if (net >= minNet && bu.size >= 3) return i;
      }
      return -1;
    }, { maxHold: hold, tp: 0.60, trailArm: 0.15, trailDrop: 0.06, maxSlip: 0.15 });
  }
}

// 3. Violent 1-3 Slot Sell Capitulation Bounce (short hold 6..25 slots, ANY age >= 10)
console.log('\n=== 3. Sudden Violent Sell Flush (Any Age >= 10, short hold 6..25 slots!) ===');
for (const minSell of [6, 8, 10, 14]) {
  for (const hold of [8, 15, 25]) {
    testFirst(`SellShock sell3s>=${minSell} postRq>=12 hold=${hold}`, m => {
      for (let i = 0; i < m.trades.length; i++) {
        const tr = m.trades[i];
        if (tr.isBuy || tr.slot - m.createSlot < 10 || tr.rq < 12) continue;
        let sSol = 0, bSol = 0;
        for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 3; j--) {
          if (m.trades[j].isBuy) bSol += m.trades[j].q; else sSol += m.trades[j].q;
        }
        if (sSol >= minSell && sSol > bSol * 2) return i;
      }
      return -1;
    }, { maxHold: hold, tp: 0.25, trailArm: 0.10, trailDrop: 0.04, maxSlip: 0.15 });
  }
}

// 4. Exhaustive Horizon Check on Launch-Wave (S0..3 rq>=15 crSh<=0.5)
console.log('\n=== 4. Exact Forward Return Curve of S0..3 rq>=15 crSh<=0.5 ===');
const pts = [];
for (const m of mints.values()) {
  const idx = s0Pred(15, 0.5, 3)(m);
  if (idx === -1) continue;
  const decTr = m.trades[idx];
  const fillSlot = decTr.slot + 2;
  if (m.completed && m.completeSlot <= fillSlot) continue;
  let eIdx = idx;
  while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
  const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
  const dp = decTr.vq / decTr.vt;
  if (ep > dp * 1.15) continue;
  const pAt = (s) => {
    if (m.completed && m.completeSlot <= s) return (m.trades[m.trades.length-1].vq / m.trades[m.trades.length-1].vt) / ep - 1;
    let cur = m.trades[eIdx];
    for (let j = eIdx + 1; j < m.trades.length; j++) {
      if (m.trades[j].slot <= s) cur = m.trades[j]; else break;
    }
    return (cur.vq / cur.vt) / ep - 1;
  };
  pts.push({
    slice: m.slice, rq: decTr.rq,
    r2: pAt(fillSlot+2), r5: pAt(fillSlot+5), r8: pAt(fillSlot+8), r12: pAt(fillSlot+12), r16: pAt(fillSlot+16), r25: pAt(fillSlot+25), r50: pAt(fillSlot+50),
  });
}
for (const k of ['r2','r5','r8','r12','r16','r25','r50']) {
  const all = 100 * pts.reduce((a,x)=>a+x[k],0) / pts.length;
  const byS = [0,1,2,3].map(s => {
    const sub = pts.filter(x=>x.slice===s);
    return `S${s}(${sub.length}):${sub.length ? (100*sub.reduce((a,x)=>a+x[k],0)/sub.length).toFixed(1)+'%' : 'n/a'}`;
  }).join(' ');
  console.log(`  +${k.slice(1).padStart(2)} slots: avg=${all.toFixed(2).padStart(6)}% | ${byS}`);
}
