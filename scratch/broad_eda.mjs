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
const ixCounts = new Map();
const tokProgCounts = new Map();
const depthCounts = new Map();
const hrCounts = new Map();
const uriDomains = new Map();

for (const e of events) {
  if (e.event === 'CreateEvent') {
    tokProgCounts.set(e.token_program, (tokProgCounts.get(e.token_program) || 0) + 1);
    depthCounts.set(e.depth, (depthCounts.get(e.depth) || 0) + 1);
    hrCounts.set(String(e.is_holder_reward), (hrCounts.get(String(e.is_holder_reward)) || 0) + 1);
    let dom = 'other';
    try { dom = new URL(e.uri).hostname; } catch {}
    uriDomains.set(dom, (uriDomains.get(dom) || 0) + 1);
    mints.set(e.mint, {
      mint: e.mint, creator: e.creator, createSlot: e.slot, createTime: e.block_time,
      initRt: Number(e.real_token_reserves), initVq: Number(e.virtual_quote_reserves), initVt: Number(e.virtual_token_reserves),
      tokenProgram: e.token_program, depth: e.depth, isHolderReward: e.is_holder_reward,
      uriDom: dom, name: e.name, symbol: e.symbol,
      trades: [], completed: false, completeSlot: null,
      half: (e.block_time - tMin) < dur / 2 ? 0 : 1,
    });
  } else if (e.event === 'TradeEvent') {
    ixCounts.set(e.ix_name, (ixCounts.get(e.ix_name) || 0) + 1);
    const m = mints.get(e.mint);
    if (!m) continue;
    m.trades.push({
      slot: e.slot, isBuy: e.is_buy,
      q: Number(e.quote_amount) / 1e9, t: Number(e.token_amount),
      rq: Number(e.real_quote_reserves) / 1e9, rt: Number(e.real_token_reserves),
      vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves),
      user: e.user, ix: e.ix_name, trackVol: e.track_volume,
    });
  } else if (e.event === 'CompleteEvent') {
    const m = mints.get(e.mint);
    if (m) { m.completed = true; m.completeSlot = e.slot; }
  }
}

console.log('ix_name:', Object.fromEntries(ixCounts));
console.log('token_program:', Object.fromEntries(tokProgCounts));
console.log('depth:', Object.fromEntries(depthCounts));
console.log('is_holder_reward:', Object.fromEntries(hrCounts));
console.log('top URI domains:', Object.fromEntries([...uriDomains.entries()].sort((a,b)=>b[1]-a[1]).slice(0, 12)));

// Check forward returns by CreateEvent attributes (buying at first trade with rq >= 1 SOL, after 2-slot latency!)
function checkCreateSplit(label, groupFn) {
  const groups = new Map();
  for (const m of mints.values()) {
    const idx = m.trades.findIndex(t => t.rq >= 1.5);
    if (idx === -1) continue;
    const fillSlot = m.trades[idx].slot + 2;
    if (m.completed && m.completeSlot <= fillSlot) continue;
    let eIdx = idx;
    while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
    const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
    const pAt = (s) => {
      let cur = m.trades[eIdx];
      for (let j = eIdx + 1; j < m.trades.length; j++) {
        if (m.trades[j].slot <= s) cur = m.trades[j]; else break;
      }
      return (cur.vq / cur.vt) / ep - 1;
    };
    const g = groupFn(m, m.trades[idx], idx);
    if (!groups.has(g)) groups.set(g, { r10: [], r50: [], r200: [], r1000: [], h0_200: [], h1_200: [] });
    const obj = groups.get(g);
    const r200 = pAt(fillSlot + 200);
    obj.r10.push(pAt(fillSlot + 10));
    obj.r50.push(pAt(fillSlot + 50));
    obj.r200.push(r200);
    obj.r1000.push(pAt(fillSlot + 1000));
    if (m.half === 0) obj.h0_200.push(r200); else obj.h1_200.push(r200);
  }
  const avg = a => a.length ? (100*a.reduce((x,y)=>x+y,0)/a.length).toFixed(2)+'%' : 'n/a';
  console.log(`\n--- ${label} ---`);
  for (const [k, v] of [...groups.entries()].sort((a,b)=>b[1].r200.length - a[1].r200.length)) {
    if (v.r200.length < 15) continue;
    console.log(`  ${String(k).padEnd(28)} n=${String(v.r200.length).padStart(4)} | +10:${avg(v.r10).padStart(7)} +50:${avg(v.r50).padStart(7)} +200:${avg(v.r200).padStart(7)} +1000:${avg(v.r1000).padStart(7)} | H0:${avg(v.h0_200).padStart(7)} H1:${avg(v.h1_200).padStart(7)}`);
  }
}

