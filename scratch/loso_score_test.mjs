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

// Build candidate buy-trigger snapshots (whenever a buy happens on a coin with rq >= 5, end of slot, >= 10 slots since prev sample on same mint)
const rows = [];
for (const m of mints.values()) {
  const bal = new Map();
  const snipers = new Set();
  let lastSamp = -1e9;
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

    const endOfSlot = (i + 1 === m.trades.length || m.trades[i + 1].slot !== tr.slot);
    if (!endOfSlot || tr.rq < 5 || tr.rq > 80) continue;
    if (age > 0 && tr.slot - lastSamp < 10) continue;
    const fillSlot = tr.slot + 2;
    if (m.completed && m.completeSlot <= fillSlot) continue;

    // Recent windows
    let b3 = 0, s3 = 0, b10 = 0, s10 = 0, maxP6 = p, p30ago = p, retB3 = 0;
    const bu3 = new Set(), bu10 = new Set(), su10 = new Set();
    for (let j = i; j >= 0; j--) {
      const tj = m.trades[j];
      const dt = tr.slot - tj.slot;
      if (dt > 30) break;
      const pj = tj.vq / tj.vt;
      p30ago = pj;
      if (dt <= 10) { if (tj.isBuy) { b10 += tj.q; bu10.add(tj.user); } else { s10 += tj.q; su10.add(tj.user); } }
      if (dt <= 6 && pj > maxP6) maxP6 = pj;
      if (dt <= 3) { if (tj.isBuy) { b3 += tj.q; bu3.add(tj.user); if (tj.ix === 'buy_exact_quote_in') retB3 += tj.q; } else s3 += tj.q; }
    }
    if (b3 <= 0) continue; // only score when there is active buy flow
    lastSamp = tr.slot;

    let ov10 = 0;
    for (const u of bu10) if (su10.has(u)) ov10++;
    const wash10 = ov10 / Math.max(1, bu10.size);

    const heldTotal = Math.max(1, m.initRt - tr.rt);
    let sniperHeld = 0, sumSq = 0, t1 = 0, t2 = 0, t3 = 0;
    for (const v of bal.values()) {
      const sh = v / heldTotal;
      sumSq += sh * sh;
      if (sh > t1) { t3 = t2; t2 = t1; t1 = sh; }
      else if (sh > t2) { t3 = t2; t2 = sh; }
      else if (sh > t3) { t3 = sh; }
    }
    for (const sw of snipers) sniperHeld += (bal.get(sw) || 0);
    const sniperSh = sniperHeld / heldTotal;
    const creatorSh = (bal.get(m.creator) || 0) / heldTotal;
    const top3 = t1 + t2 + t3;
    const effH = sumSq > 0 ? 1 / sumSq : 0;

    // Exact entry at fillSlot
    let eIdx = i;
    while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
    const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
    const slip = ep / p - 1;
    if (slip > 0.12) continue;

    // Precompute exact forward returns with 2-slot exit latency!
    const retAt = (hold) => {
      const ef = fillSlot + hold + 2;
      if (m.completed && m.completeSlot <= ef) {
        const last = m.trades[m.trades.length - 1];
        return ((last.vq / last.vt) / ep) * (1 - 0.0255) - 1;
      }
      let cur = m.trades[eIdx];
      for (let j = eIdx + 1; j < m.trades.length; j++) {
        if (m.trades[j].slot <= ef) cur = m.trades[j]; else break;
      }
      return ((cur.vq / cur.vt) / ep) * (1 - 0.0255) - 1;
    };

    const vec = [
      Math.log1p(age) / 8,
      Math.min(1, tr.rq / 60),
      (b3 - s3) / Math.max(0.1, b3 + s3),
      Math.min(2, (b3 - s3) / 10),
      (b10 - s10) / Math.max(0.1, b10 + s10),
      Math.min(1, effH / 40),
      -top3,
      -sniperSh,
      -creatorSh,
      -wash10,
      -(1 - p / Math.max(1e-18, maxP6)),
      -Math.max(-0.5, Math.min(1.0, p / Math.max(1e-18, p30ago) - 1)),
      retB3 / Math.max(0.1, b3),
      Math.min(1, bu3.size / 10),
    ];

    rows.push({
      mint: m.mint, slice: m.slice, slot: tr.slot, rq: tr.rq, age, vec,
      r10: retAt(10), r20: retAt(20), r40: retAt(40), r80: retAt(80), r160: retAt(160),
    });
  }
}

console.log(`Candidate buy-flow snapshots: ${rows.length}`);

