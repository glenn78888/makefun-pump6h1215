import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';

const datasetDir = path.resolve('kit/dataset');
const manifest = JSON.parse(fs.readFileSync(path.join(datasetDir, 'manifest.json'), 'utf8'));
const excluded = new Set((manifest.excluded_mints || []).map(x => typeof x === 'string' ? x : x.mint));

const events = [];
for (const f of manifest.files) {
  const buf = zlib.gunzipSync(fs.readFileSync(path.join(datasetDir, f.path)));
  const lines = buf.toString('utf8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    const ev = JSON.parse(line);
    if (excluded.has(ev.mint)) continue;
    events.push(ev);
  }
}

console.log(`Total events: ${events.length}`);
const creates = new Map();
const mintStats = new Map();
let tradeCount = 0;
let completeCount = 0;
const feePairs = new Map();

for (const e of events) {
  if (e.event === 'CreateEvent') {
    creates.set(e.mint, e);
    mintStats.set(e.mint, {
      mint: e.mint,
      creator: e.creator,
      createSlot: e.slot,
      createTime: e.block_time,
      trades: 0,
      buys: 0,
      sells: 0,
      buySol: 0n,
      sellSol: 0n,
      maxRq: 0n,
      lastRq: 0n,
      lastSlot: e.slot,
      completed: false,
      completeSlot: null,
      uniqueUsers: new Set(),
      creatorBuys: 0,
      creatorBuySol: 0n,
      creatorSold: false,
      creatorSellSlot: null,
      maxPriceRatio: 1.0,
      initVq: BigInt(e.virtual_quote_reserves),
      initVt: BigInt(e.virtual_token_reserves),
      tradeSeq: [],
    });
  } else if (e.event === 'TradeEvent') {
    tradeCount++;
    const fp = `${e.fee_basis_points}/${e.creator_fee_basis_points}`;
    feePairs.set(fp, (feePairs.get(fp) || 0) + 1);
    const st = mintStats.get(e.mint);
    if (!st) continue;
    const q = BigInt(e.quote_amount);
    const rq = BigInt(e.real_quote_reserves);
    const vq = BigInt(e.virtual_quote_reserves);
    const vt = BigInt(e.virtual_token_reserves);
    st.trades++;
    if (e.is_buy) { st.buys++; st.buySol += q; } else { st.sells++; st.sellSol += q; }
    if (rq > st.maxRq) st.maxRq = rq;
    st.lastRq = rq;
    st.lastSlot = e.slot;
    st.uniqueUsers.add(e.user);
    if (e.user === st.creator) {
      if (e.is_buy) { st.creatorBuys++; st.creatorBuySol += q; }
      else if (!st.creatorSold) { st.creatorSold = true; st.creatorSellSlot = e.slot; }
    }
    const priceRatio = (Number(vq) / Number(vt)) / (Number(st.initVq) / Number(st.initVt));
    if (priceRatio > st.maxPriceRatio) st.maxPriceRatio = priceRatio;
    st.tradeSeq.push({ slot: e.slot, isBuy: e.is_buy, q: Number(q) / 1e9, rq: Number(rq) / 1e9, vq: Number(vq) / 1e9, vt: Number(vt), user: e.user, isCreator: e.user === st.creator });
  } else if (e.event === 'CompleteEvent') {
    completeCount++;
    const st = mintStats.get(e.mint);
    if (st) { st.completed = true; st.completeSlot = e.slot; }
  }
}

console.log(`Creates: ${creates.size}, Trades: ${tradeCount}, Completes: ${completeCount}`);
console.log('Fee pairs (protocol/creator):', Object.fromEntries([...feePairs.entries()].sort((a,b) => b[1]-a[1]).slice(0, 10)));

const allMints = [...mintStats.values()];
const buckets = [0, 1, 2, 5, 10, 20, 35, 50, 70, 85];
console.log('\nMax real_quote_reserves (SOL) distribution:');
for (const b of buckets) {
  const n = allMints.filter(m => Number(m.maxRq) / 1e9 >= b).length;
  const comp = allMints.filter(m => Number(m.maxRq) / 1e9 >= b && m.completed).length;
  console.log(`  >= ${String(b).padStart(2)} SOL: ${String(n).padStart(4)} mints (${comp} completed, ${n ? (100*comp/n).toFixed(1) : '0.0'}%)`);
}

