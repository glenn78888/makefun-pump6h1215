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
      isHR: e.is_holder_reward ? 1 : 0,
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

// Build rich causal samples at the end of active slots (subsampled: at most 1 per 15 slots per mint, rq >= 4)
const dataset = [];
for (const m of mints.values()) {
  const bal = new Map();
  const snipers = new Set();
  const allBuyers = new Set();
  let lastSamp = -1e9;
  let peakP = 0, peakRq = 0;
  let s0BuySol = 0, crS0Sol = 0;
  let totBuySol = 0, totSellSol = 0, retailBuySol = 0;

  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    const age = tr.slot - m.createSlot;
    const prev = bal.get(tr.user) || 0;
    const next = tr.isBuy ? prev + tr.t : Math.max(0, prev - tr.t);
    if (next > 1) bal.set(tr.user, next); else bal.delete(tr.user);
    if (age <= 2 && tr.isBuy) snipers.add(tr.user);
    if (tr.isBuy) {
      allBuyers.add(tr.user); totBuySol += tr.q;
      if (tr.ix === 'buy_exact_quote_in') retailBuySol += tr.q;
      if (age === 0) { s0BuySol += tr.q; if (tr.user === m.creator) crS0Sol += tr.q; }
    } else totSellSol += tr.q;

    const p = tr.vq / tr.vt;
    if (p > peakP) peakP = p;
    if (tr.rq > peakRq) peakRq = tr.rq;

    const endOfSlot = (i + 1 === m.trades.length || m.trades[i + 1].slot !== tr.slot);
    if (!endOfSlot || tr.rq < 4 || tr.rq > 80) continue;
    if (age > 0 && tr.slot - lastSamp < 15) continue;

    const fillSlot = tr.slot + 2;
    if (m.completed && m.completeSlot <= fillSlot) continue;
    lastSamp = tr.slot;

    // Recent windows: 3 slots, 10 slots, 30 slots
    let b3=0, s3=0, maxB3=0, retB3=0, b10=0, s10=0, b30=0, s30=0;
    const bu3 = new Set(), su3 = new Set(), bu10 = new Set(), su10 = new Set();
    let maxP6 = p, minP6 = p, p10ago = p, p30ago = p;
    for (let j = i; j >= 0; j--) {
      const tj = m.trades[j];
      const dt = tr.slot - tj.slot;
      if (dt > 30) break;
      const pj = tj.vq / tj.vt;
      if (dt <= 30) { p30ago = pj; if (tj.isBuy) b30 += tj.q; else s30 += tj.q; }
      if (dt <= 10) {
        p10ago = pj;
        if (tj.isBuy) { b10 += tj.q; bu10.add(tj.user); } else { s10 += tj.q; su10.add(tj.user); }
      }
      if (dt <= 6) { if (pj > maxP6) maxP6 = pj; if (pj < minP6) minP6 = pj; }
      if (dt <= 3) {
        if (tj.isBuy) { b3 += tj.q; bu3.add(tj.user); if (tj.q > maxB3) maxB3 = tj.q; if (tj.ix === 'buy_exact_quote_in') retB3 += tj.q; }
        else { s3 += tj.q; su3.add(tj.user); }
      }
    }
    // Wash overlap in 10s
    let overlap10 = 0;
    for (const u of bu10) if (su10.has(u)) overlap10++;
    const washRatio10 = overlap10 / Math.max(1, bu10.size);

    const heldTotal = Math.max(1, m.initRt - tr.rt);
    let sniperHeld = 0, top1 = 0, top3 = 0, sumSq = 0;
    let t1 = 0, t2 = 0, t3 = 0;
    for (const v of bal.values()) {
      const sh = v / heldTotal;
      sumSq += sh * sh;
      if (sh > t1) { t3 = t2; t2 = t1; t1 = sh; }
      else if (sh > t2) { t3 = t2; t2 = sh; }
      else if (sh > t3) { t3 = sh; }
    }
    top1 = t1; top3 = t1 + t2 + t3;
    for (const sw of snipers) sniperHeld += (bal.get(sw) || 0);
    const sniperSh = sniperHeld / heldTotal;
    const creatorSh = (bal.get(m.creator) || 0) / heldTotal;
    const effH = sumSq > 0 ? 1 / sumSq : 0;

    // Entry at fillSlot
    let eIdx = i;
    while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
    const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
    const slip2 = ep / p - 1;
    const pAt = (targetSlot) => {
      if (m.completed && m.completeSlot <= targetSlot) {
        const last = m.trades[m.trades.length - 1];
        return (last.vq / last.vt) / ep - 1;
      }
      let cur = m.trades[eIdx];
      for (let j = eIdx + 1; j < m.trades.length; j++) {
        if (m.trades[j].slot <= targetSlot) cur = m.trades[j]; else break;
      }
      return (cur.vq / cur.vt) / ep - 1;
    };

    dataset.push({
      mint: m.mint, slice: m.slice, age, rq: tr.rq, slip2,
      // Features
      f: {
        logAge: Math.log1p(age),
        rq: tr.rq,
        rqRatioPeak: tr.rq / Math.max(0.01, peakRq),
        net3: b3 - s3,
        b3, s3,
        bu3: bu3.size,
        imb3: (b3 - s3) / Math.max(0.1, b3 + s3),
        maxB3Share: maxB3 / Math.max(0.1, b3),
        retB3Share: retB3 / Math.max(0.1, b3),
        net10: b10 - s10,
        imb10: (b10 - s10) / Math.max(0.1, b10 + s10),
        bu10: bu10.size,
        washRatio10,
        net30: b30 - s30,
        drop6: 1 - p / Math.max(1e-18, maxP6),
        ret10: p / Math.max(1e-18, p10ago) - 1,
        ret30: p / Math.max(1e-18, p30ago) - 1,
        holders: bal.size,
        effH,
        top1, top3, sniperSh, creatorSh,
        s0BuySol,
        retailShare: retailBuySol / Math.max(0.1, totBuySol),
        turnover: (totBuySol + totSellSol) / Math.max(1, tr.rq),
        isHR: m.isHR,
      },
      y10: pAt(fillSlot + 10),
      y25: pAt(fillSlot + 25),
      y80: pAt(fillSlot + 80),
      y250: pAt(fillSlot + 250),
    });
  }
}

