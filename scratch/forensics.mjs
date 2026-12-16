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
    });
  } else if (e.event === 'TradeEvent') {
    const m = mints.get(e.mint);
    if (!m) continue;
    m.trades.push({
      slot: e.slot, isBuy: e.is_buy,
      q: Number(e.quote_amount) / 1e9,
      t: Number(e.token_amount),
      rq: Number(e.real_quote_reserves) / 1e9,
      rt: Number(e.real_token_reserves),
      vq: Number(e.virtual_quote_reserves),
      vt: Number(e.virtual_token_reserves),
      user: e.user,
    });
  } else if (e.event === 'CompleteEvent') {
    const m = mints.get(e.mint);
    if (m) { m.completed = true; m.completeSlot = e.slot; }
  }
}

// 1. Study repeat wallets: compute each wallet's realized PnL AND post-buy forward return on H0 vs H1!
const walletH0 = new Map(); // user -> { buys, solBought, solSold, fwd30Sum, fwd100Sum, mints: Set }
const walletH1 = new Map();

for (const m of mints.values()) {
  const half = (m.createTime - tMin) < dur / 2 ? 0 : 1;
  const map = half === 0 ? walletH0 : walletH1;
  const userFlow = new Map();
  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    let st = map.get(tr.user);
    if (!st) { st = { buys: 0, sells: 0, buySol: 0, sellSol: 0, f10: 0, f30: 0, f100: 0, fCnt: 0, mints: new Set() }; map.set(tr.user, st); }
    st.mints.add(m.mint);
    if (tr.isBuy) {
      st.buys++; st.buySol += tr.q;
      // Forward return if we copy-buy 2 slots AFTER this wallet buys (when rq >= 2)
      if (tr.rq >= 2 && !(m.completed && m.completeSlot <= tr.slot + 2)) {
        let eIdx = i;
        while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= tr.slot + 2) eIdx++;
        const ep = m.trades[eIdx].vq / m.trades[eIdx].vt;
        const pAt = (s) => {
          let cur = m.trades[eIdx];
          for (let j = eIdx + 1; j < m.trades.length; j++) {
            if (m.trades[j].slot <= s) cur = m.trades[j]; else break;
          }
          return (cur.vq / cur.vt) / ep - 1;
        };
        st.f10 += pAt(tr.slot + 12);
        st.f30 += pAt(tr.slot + 32);
        st.f100 += pAt(tr.slot + 102);
        st.fCnt++;
      }
    } else {
      st.sells++; st.sellSol += tr.q;
    }
  }
}

// Check correlation between H0 wallet performance and H1 copy-buy forward return!
const goodH0 = [];
const badH0 = [];
for (const [u, s0] of walletH0) {
  const s1 = walletH1.get(u);
  if (!s1 || s0.mints.size < 4 || s0.fCnt < 4) continue;
  const avg0 = s0.f30 / s0.fCnt;
  const avg1_10 = s1.fCnt ? s1.f10 / s1.fCnt : 0;
  const avg1_30 = s1.fCnt ? s1.f30 / s1.fCnt : 0;
  const avg1_100 = s1.fCnt ? s1.f100 / s1.fCnt : 0;
  const pnl0 = s0.sellSol - s0.buySol;
  if (avg0 > 0.03) goodH0.push({ u, m0: s0.mints.size, m1: s1.mints.size, fCnt1: s1.fCnt, avg0, avg1_10, avg1_30, avg1_100, pnl0 });
  if (avg0 < -0.05) badH0.push({ u, m0: s0.mints.size, m1: s1.mints.size, fCnt1: s1.fCnt, avg0, avg1_10, avg1_30, avg1_100, pnl0 });
}
const wavg = (arr, k) => {
  const num = arr.reduce((a,x) => a + x[k]*x.fCnt1, 0);
  const den = arr.reduce((a,x) => a + x.fCnt1, 0);
  return den ? (100*num/den).toFixed(2)+'%' : 'n/a';
};
console.log(`=== Repeat Wallet Persistence (H0 -> H1) ===`);
console.log(`H0 positive-fwd wallets (>=4 mints, avg0>+3%): count=${goodH0.length}, H1 events=${goodH0.reduce((a,x)=>a+x.fCnt1,0)} | H1 +10s:${wavg(goodH0,'avg1_10')} +30s:${wavg(goodH0,'avg1_30')} +100s:${wavg(goodH0,'avg1_100')}`);
console.log(`H0 negative-fwd wallets (>=4 mints, avg0<-5%): count=${badH0.length}, H1 events=${badH0.reduce((a,x)=>a+x.fCnt1,0)} | H1 +10s:${wavg(badH0,'avg1_10')} +30s:${wavg(badH0,'avg1_30')} +100s:${wavg(badH0,'avg1_100')}`);

