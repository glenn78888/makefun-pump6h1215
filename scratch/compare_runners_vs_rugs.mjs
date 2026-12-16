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
      initRt: Number(e.real_token_reserves), name: e.name, symbol: e.symbol, uri: e.uri,
      trades: [], completed: false, completeSlot: null,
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

// Compare all coins at the moment they FIRST cross rq >= 12 SOL (with age >= 5 slots, not instant bundle)
const rows = [];
for (const m of mints.values()) {
  const bal = new Map();
  const snipers = new Set();
  const buyers = new Set(), sellers = new Set();
  let buyVol = 0, sellVol = 0, buys = 0, sells = 0;
  let crossIdx = -1;
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    const age = tr.slot - m.createSlot;
    const prev = bal.get(tr.user) || 0;
    const next = tr.isBuy ? prev + tr.t : Math.max(0, prev - tr.t);
    if (next > 1) bal.set(tr.user, next); else bal.delete(tr.user);
    if (age <= 2 && tr.isBuy) snipers.add(tr.user);
    if (tr.isBuy) { buyers.add(tr.user); buyVol += tr.q; buys++; }
    else { sellers.add(tr.user); sellVol += tr.q; sells++; }

    if (tr.rq >= 12 && age >= 5) {
      crossIdx = i;
      break;
    }
  }
  if (crossIdx === -1) continue;
  const tr = m.trades[crossIdx];
  const fillSlot = tr.slot + 2;
  if (m.completed && m.completeSlot <= fillSlot) continue;

  let eIdx = crossIdx;
  while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
  const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
  let maxAfterP = ep, maxAfterRq = m.trades[eIdx].rq;
  for (let j = eIdx + 1; j < m.trades.length; j++) {
    const p = m.trades[j].vq / m.trades[j].vt;
    if (p > maxAfterP) maxAfterP = p;
    if (m.trades[j].rq > maxAfterRq) maxAfterRq = m.trades[j].rq;
  }
  const lastP = m.trades[m.trades.length - 1].vq / m.trades[m.trades.length - 1].vt;

  const heldTotal = Math.max(1, m.initRt - tr.rt);
  let sniperHeld = 0;
  for (const sw of snipers) sniperHeld += (bal.get(sw) || 0);
  const bals = [...bal.values()].sort((a,b) => b - a);
  const top1 = (bals[0] || 0) / heldTotal;
  const top3 = ((bals[0]||0)+(bals[1]||0)+(bals[2]||0)) / heldTotal;
  const top5 = bals.slice(0,5).reduce((a,b)=>a+b,0) / heldTotal;
  let sumSq = 0;
  for (const v of bals) sumSq += (v / heldTotal) ** 2;
  const effH = sumSq > 0 ? 1 / sumSq : 0;
  const creatorSh = (bal.get(m.creator) || 0) / heldTotal;
  const avgBuySize = buyVol / Math.max(1, buys);
  const sellRatio = sellVol / Math.max(0.01, buyVol);
  const age = tr.slot - m.createSlot;
  const tradeRate = (buys + sells) / Math.max(1, age);
  const uriType = m.uri.includes('ipfs') ? 'ipfs' : m.uri.includes('arweave') ? 'arweave' : 'other';

  rows.push({
    mint: m.mint, age, trades: buys + sells, buys, sells, buyers: buyers.size, holders: bals.length, effH,
    top1, top3, top5, sniperSh: sniperHeld / heldTotal, creatorSh, avgBuySize, sellRatio, tradeRate,
    rq: tr.rq, maxAfterMult: maxAfterP / ep, maxAfterRq, finalRet: lastP / ep - 1, uriType,
  });
}

const winners = rows.filter(r => r.maxAfterMult >= 1.5);
const losers = rows.filter(r => r.maxAfterMult < 1.15);
const avgOf = (arr, k) => (arr.reduce((a,x)=>a+x[k],0) / Math.max(1, arr.length)).toFixed(3);
const medOf = (arr, k) => { const s = arr.map(x=>x[k]).sort((a,b)=>a-b); return s.length ? s[s.length>>1].toFixed(3) : 'n/a'; };

console.log(`Coins crossing 12 SOL (age>=5): total=${rows.length}, winners(>=1.5x)=${winners.length}, losers(<1.15x)=${losers.length}`);
for (const k of ['age','trades','buyers','holders','effH','top1','top3','top5','sniperSh','creatorSh','avgBuySize','sellRatio','tradeRate']) {
  console.log(`  ${k.padEnd(12)} | WIN avg=${avgOf(winners,k).padStart(8)} med=${medOf(winners,k).padStart(8)} | LOSE avg=${avgOf(losers,k).padStart(8)} med=${medOf(losers,k).padStart(8)}`);
}

// Now check: what about VERY EARLY sniping (age 0..4 slots) vs waiting?
console.log('\n=== Age-bucketed returns at first crossing of rq >= 5 SOL ===');
const byAge = [[0,0],[1,3],[4,15],[16,60],[61,300],[301,100000]];
for (const [lo, hi] of byAge) {
  const rets = [];
  let bigWins = 0;
  for (const m of mints.values()) {
    const idx = m.trades.findIndex(t => t.rq >= 5 && t.isBuy);
    if (idx === -1) continue;
    const age = m.trades[idx].slot - m.createSlot;
    if (age < lo || age > hi) continue;
    const fillSlot = m.trades[idx].slot + 2;
    if (m.completed && m.completeSlot <= fillSlot) continue;
    let eIdx = idx;
    while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
    const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
    let p60 = ep, maxP = ep;
    for (let j = eIdx + 1; j < m.trades.length; j++) {
      const p = m.trades[j].vq / m.trades[j].vt;
      if (m.trades[j].slot <= fillSlot + 60) p60 = p;
      if (p > maxP) maxP = p;
    }
    rets.push({ r60: p60/ep - 1, maxM: maxP/ep });
    if (maxP/ep >= 2.0) bigWins++;
  }
  const avg60 = rets.length ? (100*rets.reduce((a,x)=>a+x.r60,0)/rets.length).toFixed(2)+'%' : 'n/a';
  const avgMax = rets.length ? (rets.reduce((a,x)=>a+x.maxM,0)/rets.length).toFixed(2)+'x' : 'n/a';
  console.log(`  age ${String(lo).padStart(3)}..${String(hi).padStart(6)}: n=${String(rets.length).padStart(3)}, avg(+60s)=${avg60.padStart(7)}, avgMax=${avgMax.padStart(6)}, >=2x=${bigWins} (${rets.length?(100*bigWins/rets.length).toFixed(1):0}%)`);
}
