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

// Test clean, interpretable Absorption / Mature-Decentralized rules AND check horizons + trailing exits
function evalRule(label, findFn, exitCfg) {
  const { sl = -0.99, tp = 2.0, trailArm = 0.99, trailDrop = 0.10, maxHold = 80, maxSlip = 0.12 } = exitCfg;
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
    const size = Math.min(1.0, 0.01 * decTr.rq);
    const pnl = size * netRet - 0.00021;
    slPnl[m.slice] += pnl; slCnt[m.slice]++;
    rows.push({ mint: m.mint, slice: m.slice, netRet, pnl });
  }
  const tot = rows.reduce((a,x)=>a+x.pnl,0);
  const sorted = [...rows].sort((a,b)=>b.pnl-a.pnl);
  const exT3 = tot - sorted.slice(0,3).reduce((a,x)=>a+x.pnl,0);
  const avgR = rows.length ? (100*rows.reduce((a,x)=>a+x.netRet,0)/rows.length).toFixed(2)+'%' : 'n/a';
  const wr = rows.length ? (100*rows.filter(x=>x.pnl>0).length/rows.length).toFixed(0)+'%' : 'n/a';
  const pos = slPnl.filter(x=>x>0).length;
  console.log(`${label.padEnd(54)} n=${String(rows.length).padStart(3)} | PnL=${(tot>=0?'+':'')+tot.toFixed(4).padStart(7)} exT3=${(exT3>=0?'+':'')+exT3.toFixed(3).padStart(7)} avgR=${avgR.padStart(7)} WR=${wr.padStart(4)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(3)}`).join(' ')} (${pos}/4)`);
}

function scanMature(pred) {
  return (m) => {
    const bal = new Map(), snipers = new Set();
    for (let i = 0; i < m.trades.length; i++) {
      const tr = m.trades[i];
      const age = tr.slot - m.createSlot;
      const prev = bal.get(tr.user) || 0;
      const next = tr.isBuy ? prev + tr.t : Math.max(0, prev - tr.t);
      if (next > 1) bal.set(tr.user, next); else bal.delete(tr.user);
      if (age <= 2 && tr.isBuy) snipers.add(tr.user);
      const endOfSlot = (i + 1 === m.trades.length || m.trades[i + 1].slot !== tr.slot);
      if (!endOfSlot || tr.rq < 8 || tr.rq > 80) continue;

      const p = tr.vq / tr.vt;
      let b3=0, s3=0, b10=0, s10=0, maxP6=p, bCnt3=0, sCnt3=0;
      const bu3 = new Set(), bu10 = new Set(), su10 = new Set();
      for (let j = i; j >= 0; j--) {
        const tj = m.trades[j];
        const dt = tr.slot - tj.slot;
        if (dt > 10) break;
        const pj = tj.vq / tj.vt;
        if (dt <= 6 && pj > maxP6) maxP6 = pj;
        if (tj.isBuy) { b10 += tj.q; bu10.add(tj.user); } else { s10 += tj.q; su10.add(tj.user); }
        if (dt <= 3) { if (tj.isBuy) { b3 += tj.q; bCnt3++; bu3.add(tj.user); } else { s3 += tj.q; sCnt3++; } }
      }
      let ov10 = 0; for (const u of bu10) if (su10.has(u)) ov10++;
      const wash10 = ov10 / Math.max(1, bu10.size);
      const drop6 = 1 - p / Math.max(1e-18, maxP6);

      const heldTotal = Math.max(1, m.initRt - tr.rt);
      let sniperHeld = 0, sumSq = 0, t1 = 0, t2 = 0, t3 = 0;
      for (const v of bal.values()) {
        const sh = v / heldTotal; sumSq += sh * sh;
        if (sh > t1) { t3 = t2; t2 = t1; t1 = sh; }
        else if (sh > t2) { t3 = t2; t2 = sh; }
        else if (sh > t3) { t3 = sh; }
      }
      for (const sw of snipers) sniperHeld += (bal.get(sw) || 0);
      const st = {
        age, rq: tr.rq, holders: bal.size, effH: sumSq > 0 ? 1 / sumSq : 0,
        top3: t1 + t2 + t3, sniperSh: sniperHeld / heldTotal, creatorSh: (bal.get(m.creator)||0) / heldTotal,
        b3, s3, net3: b3 - s3, bu3: bu3.size, b10, s10, net10: b10 - s10, bu10: bu10.size, wash10, drop6,
      };
      if (pred(st)) return i;
    }
    return -1;
  };
}

console.log('=== 1. Mature Decentralized Absorption Tests ===');
for (const [lbl, pred, ex] of [
  ['Absorb: age>=200 top3<0.30 sn<0.15 bu3>=3 net3<0', s => s.age>=200 && s.top3<0.30 && s.sniperSh<0.15 && s.bu3>=3 && s.net3<0 && s.drop6<0.10, { maxHold: 80 }],
  ['Absorb: age>=200 top3<0.30 sn<0.15 bu3>=3 net3<-0.5', s => s.age>=200 && s.top3<0.30 && s.sniperSh<0.15 && s.bu3>=3 && s.net3<-0.5 && s.drop6<0.10, { maxHold: 80 }],
  ['Absorb: age>=150 top3<0.30 sn<0.15 bu3>=3 s3>=1.5', s => s.age>=150 && s.top3<0.30 && s.sniperSh<0.15 && s.bu3>=3 && s.s3>=1.5 && s.drop6<0.10, { maxHold: 80 }],
  ['Absorb: age>=150 top3<0.30 sn<0.15 bu3>=3 s3>=1.5 h=150', s => s.age>=150 && s.top3<0.30 && s.sniperSh<0.15 && s.bu3>=3 && s.s3>=1.5 && s.drop6<0.10, { maxHold: 150 }],
  ['Absorb: age>=150 top3<0.30 sn<0.15 bu3>=3 s3>=1.5 tr12/5', s => s.age>=150 && s.top3<0.30 && s.sniperSh<0.15 && s.bu3>=3 && s.s3>=1.5 && s.drop6<0.10, { maxHold: 120, trailArm: 0.12, trailDrop: 0.05 }],
  ['Absorb: age>=200 eff>=25 sn<0.15 bu3>=2 s3>=2 drop<0.12', s => s.age>=200 && s.effH>=25 && s.sniperSh<0.15 && s.bu3>=2 && s.s3>=2.0 && s.drop6<0.12, { maxHold: 80 }],
  ['Absorb: age>=200 eff>=25 sn<0.15 bu3>=2 s3>=2 tr12/5', s => s.age>=200 && s.effH>=25 && s.sniperSh<0.15 && s.bu3>=2 && s.s3>=2.0 && s.drop6<0.12, { maxHold: 100, trailArm: 0.12, trailDrop: 0.05 }],
  ['Absorb: age>=100 eff>=25 sn<0.15 bu10>=6 net3<-1', s => s.age>=100 && s.effH>=25 && s.sniperSh<0.15 && s.bu10>=6 && s.net3<-1.0 && s.wash10<0.25 && s.drop6<0.12, { maxHold: 80 }],
  ['Absorb: age>=100 eff>=25 sn<0.15 bu10>=6 net3<-1 tr12/5', s => s.age>=100 && s.effH>=25 && s.sniperSh<0.15 && s.bu10>=6 && s.net3<-1.0 && s.wash10<0.25 && s.drop6<0.12, { maxHold: 100, trailArm: 0.12, trailDrop: 0.05 }],
  ['Absorb: age>=300 top3<0.28 sn<0.10 bu3>=2 s3>=1.5', s => s.age>=300 && s.top3<0.28 && s.sniperSh<0.10 && s.bu3>=2 && s.s3>=1.5 && s.wash10<0.25 && s.drop6<0.10, { maxHold: 80 }],
  ['Absorb: age>=300 top3<0.28 sn<0.10 bu3>=2 s3>=1.5 tr15/6', s => s.age>=300 && s.top3<0.28 && s.sniperSh<0.10 && s.bu3>=2 && s.s3>=1.5 && s.wash10<0.25 && s.drop6<0.10, { maxHold: 150, trailArm: 0.15, trailDrop: 0.06 }],
  ['Absorb: age>=100 top3<0.30 sn<0.15 bu3>=4 wash<0.2', s => s.age>=100 && s.top3<0.30 && s.sniperSh<0.15 && s.bu3>=4 && s.wash10<0.20 && s.drop6<0.08, { maxHold: 80 }],
  ['Absorb: age>=100 top3<0.30 sn<0.15 bu3>=4 wash<0.2 tr15/6', s => s.age>=100 && s.top3<0.30 && s.sniperSh<0.15 && s.bu3>=4 && s.wash10<0.20 && s.drop6<0.08, { maxHold: 150, trailArm: 0.15, trailDrop: 0.06 }],
]) {
  evalRule(lbl, scanMature(pred), ex);
}

console.log('\n=== 2. Check Pure LOSO Score Formula (Simple Equal-Weight Structural Score) ===');
// Simple interpretable score from the 4/4 features: maturity + decentralization + low sniper + low wash + crowd buyers + whale absorption
for (const thr of [2.5, 3.0, 3.5, 4.0]) {
  for (const hold of [60, 100, 160]) {
    evalRule(`StructScore >= ${thr} hold=${hold}`, scanMature(s => {
      if (s.age < 100 || s.rq < 10 || s.holders < 30 || s.drop6 > 0.10) return false;
      const score =
        Math.min(1.5, Math.log1p(s.age) / 5) +
        (1 - s.top3) * 1.5 +
        (1 - s.sniperSh) * 1.0 +
        (1 - s.wash10) * 0.8 +
        Math.min(1.0, s.bu3 / 4) * 0.8 +
        Math.min(1.0, Math.max(-0.5, -s.net3 / 4)) * 0.8;
      return score >= thr;
    }), { maxHold: hold, trailArm: 0.15, trailDrop: 0.06 });
  }
}
