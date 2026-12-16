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
  const { sl = -0.35, tp = 0.60, trailArm = 0.15, trailDrop = 0.06, maxHold = 100, maxSlip = 0.15 } = exitCfg;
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
    rets.push({ mint: m.mint, slice: m.slice, netRet, pnl: size * netRet - 0.00021, rq: decTr.rq });
  }
  const tot = slPnl.reduce((a,b)=>a+b,0);
  const avgR = rets.length ? (100*rets.reduce((a,b)=>a+b.netRet,0)/rets.length).toFixed(2)+'%' : 'n/a';
  const wr = rets.length ? (100*rets.filter(x=>x.pnl>0).length/rets.length).toFixed(0)+'%' : 'n/a';
  const pos = slPnl.filter(x=>x>0).length;
  console.log(`${label.padEnd(54)} n=${String(rets.length).padStart(3)} | PnL=${(tot>=0?'+':'')+tot.toFixed(4).padStart(7)} avgR=${avgR.padStart(7)} WR=${wr.padStart(4)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(3)}`).join(' ')} (${pos}/4)`);
  return rets;
}

// 1. Deep dive into Slot-0 Heavy Launches!
console.log('=== 1. Deep Dive: Slot-0 Launches (rq at end of slot 0 >= 12 SOL) ===');
const s0Rows = [];
for (const m of mints.values()) {
  let last0 = -1;
  const u0 = new Set();
  let cr0 = 0, b0 = 0, s0 = 0, ret0 = 0;
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    if (tr.slot !== m.createSlot) break;
    last0 = i;
    u0.add(tr.user);
    if (tr.isBuy) { b0 += tr.q; if (tr.user === m.creator) cr0 += tr.q; if (tr.ix === 'buy_exact_quote_in') ret0 += tr.q; }
    else s0 += tr.q;
  }
  if (last0 === -1) continue;
  const tr0 = m.trades[last0];
  if (tr0.rq < 12 || (m.completed && m.completeSlot <= m.createSlot + 2)) continue;
  let eIdx = last0;
  while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= m.createSlot + 2) eIdx++;
  const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
  const dp = tr0.vq / tr0.vt;
  const slip = ep / dp - 1;
  const pAt = (s) => {
    let cur = m.trades[eIdx];
    for (let j = eIdx + 1; j < m.trades.length; j++) {
      if (m.trades[j].slot <= s) cur = m.trades[j]; else break;
    }
    return (cur.vq / cur.vt) / ep - 1;
  };
  s0Rows.push({
    mint: m.mint, slice: m.slice, rq0: tr0.rq, u0: u0.size, cr0, crSh: cr0 / Math.max(0.01, b0),
    hasSell0: s0 > 0, isHR: m.isHR, slip, r5: pAt(m.createSlot + 7), r10: pAt(m.createSlot + 12), r20: pAt(m.createSlot + 22), r40: pAt(m.createSlot + 42),
  });
}
const showS0 = (lbl, pred) => {
  const sub = s0Rows.filter(pred);
  const avg = (k) => sub.length ? (100*sub.reduce((a,x)=>a+x[k],0)/sub.length).toFixed(2)+'%' : 'n/a';
  const h0 = sub.filter(x => x.slice < 2), h1 = sub.filter(x => x.slice >= 2);
  const avgH = (arr, k) => arr.length ? (100*arr.reduce((a,x)=>a+x[k],0)/arr.length).toFixed(2)+'%' : 'n/a';
  console.log(`  ${lbl.padEnd(36)} n=${String(sub.length).padStart(3)} | +5:${avg('r5').padStart(7)} +10:${avg('r10').padStart(7)} +20:${avg('r20').padStart(7)} +40:${avg('r40').padStart(7)} | H0(+10):${avgH(h0,'r10').padStart(7)} H1(+10):${avgH(h1,'r10').padStart(7)}`);
};
showS0('ALL rq0>=12', () => true);
showS0('rq0>=15', x => x.rq0 >= 15);
showS0('rq0>=18', x => x.rq0 >= 18);
showS0('u0==1 (single buyer)', x => x.u0 === 1);
showS0('u0 2..4', x => x.u0 >= 2 && x.u0 <= 4);
showS0('u0 >= 5', x => x.u0 >= 5);
showS0('crSh >= 0.8 (creator solo)', x => x.crSh >= 0.8);
showS0('crSh < 0.3', x => x.crSh < 0.3);
showS0('cr0 >= 5', x => x.cr0 >= 5);
showS0('isHR == true', x => x.isHR);
showS0('isHR == false', x => !x.isHR);
showS0('rq0>=15 && u0>=3', x => x.rq0 >= 15 && x.u0 >= 3);
showS0('rq0>=15 && crSh<0.5', x => x.rq0 >= 15 && x.crSh < 0.5);
showS0('rq0>=15 && cr0>=3', x => x.rq0 >= 15 && x.cr0 >= 3);
showS0('rq0>=15 && u0<=3', x => x.rq0 >= 15 && x.u0 <= 3);

// 2. Deep dive into is_holder_reward === true coins!
console.log('\n=== 2. Deep Dive: is_holder_reward === true (253 mints) ===');
for (const minRq of [1.5, 3, 5, 8, 12, 18]) {
  for (const hold of [30, 80, 200, 600]) {
    testFirst(`HR=true rq>=${minRq} hold=${hold}`, m => {
      if (!m.isHR) return -1;
      return m.trades.findIndex(t => t.isBuy && t.rq >= minRq);
    }, { sl: -0.35, tp: 1.50, trailArm: 0.20, trailDrop: 0.10, maxHold: hold });
  }
}

// 3. Check ALL mints: effHolders>=25 && sniper<0.15 && net15>2 WITHOUT tight SL!
console.log('\n=== 3. Clean Organic Momentum (effHolders, sniperShare) with Wide/Time Exits ===');
function scanFirst(m, pred) {
  const bal = new Map(), snipers = new Set();
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    const age = tr.slot - m.createSlot;
    const prev = bal.get(tr.user) || 0;
    const next = tr.isBuy ? prev + tr.t : Math.max(0, prev - tr.t);
    if (next > 1) bal.set(tr.user, next); else bal.delete(tr.user);
    if (age <= 2 && tr.isBuy) snipers.add(tr.user);
    const heldTotal = Math.max(1, m.initRt - tr.rt);
    let sniperHeld = 0;
    for (const sw of snipers) sniperHeld += (bal.get(sw) || 0);
    if (pred(tr, i, { age, bal, holders: bal.size, sniperSh: sniperHeld / heldTotal, creatorSh: (bal.get(m.creator)||0)/heldTotal, heldTotal })) return i;
  }
  return -1;
}
function effH(bal, heldTotal) {
  let s2 = 0;
  for (const v of bal.values()) s2 += (v / heldTotal) ** 2;
  return s2 > 0 ? 1 / s2 : 0;
}

for (const [label, minEff, maxSnip, minNet, hold, sl, trailArm, trailDrop] of [
  ['CleanMom eff>=20 sn<0.15 net>=2 hold=120 sl=-30', 20, 0.15, 2.0, 120, -0.30, 0.20, 0.08],
  ['CleanMom eff>=25 sn<0.15 net>=2 hold=150 sl=-30', 25, 0.15, 2.0, 150, -0.30, 0.20, 0.08],
  ['CleanMom eff>=25 sn<0.15 net>=2 hold=150 noSL',   25, 0.15, 2.0, 150, -0.90, 0.25, 0.10],
  ['CleanMom eff>=25 sn<0.10 net>=2 hold=150 sl=-30', 25, 0.10, 2.0, 150, -0.30, 0.20, 0.08],
  ['CleanMom eff>=25 sn<0.15 net>=3 hold=150 sl=-30', 25, 0.15, 3.0, 150, -0.30, 0.20, 0.08],
  ['CleanMom eff>=30 sn<0.15 net>=2 hold=150 sl=-30', 30, 0.15, 2.0, 150, -0.30, 0.20, 0.08],
  ['CleanMom eff>=25 sn<0.15 net>=2 hold=80  sl=-25', 25, 0.15, 2.0,  80, -0.25, 0.15, 0.06],
  ['CleanMom eff>=25 sn<0.15 net>=2 hold=250 sl=-35', 25, 0.15, 2.0, 250, -0.35, 0.25, 0.10],
]) {
  testFirst(label, m => scanFirst(m, (tr, i, st) => {
    if (!tr.isBuy || tr.rq < 10 || st.age < 30 || st.holders < minEff || st.sniperSh >= maxSnip) return false;
    let net = 0;
    for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 15; j--) net += m.trades[j].isBuy ? m.trades[j].q : -m.trades[j].q;
    if (net < minNet) return false;
    return effH(st.bal, st.heldTotal) >= minEff;
  }), { sl, tp: 2.0, trailArm, trailDrop, maxHold: hold });
}
