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

const mints = new Map();
for (const e of events) {
  if (e.event === 'CreateEvent') {
    mints.set(e.mint, {
      mint: e.mint, creator: e.creator, createSlot: e.slot, createTime: e.block_time,
      initVq: Number(e.virtual_quote_reserves), initVt: Number(e.virtual_token_reserves),
      trades: [], completed: false, completeSlot: null,
    });
  } else if (e.event === 'TradeEvent') {
    const m = mints.get(e.mint);
    if (!m) continue;
    m.trades.push({
      slot: e.slot, isBuy: e.is_buy,
      q: Number(e.quote_amount) / 1e9,
      t: Number(e.token_amount),
      rq: Number(e.real_quote_reserves) / 1e9,
      vq: Number(e.virtual_quote_reserves),
      vt: Number(e.virtual_token_reserves),
      user: e.user,
    });
  } else if (e.event === 'CompleteEvent') {
    const m = mints.get(e.mint);
    if (m) { m.completed = true; m.completeSlot = e.slot; }
  }
}

// 1. Inspect completed coins
const comps = [...mints.values()].filter(m => m.completed);
console.log(`=== Completed coins (${comps.length}) ===`);
for (const m of comps.slice(0, 20)) {
  const durSlots = m.completeSlot - m.createSlot;
  const users = new Set(m.trades.map(x => x.user)).size;
  const firstRq = m.trades[0]?.rq ?? 0;
  console.log(`  ${m.mint.slice(0,8)} dur=${String(durSlots).padStart(6)} slots, trades=${String(m.trades.length).padStart(4)}, users=${String(users).padStart(3)}, firstTradeRq=${firstRq.toFixed(1)} SOL`);
}
const fastComp = comps.filter(m => m.completeSlot - m.createSlot <= 5).length;
const medComp = comps.filter(m => m.completeSlot - m.createSlot > 5 && m.completeSlot - m.createSlot <= 200).length;
const slowComp = comps.filter(m => m.completeSlot - m.createSlot > 200).length;
console.log(`  Duration breakdown: <=5 slots: ${fastComp}, 6..200 slots: ${medComp}, >200 slots: ${slowComp}`);

// Helper: evaluate an entry rule across all mints (at most 1 entry per mint) with 2-slot entry latency and exit rule
function evalSignal(name, triggerFn) {
  const allRets = { h10: [], h30: [], h60: [], h150: [], h400: [], max60: [], min60: [] };
  const bySlice = [[], [], [], []];
  const tMin = manifest.window.first_block_time;
  const dur = manifest.window.last_block_time - tMin;

  for (const m of mints.values()) {
    const idx = triggerFn(m);
    if (idx === -1) continue;
    const decSlot = m.trades[idx].slot;
    const fillSlot = decSlot + 2;
    if (m.completed && m.completeSlot <= fillSlot) continue;

    // Entry state at fillSlot
    let eIdx = idx;
    while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
    const entryTr = m.trades[eIdx];
    const entryP = entryTr.vq / entryTr.vt;

    const pAt = (targetSlot) => {
      let tr = entryTr;
      for (let j = eIdx + 1; j < m.trades.length; j++) {
        if (m.trades[j].slot <= targetSlot) tr = m.trades[j];
        else break;
      }
      return (tr.vq / tr.vt) / entryP - 1;
    };
    let max60 = 0, min60 = 0;
    for (let j = eIdx + 1; j < m.trades.length; j++) {
      if (m.trades[j].slot > fillSlot + 60) break;
      const r = (m.trades[j].vq / m.trades[j].vt) / entryP - 1;
      if (r > max60) max60 = r;
      if (r < min60) min60 = r;
    }

    const r10 = pAt(fillSlot + 10);
    const r30 = pAt(fillSlot + 30);
    const r60 = pAt(fillSlot + 60);
    const r150 = pAt(fillSlot + 150);
    const r400 = pAt(fillSlot + 400);
    allRets.h10.push(r10); allRets.h30.push(r30); allRets.h60.push(r60);
    allRets.h150.push(r150); allRets.h400.push(r400);
    allRets.max60.push(max60); allRets.min60.push(min60);

    const sl = Math.min(3, Math.floor((m.createTime - tMin) / (dur / 4)));
    bySlice[sl].push(r60);
  }
  const avg = a => a.length ? (100 * a.reduce((x,y)=>x+y,0)/a.length).toFixed(2)+'%' : 'n/a';
  const med = a => { if (!a.length) return 'n/a'; const s=[...a].sort((x,y)=>x-y); return (100*s[s.length>>1]).toFixed(2)+'%'; };
  const wr = a => a.length ? (100 * a.filter(x => x > 0.028).length / a.length).toFixed(0)+'%' : 'n/a';
  const sliceStr = bySlice.map((s,i) => `S${i}(${s.length}):${avg(s)}`).join(' ');
  console.log(`\n[${name}] n=${allRets.h60.length}`);
  console.log(`  +10s:${avg(allRets.h10)} +30s:${avg(allRets.h30)} +60s:${avg(allRets.h60)}(med ${med(allRets.h60)}, >2.8%:${wr(allRets.h60)}) +150s:${avg(allRets.h150)} +400s:${avg(allRets.h400)}`);
  console.log(`  60s max med:${med(allRets.max60)} min med:${med(allRets.min60)} | slices(+60s): ${sliceStr}`);
}