// Also check by H0 realized cash PnL (sellSol - buySol > 0 vs < 0)
const profH0 = [], lossH0 = [];
for (const [u, s0] of walletH0) {
  const s1 = walletH1.get(u);
  if (!s1 || s0.mints.size < 4 || s1.fCnt < 1) continue;
  const pnl0 = s0.sellSol - s0.buySol;
  const rec = { fCnt1: s1.fCnt, avg1_10: s1.f10/s1.fCnt, avg1_30: s1.f30/s1.fCnt, avg1_100: s1.f100/s1.fCnt };
  if (pnl0 > 1.0) profH0.push(rec);
  else if (pnl0 < -1.0) lossH0.push(rec);
}
console.log(`H0 profitable wallets (pnl>1 SOL, >=4 mints): count=${profH0.length}, H1 events=${profH0.reduce((a,x)=>a+x.fCnt1,0)} | H1 +10s:${wavg(profH0,'avg1_10')} +30s:${wavg(profH0,'avg1_30')} +100s:${wavg(profH0,'avg1_100')}`);
console.log(`H0 losing wallets     (pnl<-1 SOL,>=4 mints): count=${lossH0.length}, H1 events=${lossH0.reduce((a,x)=>a+x.fCnt1,0)} | H1 +10s:${wavg(lossH0,'avg1_10')} +30s:${wavg(lossH0,'avg1_30')} +100s:${wavg(lossH0,'avg1_100')}`);

// 2. Check ALL big rallies in the dataset: coins that went from rq=X to >= 2*X (or price +50% after 2-slot latency)
console.log('\n=== Inspecting the 7 organic completed coins + top 15 biggest rallies after rq>=5 ===');
const rallies = [];
for (const m of mints.values()) {
  const first5 = m.trades.findIndex(t => t.rq >= 5);
  if (first5 === -1) continue;
  const p5 = m.trades[first5].vq / m.trades[first5].vt;
  let maxP = p5, maxRq = 5, maxIdx = first5;
  for (let j = first5 + 1; j < m.trades.length; j++) {
    const p = m.trades[j].vq / m.trades[j].vt;
    if (p > maxP) { maxP = p; maxRq = m.trades[j].rq; maxIdx = j; }
  }
  const mult = maxP / p5;
  if (mult >= 2.0) {
    const durToPeak = m.trades[maxIdx].slot - m.trades[first5].slot;
    const usersAt5 = new Set(m.trades.slice(0, first5 + 1).map(t => t.user)).size;
    const ageAt5 = m.trades[first5].slot - m.createSlot;
    const sl = Math.min(3, Math.floor((m.createTime - tMin) / (dur / 4)));
    rallies.push({ mint: m.mint, sl, completed: m.completed, mult, maxRq, durToPeak, usersAt5, ageAt5, trades: m.trades.length });
  }
}
rallies.sort((a,b) => b.mult - a.mult);
console.log(`Total coins with >=2x price move after hitting 5 SOL: ${rallies.length} (by slice: ${[0,1,2,3].map(s=>rallies.filter(r=>r.sl===s).length).join(', ')})`);
for (const r of rallies.slice(0, 20)) {
  console.log(`  S${r.sl} ${r.mint.slice(0,8)} mult=${r.mult.toFixed(2)}x maxRq=${r.maxRq.toFixed(1).padStart(5)} durToPeak=${String(r.durToPeak).padStart(6)} age@5=${String(r.ageAt5).padStart(5)} users@5=${String(r.usersAt5).padStart(3)} trades=${String(r.trades).padStart(4)} comp=${r.completed}`);
}

