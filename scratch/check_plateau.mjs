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

function evalAbsorb(label, cfg) {
  const { minAge = 150, maxTop3 = 0.32, maxSn = 0.15, minBu = 3, win = 3, minS = 1.5, maxDrop = 0.10, minRq = 8, maxHold = 90, trailArm = 0.99, trailDrop = 0.08, maxWash = 1.0 } = cfg;
  const slPnl = [0, 0, 0, 0], slCnt = [0, 0, 0, 0], rows = [];
  for (const m of mints.values()) {
    const bal = new Map(), snipers = new Set();
    let idx = -1;
    for (let i = 0; i < m.trades.length; i++) {
      const tr = m.trades[i];
      const age = tr.slot - m.createSlot;
      const prev = bal.get(tr.user) || 0;
      const next = tr.isBuy ? prev + tr.t : Math.max(0, prev - tr.t);
      if (next > 1) bal.set(tr.user, next); else bal.delete(tr.user);
      if (age <= 2 && tr.isBuy) snipers.add(tr.user);
      const endOfSlot = (i + 1 === m.trades.length || m.trades[i + 1].slot !== tr.slot);
      if (!endOfSlot || age < minAge || tr.rq < minRq || tr.rq > 80) continue;

      const p = tr.vq / tr.vt;
      let sW = 0, bW = 0, maxP6 = p;
      const buW = new Set(), bu10 = new Set(), su10 = new Set();
      for (let j = i; j >= 0; j--) {
        const tj = m.trades[j];
        const dt = tr.slot - tj.slot;
        if (dt > 10) break;
        const pj = tj.vq / tj.vt;
        if (dt <= 6 && pj > maxP6) maxP6 = pj;
        if (tj.isBuy) bu10.add(tj.user); else su10.add(tj.user);
        if (dt <= win) {
          if (tj.isBuy) { bW += tj.q; buW.add(tj.user); } else sW += tj.q;
        }
      }
      if (buW.size < minBu || sW < minS) continue;
      const drop6 = 1 - p / Math.max(1e-18, maxP6);
      if (drop6 > maxDrop) continue;
      if (maxWash < 1.0) {
        let ov = 0; for (const u of bu10) if (su10.has(u)) ov++;
        if (ov / Math.max(1, bu10.size) > maxWash) continue;
      }

      const heldTotal = Math.max(1, m.initRt - tr.rt);
      let sniperHeld = 0, t1 = 0, t2 = 0, t3 = 0;
      for (const v of bal.values()) {
        const sh = v / heldTotal;
        if (sh > t1) { t3 = t2; t2 = t1; t1 = sh; }
        else if (sh > t2) { t3 = t2; t2 = sh; }
        else if (sh > t3) { t3 = sh; }
      }
      for (const sw of snipers) sniperHeld += (bal.get(sw) || 0);
      if (t1 + t2 + t3 <= maxTop3 && sniperHeld / heldTotal <= maxSn) { idx = i; break; }
    }
    if (idx === -1) continue;
    const decTr = m.trades[idx];
    const fillSlot = decTr.slot + 2;
    if (m.completed && m.completeSlot <= fillSlot) continue;
    let eIdx = idx;
    while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
    const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
    const dp = decTr.vq / decTr.vt;
    if (ep > dp * 1.12) continue;

    let peakP = ep, exitDec = fillSlot + maxHold;
    for (let j = eIdx + 1; j < m.trades.length; j++) {
      const tr = m.trades[j];
      if (tr.slot > fillSlot + maxHold) break;
      const pj = tr.vq / tr.vt;
      if (pj > peakP) peakP = pj;
      if (peakP / ep - 1 >= trailArm && 1 - pj / peakP >= trailDrop) { exitDec = tr.slot; break; }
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
    rows.push({ netRet, pnl });
  }
  const tot = rows.reduce((a,x)=>a+x.pnl,0);
  const sorted = [...rows].sort((a,b)=>b.pnl-a.pnl);
  const exT3 = tot - sorted.slice(0,3).reduce((a,x)=>a+x.pnl,0);
  const avgR = rows.length ? (100*rows.reduce((a,x)=>a+x.netRet,0)/rows.length).toFixed(2)+'%' : 'n/a';
  const wr = rows.length ? (100*rows.filter(x=>x.pnl>0).length/rows.length).toFixed(0)+'%' : 'n/a';
  const pos = slPnl.filter(x=>x>0).length;
  console.log(`${label.padEnd(36)} n=${String(rows.length).padStart(3)} | PnL=${(tot>=0?'+':'')+tot.toFixed(4).padStart(7)} exT3=${(exT3>=0?'+':'')+exT3.toFixed(3).padStart(7)} avgR=${avgR.padStart(7)} WR=${wr.padStart(4)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(3)}`).join(' ')} (${pos}/4)`);
}

console.log('=== 1D Plateau Stability Sweep around Mature Absorption ===');
for (const minAge of [80, 120, 150, 200, 300]) evalAbsorb(`minAge=${minAge}`, { minAge });
console.log('---');
for (const maxTop3 of [0.25, 0.30, 0.35, 0.40]) evalAbsorb(`maxTop3=${maxTop3}`, { maxTop3 });
console.log('---');
for (const minS of [0.8, 1.2, 1.5, 2.0, 2.5]) evalAbsorb(`minS=${minS}`, { minS });
console.log('---');
for (const win of [2, 3, 5, 7]) evalAbsorb(`win=${win}`, { win });
console.log('---');
for (const maxDrop of [0.06, 0.10, 0.14, 0.18]) evalAbsorb(`maxDrop=${maxDrop}`, { maxDrop });
console.log('---');
for (const maxHold of [50, 70, 90, 120, 160]) evalAbsorb(`maxHold=${maxHold}`, { maxHold });
console.log('---');
for (const maxWash of [0.20, 0.30, 0.50, 1.0]) evalAbsorb(`maxWash=${maxWash}`, { maxWash });
console.log('---');
for (const [ta, td] of [[0.99, 0.10], [0.20, 0.08], [0.25, 0.10], [0.30, 0.12]]) evalAbsorb(`trail=${ta}/${td}`, { trailArm: ta, trailDrop: td });