console.log(`Total causal snapshots: ${dataset.length}`);

// Compute feature correlations with y10, y25, y80, y250 per slice, and find features with SAME SIGN across ALL 4 slices!
function corr(xs, ys) {
  const n = xs.length;
  if (n < 10) return 0;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n; my /= n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx, b = ys[i] - my;
    num += a * b; dx += a * a; dy += b * b;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0;
}

const featNames = Object.keys(dataset[0].f);

for (const [subName, sub] of [
  ['ALL (rq>=4)', dataset],
  ['FRESH (age<=5, rq>=4)', dataset.filter(d => d.age <= 5)],
  ['ACTIVE (age>5, rq>=8)', dataset.filter(d => d.age > 5 && d.rq >= 8)],
]) {
  console.log(`\n=== Feature Correlation Audit: ${subName} (n=${sub.length}) ===`);
  for (const target of ['y10', 'y25', 'y80']) {
    const rows = [];
    for (const fn of featNames) {
      const cs = [0, 1, 2, 3].map(s => {
        const ss = sub.filter(d => d.slice === s);
        return corr(ss.map(d => d.f[fn]), ss.map(d => Math.max(-0.5, Math.min(0.8, d[target]))));
      });
      const allPos = cs.every(c => c > 0.01);
      const allNeg = cs.every(c => c < -0.01);
      const meanC = cs.reduce((a,b)=>a+b,0) / 4;
      if (allPos || allNeg || Math.abs(meanC) >= 0.04) {
        rows.push({ fn, meanC, cs, cons: allPos || allNeg ? '4/4' : `${cs.filter(c=>Math.sign(c)===Math.sign(meanC)).length}/4` });
      }
    }
    rows.sort((a,b) => Math.abs(b.meanC) - Math.abs(a.meanC));
    console.log(`  Target ${target}:`);
    for (const r of rows.slice(0, 10)) {
      console.log(`    ${r.fn.padEnd(14)} mean=${(r.meanC>=0?'+':'')+r.meanC.toFixed(4)} (${r.cons}) | [${r.cs.map(c=>(c>=0?'+':'')+c.toFixed(3)).join(', ')}]`);
    }
  }
}