// 3. Check ULTRA-SHORT-TERM mean reversion vs momentum (horizon +3, +5, +8, +15 slots) after big single trades!
console.log('\n=== Short-horizon (+3, +5, +10, +25, +60 slots) after large single trades (postRq >= 10) ===');
function tradeShock(label, pred) {
  const h = { s3: [], s5: [], s10: [], s25: [], s60: [] };
  const h0 = [], h1 = [];
  for (const m of mints.values()) {
    const half = (m.createTime - tMin) < dur / 2 ? 0 : 1;
    let lastS = -1e9;
    for (let i = 0; i < m.trades.length; i++) {
      const tr = m.trades[i];
      if (tr.slot - lastS < 15) continue;
      if (!pred(m, tr, i)) continue;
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
      const r3 = pAt(fillSlot + 3), r5 = pAt(fillSlot + 5), r10 = pAt(fillSlot + 10), r25 = pAt(fillSlot + 25), r60 = pAt(fillSlot + 60);
      h.s3.push(r3); h.s5.push(r5); h.s10.push(r10); h.s25.push(r25); h.s60.push(r60);
      if (half === 0) h0.push(r25); else h1.push(r25);
    }
  }
  const avg = a => a.length ? (100*a.reduce((x,y)=>x+y,0)/a.length).toFixed(2)+'%' : 'n/a';
  const gt3 = a => a.length ? (100*a.filter(x=>x>0.03).length/a.length).toFixed(0)+'%' : 'n/a';
  console.log(`${label.padEnd(48)} n=${String(h.s25.length).padStart(4)} | +3:${avg(h.s3).padStart(6)} +5:${avg(h.s5).padStart(6)} +10:${avg(h.s10).padStart(6)} +25:${avg(h.s25).padStart(6)} +60:${avg(h.s60).padStart(6)} | >3%@25:${gt3(h.s25)} | H0:${avg(h0)} H1:${avg(h1)}`);
}

tradeShock('Single SELL >= 3 SOL, postRq>=10, age>=20', (m, tr) => !tr.isBuy && tr.q >= 3 && tr.rq >= 10 && tr.slot - m.createSlot >= 20);
tradeShock('Single SELL >= 5 SOL, postRq>=10, age>=20', (m, tr) => !tr.isBuy && tr.q >= 5 && tr.rq >= 10 && tr.slot - m.createSlot >= 20);
tradeShock('Single SELL >= 5 SOL, postRq>=20, age>=50', (m, tr) => !tr.isBuy && tr.q >= 5 && tr.rq >= 20 && tr.slot - m.createSlot >= 50);
tradeShock('Single SELL >= 8 SOL, postRq>=15, age>=20', (m, tr) => !tr.isBuy && tr.q >= 8 && tr.rq >= 15 && tr.slot - m.createSlot >= 20);
tradeShock('Single SELL >= 30% of preRq, postRq>=5, age>=30', (m, tr) => !tr.isBuy && tr.q / (tr.rq + tr.q) >= 0.30 && tr.rq >= 5 && tr.slot - m.createSlot >= 30);
tradeShock('Single BUY >= 3 SOL, postRq>=15, age>=30', (m, tr) => tr.isBuy && tr.q >= 3 && tr.rq >= 15 && tr.slot - m.createSlot >= 30);
tradeShock('Single BUY >= 5 SOL, postRq>=15, age>=30', (m, tr) => tr.isBuy && tr.q >= 5 && tr.rq >= 15 && tr.slot - m.createSlot >= 30);
tradeShock('Single BUY >= 8 SOL, postRq>=20, age>=20', (m, tr) => tr.isBuy && tr.q >= 8 && tr.rq >= 20 && tr.slot - m.createSlot >= 20);
tradeShock('Cluster SELL >= 8 SOL in 5s, postRq>=15, age>=50', (m, tr, i) => {
  if (tr.isBuy || tr.rq < 15 || tr.slot - m.createSlot < 50) return false;
  let s = 0;
  for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 5; j--) if (!m.trades[j].isBuy) s += m.trades[j].q;
  return s >= 8;
});
tradeShock('Cluster SELL >= 12 SOL in 5s, postRq>=15, age>=50', (m, tr, i) => {
  if (tr.isBuy || tr.rq < 15 || tr.slot - m.createSlot < 50) return false;
  let s = 0;
  for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 5; j--) if (!m.trades[j].isBuy) s += m.trades[j].q;
  return s >= 12;
});
tradeShock('Cluster BUY >= 8 SOL in 5s, postRq>=20, age>=50', (m, tr, i) => {
  if (!tr.isBuy || tr.rq < 20 || tr.slot - m.createSlot < 50) return false;
  let b = 0;
  for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 5; j--) if (m.trades[j].isBuy) b += m.trades[j].q;
  return b >= 8;
});