// Check 4 x 6h time slices
const tMin = manifest.window.first_block_time;
const tMax = manifest.window.last_block_time;
const dur = tMax - tMin;
console.log(`\nWindow duration: ${(dur/3600).toFixed(2)} hours, slots: ${manifest.window.start_slot}..${manifest.window.end_slot} (${manifest.window.end_slot - manifest.window.start_slot} slots)`);
for (let q = 0; q < 4; q++) {
  const lo = tMin + q * (dur / 4);
  const hi = tMin + (q + 1) * (dur / 4);
  const ms = allMints.filter(m => m.createTime >= lo && m.createTime < hi);
  const gt5 = ms.filter(m => Number(m.maxRq)/1e9 >= 5).length;
  const gt10 = ms.filter(m => Number(m.maxRq)/1e9 >= 10).length;
  const gt20 = ms.filter(m => Number(m.maxRq)/1e9 >= 20).length;
  const comp = ms.filter(m => m.completed).length;
  console.log(`  6h slice ${q}: ${ms.length} mints, >=5 SOL: ${gt5}, >=10 SOL: ${gt10}, >=20 SOL: ${gt20}, completed: ${comp}`);
}

// Analyze forward returns from crossing various rq thresholds (accounting for 2-slot latency!)
console.log('\n--- Conditional forward price return after reaching rq threshold (with 2-slot entry latency) ---');
for (const thr of [3, 5, 8, 12, 18, 25, 35, 50]) {
  const rets = { s10: [], s30: [], s100: [], s300: [], maxAfter: [], final: [] };
  let count = 0;
  let compCount = 0;
  for (const m of allMints) {
    const idx = m.tradeSeq.findIndex(t => t.rq >= thr && t.isBuy);
    if (idx === -1) continue;
    const decSlot = m.tradeSeq[idx].slot;
    const fillSlot = decSlot + 2;
    // Price at fillSlot (last trade <= fillSlot)
    let entryTrade = m.tradeSeq[idx];
    for (let j = idx; j < m.tradeSeq.length; j++) {
      if (m.tradeSeq[j].slot <= fillSlot) entryTrade = m.tradeSeq[j];
      else break;
    }
    const entryP = entryTrade.vq / entryTrade.vt;
    if (m.completed && m.completeSlot <= fillSlot) continue;
    count++;
    if (m.completed) compCount++;

    const priceAt = (targetSlot) => {
      let tr = entryTrade;
      for (let j = idx; j < m.tradeSeq.length; j++) {
        if (m.tradeSeq[j].slot <= targetSlot) tr = m.tradeSeq[j];
        else break;
      }
      return (tr.vq / tr.vt) / entryP - 1;
    };
    let maxP = 0;
    for (let j = idx; j < m.tradeSeq.length; j++) {
      if (m.tradeSeq[j].slot > fillSlot) {
        const r = (m.tradeSeq[j].vq / m.tradeSeq[j].vt) / entryP - 1;
        if (r > maxP) maxP = r;
      }
    }
    rets.s10.push(priceAt(fillSlot + 10));
    rets.s30.push(priceAt(fillSlot + 30));
    rets.s100.push(priceAt(fillSlot + 100));
    rets.s300.push(priceAt(fillSlot + 300));
    rets.maxAfter.push(maxP);
    const lastTr = m.tradeSeq[m.tradeSeq.length - 1];
    rets.final.push((lastTr.vq / lastTr.vt) / entryP - 1);
  }
  const avg = arr => arr.length ? (100 * arr.reduce((a,b)=>a+b,0) / arr.length).toFixed(2) + '%' : 'n/a';
  const med = arr => { if (!arr.length) return 'n/a'; const s = [...arr].sort((a,b)=>a-b); return (100 * s[s.length>>1]).toFixed(2) + '%'; };
  console.log(`  rq>=${String(thr).padStart(2)} (n=${String(count).padStart(3)}, comp=${compCount}): +10s avg=${avg(rets.s10)} med=${med(rets.s10)} | +30s avg=${avg(rets.s30)} med=${med(rets.s30)} | +100s avg=${avg(rets.s100)} med=${med(rets.s100)} | +300s avg=${avg(rets.s300)} | final avg=${avg(rets.final)} | maxAfter med=${med(rets.maxAfter)}`);
}
