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
      user: e.user,
    });
  } else if (e.event === 'CompleteEvent') {
    const m = mints.get(e.mint);
    if (m) { m.completed = true; m.completeSlot = e.slot; }
  }
}

// ============================================================
// PART 1: Online Causal Wallet Reputation (COLD-START per 6h slice!)
// ============================================================
console.log('=== PART 1: Online Causal Wallet Tracking (Cold-Start per 6h Slice) ===');
// Process events chronologically inside each 6h slice
for (const minPriorMints of [2, 3, 4]) {
  for (const minScore of [0.05, 0.12, 0.25]) {
    const slPnl = [0, 0, 0, 0], slCnt = [0, 0, 0, 0], allRets = [];
    for (let s = 0; s < 4; s++) {
      const lo = tMin + Math.floor(s * dur / 4);
      const hi = s === 3 ? manifest.window.last_block_time + 1 : tMin + Math.floor((s + 1) * dur / 4);
      const sliceEvs = events.filter(e => {
        const m = mints.get(e.mint);
        return m && m.slice === s && (e.block_time === null || e.block_time < hi);
      });

      // Causal wallet tracker: record each wallet's buys on each mint; evaluate return 40 slots later (or on sell)
      const wStats = new Map(); // user -> { sumRet, cnt, mints: Set }
      const pendingEval = []; // { evalSlot, user, mint, entryP }
      const curPrice = new Map();
      const tradedMint = new Set();

      for (const e of sliceEvs) {
        // Resolve matured wallet evaluations strictly causally
        while (pendingEval.length > 0 && pendingEval[0].evalSlot <= e.slot) {
          const pe = pendingEval.shift();
          const pNow = curPrice.get(pe.mint);
          if (pNow && pe.entryP > 0) {
            const ret = pNow / pe.entryP - 1;
            let ws = wStats.get(pe.user);
            if (!ws) { ws = { sumRet: 0, cnt: 0, mints: new Set() }; wStats.set(pe.user, ws); }
            ws.sumRet += Math.max(-0.5, Math.min(1.0, ret));
            ws.cnt++;
            ws.mints.add(pe.mint);
          }
        }
        if (e.event !== 'TradeEvent') continue;
        const p = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        curPrice.set(e.mint, p);
        const rq = Number(e.real_quote_reserves) / 1e9;
        const q = Number(e.quote_amount) / 1e9;

        if (e.is_buy && q >= 0.3 && rq >= 3) {
          pendingEval.push({ evalSlot: e.slot + 40, user: e.user, mint: e.mint, entryP: p });

          // Check if this buyer is a proven smart wallet!
          const ws = wStats.get(e.user);
          if (ws && ws.mints.size >= minPriorMints && (ws.sumRet / ws.cnt) >= minScore && rq >= 5 && !tradedMint.has(e.mint)) {
            const m = mints.get(e.mint);
            const idx = m.trades.findIndex(t => t.slot === e.slot && t.user === e.user && t.isBuy);
            if (idx !== -1) {
              const fillSlot = e.slot + 2;
              if (!(m.completed && m.completeSlot <= fillSlot)) {
                tradedMint.add(e.mint);
                let eIdx = idx;
                while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
                const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
                if (ep <= p * 1.08) {
                  let peakP = ep, exitDec = fillSlot + 60;
                  for (let j = eIdx + 1; j < m.trades.length; j++) {
                    const tr = m.trades[j];
                    if (tr.slot > fillSlot + 60) break;
                    const pj = tr.vq / tr.vt;
                    if (pj > peakP) peakP = pj;
                    const r = pj / ep - 1;
                    if (r <= -0.18 || r >= 0.25 || (peakP/ep - 1 >= 0.08 && 1 - pj/peakP >= 0.04)) { exitDec = tr.slot; break; }
                  }
                  const ef = exitDec + 2;
                  let cur = m.trades[eIdx];
                  for (let j = eIdx + 1; j < m.trades.length; j++) {
                    if (m.trades[j].slot <= ef) cur = m.trades[j]; else break;
                  }
                  const netRet = ((cur.vq / cur.vt) / ep) * (1 - 0.0255) - 1;
                  const size = Math.min(1.0, 0.01 * rq);
                  slPnl[s] += size * netRet - 0.00021;
                  slCnt[s]++;
                  allRets.push(netRet);
                }
              }
            }
          }
        }
      }
    }
    const tot = slPnl.reduce((a,b)=>a+b,0);
    const avgR = allRets.length ? (100*allRets.reduce((a,b)=>a+b,0)/allRets.length).toFixed(2)+'%' : 'n/a';
    const pos = slPnl.filter(x=>x>0).length;
    console.log(`  SmartWallet m>=${minPriorMints} score>=${(minScore*100)|0}%: n=${String(allRets.length).padStart(3)} PnL=${(tot>=0?'+':'')+tot.toFixed(4).padStart(7)} avgR=${avgR.padStart(7)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(3)}`).join(' ')} (${pos}/4)`);
  }
}

// ============================================================
// PART 2: First-Flush Deep Exploration (1 entry per mint, exact 2-slot latency)
// ============================================================
console.log('\n=== PART 2: First-Flush Reversion Parameter Landscape (1 entry per mint) ===');
function testFirst(label, findFn, exitCfg) {
  const { sl = -0.25, tp = 0.18, trailArm = 0.08, trailDrop = 0.04, maxHold = 45, maxSlip = 0.08 } = exitCfg;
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
  console.log(`${label.padEnd(50)} n=${String(rets.length).padStart(3)} | PnL=${(tot>=0?'+':'')+tot.toFixed(4).padStart(7)} avgR=${avgR.padStart(7)} WR=${wr.padStart(4)} | ${slPnl.map((v,i)=>`S${i}(${slCnt[i]}):${v.toFixed(3)}`).join(' ')} (${pos}/4)`);
}

function scanFirst(m, pred) {
  const bal = new Map();
  const snipers = new Set();
  let peakP = 0, peakRq = 0, buyVol = 0, sellVol = 0;
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    const age = tr.slot - m.createSlot;
    const prev = bal.get(tr.user) || 0;
    const next = tr.isBuy ? prev + tr.t : Math.max(0, prev - tr.t);
    if (next > 1) bal.set(tr.user, next); else bal.delete(tr.user);
    if (age <= 2 && tr.isBuy) snipers.add(tr.user);
    if (tr.isBuy) buyVol += tr.q; else sellVol += tr.q;
    const p = tr.vq / tr.vt;
    if (p > peakP) peakP = p;
    if (tr.rq > peakRq) peakRq = tr.rq;
    const heldTotal = Math.max(1, m.initRt - tr.rt);
    let sniperHeld = 0;
    for (const sw of snipers) sniperHeld += (bal.get(sw) || 0);
    if (pred(tr, i, { age, bal, holders: bal.size, sniperSh: sniperHeld / heldTotal, creatorSh: (bal.get(m.creator)||0)/heldTotal, peakP, peakRq, p, heldTotal, sellerLeft: next, buyVol, sellVol })) return i;
  }
  return -1;
}

// Test single-slot / few-slot panic drop on FIRST flush per mint
for (const win of [2, 5, 8, 12]) {
  for (const drop of [0.16, 0.20, 0.24]) {
    testFirst(`1stFlush win=${win}s drop>=${(drop*100)|0}% rq>=8 h>=25`, m => scanFirst(m, (tr, i, st) => {
      if (tr.isBuy || tr.rq < 8 || st.age < 25 || st.holders < 25 || st.sniperSh > 0.25) return false;
      let maxP = st.p;
      for (let j = i - 1; j >= 0 && tr.slot - m.trades[j].slot <= win; j--) {
        const pj = m.trades[j].vq / m.trades[j].vt;
        if (pj > maxP) maxP = pj;
      }
      return st.p <= maxP * (1 - drop);
    }), { sl: -0.25, tp: 0.16, trailArm: 0.08, trailDrop: 0.04, maxHold: 40 });
  }
}

// Test: 1st Flush with various hold/TP/SL and reserve/holder filters
console.log('\n=== PART 3: Early-Stage / Low-Latency Microstructure (Wait for first dip after initial pump!) ===');
for (const [label, minPeak, dropMin, minRq, maxHold, tp] of [
  ['1stDipAfterPump peak>=8 drop>=18% rq>=4 h>=15', 8, 0.18, 4, 30, 0.20],
  ['1stDipAfterPump peak>=10 drop>=20% rq>=5 h>=15', 10, 0.20, 5, 30, 0.20],
  ['1stDipAfterPump peak>=12 drop>=20% rq>=6 h>=20', 12, 0.20, 6, 40, 0.20],
  ['1stDipAfterPump peak>=15 drop>=20% rq>=8 h>=20', 15, 0.20, 8, 40, 0.20],
  ['1stDipAfterPump peak>=15 drop>=25% rq>=8 h>=25', 15, 0.25, 8, 40, 0.25],
  ['1stDipAfterPump peak>=20 drop>=20% rq>=10 h>=25', 20, 0.20, 10, 40, 0.20],
  ['1stDipAfterPump peak>=25 drop>=20% rq>=12 h>=30', 25, 0.20, 12, 40, 0.20],
]) {
  testFirst(label, m => scanFirst(m, (tr, i, st) => {
    if (tr.isBuy || st.peakRq < minPeak || tr.rq < minRq || st.age < 15 || st.holders < 15 || st.sniperSh > 0.30) return false;
    let maxP = st.p;
    for (let j = i - 1; j >= 0 && tr.slot - m.trades[j].slot <= 8; j--) {
      const pj = m.trades[j].vq / m.trades[j].vt;
      if (pj > maxP) maxP = pj;
    }
    return st.p <= maxP * (1 - dropMin);
  }), { sl: -0.25, tp, trailArm: 0.08, trailDrop: 0.04, maxHold });
}

// ============================================================
// PART 4: Ultra-Short Scalp (5-15 slot hold) on Big Sell Imbalance!
// ============================================================
console.log('\n=== PART 4: Ultra-Short Liquidity-Shock Bounce (hold 10-25 slots) ===');
for (const [label, drop, win, maxHold, tp, sl] of [
  ['FastBounce drop>=20% win=6 hold=12 tp=12', 0.20, 6, 12, 0.12, -0.25],
  ['FastBounce drop>=20% win=6 hold=20 tp=14', 0.20, 6, 20, 0.14, -0.25],
  ['FastBounce drop>=20% win=6 hold=30 tp=15', 0.20, 6, 30, 0.15, -0.25],
  ['FastBounce drop>=20% win=6 hold=50 tp=18', 0.20, 6, 50, 0.18, -0.25],
  ['FastBounce drop>=20% win=6 hold=80 tp=25', 0.20, 6, 80, 0.25, -0.25],
  ['FastBounce drop>=20% win=6 hold=30 tp=15 noSL', 0.20, 6, 30, 0.15, -0.90],
  ['FastBounce drop>=18% win=5 hold=20 tp=12 noSL', 0.18, 5, 20, 0.12, -0.90],
  ['FastBounce drop>=22% win=8 hold=25 tp=15 noSL', 0.22, 8, 25, 0.15, -0.90],
]) {
  testFirst(label, m => scanFirst(m, (tr, i, st) => {
    if (tr.isBuy || tr.rq < 8 || st.age < 25 || st.holders < 25 || st.sniperSh > 0.25) return false;
    let maxP = st.p;
    for (let j = i - 1; j >= 0 && tr.slot - m.trades[j].slot <= win; j--) {
      const pj = m.trades[j].vq / m.trades[j].vt;
      if (pj > maxP) maxP = pj;
    }
    return st.p <= maxP * (1 - drop);
  }), { sl, tp, trailArm: 0.08, trailDrop: 0.04, maxHold });
}