// Signal 1: Broad-holder organic momentum (rq >= 15, >= 20 unique buyers, age >= 20 slots, net buy in last 10 slots >= 3 SOL)
evalSignal('Organic Momentum rq>=15, uniqBuyers>=20, age>=20', (m) => {
  const buyers = new Set();
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    if (tr.isBuy) buyers.add(tr.user);
    if (!tr.isBuy || tr.rq < 15 || tr.slot - m.createSlot < 20 || buyers.size < 20) continue;
    let net10 = 0, buys10 = 0;
    for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 10; j--) {
      if (m.trades[j].isBuy) { net10 += m.trades[j].q; buys10++; }
      else net10 -= m.trades[j].q;
    }
    if (net10 >= 3 && buys10 >= 4) return i;
  }
  return -1;
});

// Signal 2: Sharp pullback / dip buy on active coin (peak rq >= 15, drops >= 25% in price from peak, >= 15 unique buyers, still rq >= 5)
evalSignal('Dip Buy: peakRq>=15, drop>=25%, uniq>=15, rq>=5', (m) => {
  let peakP = 0, peakRq = 0;
  const users = new Set();
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    users.add(tr.user);
    const p = tr.vq / tr.vt;
    if (p > peakP) peakP = p;
    if (tr.rq > peakRq) peakRq = tr.rq;
    if (peakRq >= 15 && users.size >= 15 && tr.rq >= 5 && p <= peakP * 0.75 && !tr.isBuy) {
      return i;
    }
  }
  return -1;
});

// Signal 3: Dip buy WITH reversal confirmation (after >=20% drop from peak, a buy arrives, peakRq>=15, users>=20)
evalSignal('Dip + Buy Confirm: peakRq>=15, drop>=20%, users>=20, rq>=6', (m) => {
  let peakP = 0, peakRq = 0, dipped = false;
  const users = new Set();
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    users.add(tr.user);
    const p = tr.vq / tr.vt;
    if (p > peakP) { peakP = p; dipped = false; }
    if (tr.rq > peakRq) peakRq = tr.rq;
    if (peakRq >= 15 && p <= peakP * 0.80) dipped = true;
    if (dipped && tr.isBuy && tr.q >= 0.3 && users.size >= 20 && tr.rq >= 6 && p <= peakP * 0.88) {
      return i;
    }
  }
  return -1;
});

// Signal 4: Large single sell flush mean reversion (a single sell >= 2 SOL on a coin with rq >= 8 and users >= 15)
evalSignal('Whale Flush Reversion: sell>=2 SOL, postRq>=8, users>=15', (m) => {
  const users = new Set();
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    users.add(tr.user);
    if (!tr.isBuy && tr.q >= 2.0 && tr.rq >= 8 && users.size >= 15 && tr.slot - m.createSlot >= 15) {
      return i;
    }
  }
  return -1;
});

// Signal 5: Creator dump flush (creator sells >= 1.5 SOL on active coin with users >= 15, postRq >= 5)
evalSignal('Creator Dump Reversion: creator sells>=1.5 SOL, postRq>=5, users>=15', (m) => {
  const users = new Set();
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    users.add(tr.user);
    if (!tr.isBuy && tr.user === m.creator && tr.q >= 1.5 && tr.rq >= 5 && users.size >= 15) {
      return i;
    }
  }
  return -1;
});

// Signal 6: High reserve late-stage breakout (rq >= 35, age >= 40, users >= 35, net buy last 15 slots >= 4 SOL)
evalSignal('Late Breakout: rq>=35, age>=40, users>=35, net15>=4', (m) => {
  const users = new Set();
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    users.add(tr.user);
    if (!tr.isBuy || tr.rq < 35 || tr.slot - m.createSlot < 40 || users.size < 35) continue;
    let net = 0;
    for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 15; j--) {
      net += m.trades[j].isBuy ? m.trades[j].q : -m.trades[j].q;
    }
    if (net >= 4) return i;
  }
  return -1;
});

// Signal 7: Multi-wallet rapid buy burst on young-mid coin (within 8 slots: >= 6 distinct buyers, buySol >= 4, sellSol <= 1, rq 6..40)
evalSignal('Multi-Wallet Burst: 8-slot >=6 uniq buyers, buy>=4, sell<=1, rq 6..40', (m) => {
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    if (!tr.isBuy || tr.rq < 6 || tr.rq > 40 || tr.slot - m.createSlot < 10) continue;
    const wBuyers = new Set();
    let bSol = 0, sSol = 0;
    for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 8; j--) {
      if (m.trades[j].isBuy) { bSol += m.trades[j].q; wBuyers.add(m.trades[j].user); }
      else sSol += m.trades[j].q;
    }
    if (wBuyers.size >= 6 && bSol >= 4 && sSol <= 1) return i;
  }
  return -1;
});

// Signal 8: Deep oversold bounce after massive crash (peakRq >= 12, now rq >= 3 and <= 40% of peakRq, users >= 20, sell just hit)
evalSignal('Deep Crash Reversion: peakRq>=12, rq<=0.45*peakRq, rq>=3, users>=20', (m) => {
  let peakRq = 0;
  const users = new Set();
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    users.add(tr.user);
    if (tr.rq > peakRq) peakRq = tr.rq;
    if (peakRq >= 12 && users.size >= 20 && tr.rq >= 3 && tr.rq <= peakRq * 0.45 && !tr.isBuy) {
      return i;
    }
  }
  return -1;
});