checkCreateSplit('By URI domain', m => m.uriDom);
checkCreateSplit('By depth', m => `depth=${m.depth}`);
checkCreateSplit('By first-trade-at-1.5SOL ix_name', (m, tr) => tr.ix);
checkCreateSplit('By slot-0 creator buy size', (m) => {
  let cr = 0;
  for (const t of m.trades) { if (t.slot === m.createSlot && t.user === m.creator && t.isBuy) cr += t.q; }
  if (cr === 0) return 'cr=0';
  if (cr < 0.5) return 'cr 0..0.5';
  if (cr < 2.0) return 'cr 0.5..2';
  if (cr < 5.0) return 'cr 2..5';
  return 'cr >= 5';
});
checkCreateSplit('By slot-0 total buy SOL', (m) => {
  let s0 = 0;
  for (const t of m.trades) { if (t.slot === m.createSlot && t.isBuy) s0 += t.q; }
  if (s0 < 1) return 's0 < 1';
  if (s0 < 3) return 's0 1..3';
  if (s0 < 8) return 's0 3..8';
  if (s0 < 20) return 's0 8..20';
  return 's0 >= 20';
});

// Check EVERY TradeEvent ix_name conditional forward return (on coins with rq >= 5)
console.log('\n--- TradeEvent forward return by ix_name & side (rq >= 5, sampled every 10 slots per mint) ---');
const byIx = new Map();
for (const m of mints.values()) {
  let lastS = -1e9;
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    if (tr.rq < 5 || tr.slot - lastS < 10) continue;
    const fillSlot = tr.slot + 2;
    if (m.completed && m.completeSlot <= fillSlot) continue;
    lastS = tr.slot;
    let eIdx = i;
    while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
    const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
    const pAt = (s) => {
      let cur = m.trades[eIdx];
      for (let j = eIdx + 1; j < m.trades.length; j++) {
        if (m.trades[j].slot <= s) cur = m.trades[j]; else break;
      }
      return (cur.vq / cur.vt) / ep - 1;
    };
    const key = `${tr.isBuy ? 'BUY' : 'SELL'}:${tr.ix}`;
    if (!byIx.has(key)) byIx.set(key, { r5: [], r20: [], r60: [], h0: [], h1: [] });
    const o = byIx.get(key);
    const r20 = pAt(fillSlot + 20);
    o.r5.push(pAt(fillSlot + 5)); o.r20.push(r20); o.r60.push(pAt(fillSlot + 60));
    if (m.half === 0) o.h0.push(r20); else o.h1.push(r20);
  }
}
const avg = a => a.length ? (100*a.reduce((x,y)=>x+y,0)/a.length).toFixed(2)+'%' : 'n/a';
for (const [k, v] of [...byIx.entries()].sort((a,b)=>b[1].r20.length - a[1].r20.length)) {
  if (v.r20.length < 30) continue;
  console.log(`  ${k.padEnd(28)} n=${String(v.r20.length).padStart(5)} | +5:${avg(v.r5).padStart(7)} +20:${avg(v.r20).padStart(7)} +60:${avg(v.r60).padStart(7)} | H0(+20):${avg(v.h0).padStart(7)} H1(+20):${avg(v.h1).padStart(7)}`);
}