// Solve Ridge Regression (L2 heavily regularized) in Leave-One-Slice-Out CV!
function fitRidge(trainRows, targetKey, lambda = 500) {
  const d = trainRows[0].vec.length;
  // Standardize features using train stats
  const mean = new Array(d).fill(0);
  const std = new Array(d).fill(0);
  for (const r of trainRows) for (let k = 0; k < d; k++) mean[k] += r.vec[k];
  for (let k = 0; k < d; k++) mean[k] /= trainRows.length;
  for (const r of trainRows) for (let k = 0; k < d; k++) std[k] += (r.vec[k] - mean[k]) ** 2;
  for (let k = 0; k < d; k++) std[k] = Math.sqrt(std[k] / trainRows.length) || 1;

  // X^T X + lambda I, X^T y
  const A = Array.from({ length: d }, () => new Array(d).fill(0));
  const b = new Array(d).fill(0);
  let my = 0;
  for (const r of trainRows) my += Math.max(-0.4, Math.min(0.6, r[targetKey]));
  my /= trainRows.length;
  for (const r of trainRows) {
    const z = r.vec.map((v, k) => (v - mean[k]) / std[k]);
    const y = Math.max(-0.4, Math.min(0.6, r[targetKey])) - my;
    for (let i = 0; i < d; i++) {
      b[i] += z[i] * y;
      for (let j = 0; j < d; j++) A[i][j] += z[i] * z[j];
    }
  }
  for (let i = 0; i < d; i++) A[i][i] += lambda;

  // Gaussian elimination
  const aug = A.map((row, i) => [...row, b[i]]);
  for (let i = 0; i < d; i++) {
    let piv = i;
    for (let r = i + 1; r < d; r++) if (Math.abs(aug[r][i]) > Math.abs(aug[piv][i])) piv = r;
    [aug[i], aug[piv]] = [aug[piv], aug[i]];
    const div = aug[i][i];
    for (let j = i; j <= d; j++) aug[i][j] /= div;
    for (let r = 0; r < d; r++) if (r !== i) {
      const f = aug[r][i];
      for (let j = i; j <= d; j++) aug[r][j] -= f * aug[i][j];
    }
  }
  const w = aug.map(row => row[d]);
  return { w, mean, std, intercept: my };
}

function predict(model, vec) {
  let s = model.intercept;
  for (let k = 0; k < vec.length; k++) s += model.w[k] * ((vec[k] - model.mean[k]) / model.std[k]);
  return s;
}

const fNames = ['logAge','rq','imb3','net3','imb10','effH','-top3','-sniperSh','-creatorSh','-wash10','-drop6','-ret30','retB3Sh','bu3'];

for (const target of ['r10', 'r20', 'r40', 'r80']) {
  console.log(`\n=== LOSO Out-of-Sample Ridge Evaluation (target=${target}, NET after 2.55% fees!) ===`);
  const oos = [];
  const allW = [];
  for (let testS = 0; testS < 4; testS++) {
    const train = rows.filter(r => r.slice !== testS);
    const test = rows.filter(r => r.slice === testS);
    const mod = fitRidge(train, target, 1000);
    allW.push(mod.w);
    // Keep at most 1 trade per mint (first crossing above threshold, or evaluate quantiles)
    for (const r of test) oos.push({ ...r, pred: predict(mod, r.vec) });
  }
  // Print average learned weights
  const avgW = fNames.map((n, k) => `${n}:${(allW.reduce((a,w)=>a+w[k],0)/4).toFixed(4)}`).join(' ');
  console.log(`  Weights: ${avgW}`);

  // Evaluate top percentiles (1 trade per mint, highest pred or first crossing)
  oos.sort((a, b) => b.pred - a.pred);
  for (const pct of [0.005, 0.01, 0.02, 0.05, 0.10, 0.25]) {
    const cutoff = oos[Math.floor(oos.length * pct)].pred;
    // Chronological first trigger per mint with pred >= cutoff
    const byMint = new Map();
    for (const r of oos) {
      if (r.pred < cutoff) continue;
      const cur = byMint.get(r.mint);
      if (!cur || r.slot < cur.slot) byMint.set(r.mint, r);
    }
    const sel = [...byMint.values()];
    const slPnl = [0, 0, 0, 0], slCnt = [0, 0, 0, 0];
    for (const r of sel) {
      const sz = Math.min(1.0, 0.01 * r.rq);
      slPnl[r.slice] += sz * r[target] - 0.00021;
      slCnt[r.slice]++;
    }
    const tot = slPnl.reduce((a,b)=>a+b,0);
    const avgR = sel.length ? (100 * sel.reduce((a,r)=>a+r[target],0) / sel.length).toFixed(2)+'%' : 'n/a';
    const wr = sel.length ? (100 * sel.filter(r=>r[target]>0).length / sel.length).toFixed(0)+'%' : 'n/a';
    const pos = slPnl.filter(x=>x>0).length;
    console.log(`  Top ${(pct*100).toFixed(1).padStart(4)}% (pred>=${cutoff.toFixed(4)}): n=${String(sel.length).padStart(3)} | PnL=${(tot>=0?'+':'')+tot.toFixed(4).padStart(7)} avgR=${avgR.padStart(7)} WR=${wr.padStart(4)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(3)}`).join(' ')} (${pos}/4)`);
  }
}
