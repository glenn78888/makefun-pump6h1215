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

// Check wallet repetition across mints
const walletMints = new Map();
for (const m of mints.values()) {
  const seen = new Set();
  for (const tr of m.trades) {
    if (!seen.has(tr.user)) {
      seen.add(tr.user);
      walletMints.set(tr.user, (walletMints.get(tr.user) || 0) + 1);
    }
  }
}
let w1=0, w2=0, w5=0, w20=0, w50=0;
for (const c of walletMints.values()) {
  if (c >= 1) w1++;
  if (c >= 2) w2++;
  if (c >= 5) w5++;
  if (c >= 20) w20++;
  if (c >= 50) w50++;
}
console.log(`Unique wallets: ${w1}, >=2 mints: ${w2}, >=5 mints: ${w5}, >=20 mints: ${w20}, >=50 mints: ${w50}`);

// Build rich causal snapshots at candidate decision points (e.g. whenever a buy happens on a coin with rq >= 8, sampled at most once per 20 slots per mint)
const samples = [];
for (const m of mints.values()) {
  if (m.trades.length < 5) continue;
  const bal = new Map(); // user -> token balance
  const sniperWallets = new Set();
  let creatorPeakBal = 0;
  let peakRq = 0;
  let peakPrice = 0;
  let hadPullback = false;
  let minRqAfterPeak = Infinity;
  let lastSampleSlot = -1e9;
  const allBuyers = new Set();
  const allSellers = new Set();
  let totalBuyVol = 0, totalSellVol = 0;
  let buyCount = 0, sellCount = 0;

  for (let i = 0; i < m.trades.length; i++) {
    const tr = m.trades[i];
    const age = tr.slot - m.createSlot;
    const prevBal = bal.get(tr.user) || 0;
    const newBal = tr.isBuy ? prevBal + tr.t : Math.max(0, prevBal - tr.t);
    if (newBal > 1) bal.set(tr.user, newBal); else bal.delete(tr.user);
    if (age <= 2 && tr.isBuy) sniperWallets.add(tr.user);
    if (tr.user === m.creator && newBal > creatorPeakBal) creatorPeakBal = newBal;

    if (tr.isBuy) { allBuyers.add(tr.user); totalBuyVol += tr.q; buyCount++; }
    else { allSellers.add(tr.user); totalSellVol += tr.q; sellCount++; }

    const price = tr.vq / tr.vt;
    if (tr.rq > peakRq) { peakRq = tr.rq; minRqAfterPeak = tr.rq; }
    else if (tr.rq < minRqAfterPeak) { minRqAfterPeak = tr.rq; }
    if (peakRq >= 5 && minRqAfterPeak <= peakRq * 0.7) hadPullback = true;
    const isNewPriceHigh = price >= peakPrice * 0.995;
    if (price > peakPrice) peakPrice = price;

    // Sample when rq >= 6 and slot gap >= 25
    if (tr.rq >= 6 && tr.slot - lastSampleSlot >= 25) {
      const fillSlot = tr.slot + 2;
      if (m.completed && m.completeSlot <= fillSlot) continue;
      lastSampleSlot = tr.slot;

      // Compute causal holder stats
      const heldTotal = Math.max(1, m.initRt - tr.rt);
      let top1 = 0, top3 = 0, top5 = 0, sumSq = 0;
      let sniperHeld = 0;
      const bals = [...bal.values()].sort((a,b) => b - a);
      for (let k = 0; k < bals.length; k++) {
        const sh = bals[k] / heldTotal;
        sumSq += sh * sh;
        if (k === 0) top1 = sh;
        if (k < 3) top3 += sh;
        if (k < 5) top5 += sh;
      }
      for (const sw of sniperWallets) sniperHeld += (bal.get(sw) || 0);
      const sniperHeldShare = sniperHeld / heldTotal;
      const creatorBal = bal.get(m.creator) || 0;
      const creatorShare = creatorBal / heldTotal;
      const creatorExited = creatorPeakBal > 0 && creatorBal < creatorPeakBal * 0.1;
      const holders = bals.length;
      const effHolders = sumSq > 0 ? 1 / sumSq : 0;

      // Recent 15-slot flow
      let net15 = 0, buy15 = 0, sell15 = 0, bCnt15 = 0, sCnt15 = 0;
      const u15 = new Set();
      for (let j = i; j >= 0 && tr.slot - m.trades[j].slot <= 15; j--) {
        const tj = m.trades[j];
        u15.add(tj.user);
        if (tj.isBuy) { net15 += tj.q; buy15 += tj.q; bCnt15++; }
        else { net15 -= tj.q; sell15 += tj.q; sCnt15++; }
      }

      // Entry at fillSlot
      let eIdx = i;
      while (eIdx + 1 < m.trades.length && m.trades[eIdx + 1].slot <= fillSlot) eIdx++;
      const entryTr = m.trades[eIdx];
      const entryP = entryTr.vq / entryTr.vt;

      const pAt = (targetSlot) => {
        let cur = entryTr;
        for (let j = eIdx + 1; j < m.trades.length; j++) {
          if (m.trades[j].slot <= targetSlot) cur = m.trades[j];
          else break;
        }
        return (cur.vq / cur.vt) / entryP - 1;
      };
      const slice = Math.min(3, Math.floor((m.createTime - tMin) / (dur / 4)));
      samples.push({
        mint: m.mint, slice, half: slice < 2 ? 0 : 1,
        isBuy: tr.isBuy, age, rq: tr.rq, peakRq,
        drawdownFromPeak: 1 - tr.rq / Math.max(0.01, peakRq),
        hadPullback, isNewPriceHigh,
        holders, effHolders, top1, top3, top5,
        sniperHeldShare, creatorShare, creatorExited,
        buySellRatio: totalBuyVol / Math.max(0.01, totalSellVol),
        turnover: (totalBuyVol + totalSellVol) / Math.max(1, tr.rq),
        net15, buy15, sell15, bCnt15, sCnt15, u15: u15.size,
        r20: pAt(fillSlot + 20),
        r60: pAt(fillSlot + 60),
        r150: pAt(fillSlot + 150),
        r300: pAt(fillSlot + 300),
      });
    }
  }
}

console.log(`\nTotal decision-point samples: ${samples.length}`);

function reportFilter(label, pred) {
  const sub = samples.filter(pred);
  const h0 = sub.filter(s => s.half === 0);
  const h1 = sub.filter(s => s.half === 1);
  const uniqMints = new Set(sub.map(s => s.mint)).size;
  const avg = (arr, k) => arr.length ? (100 * arr.reduce((a,x)=>a+x[k],0)/arr.length).toFixed(2)+'%' : 'n/a';
  const med = (arr, k) => { if (!arr.length) return 'n/a'; const v = arr.map(x=>x[k]).sort((a,b)=>a-b); return (100*v[v.length>>1]).toFixed(2)+'%'; };
  console.log(`${label.padEnd(48)} n=${String(sub.length).padStart(4)} (mints=${String(uniqMints).padStart(3)}) | +20:${avg(sub,'r20').padStart(7)} +60:${avg(sub,'r60').padStart(7)} +150:${avg(sub,'r150').padStart(7)} +300:${avg(sub,'r300').padStart(7)} | H0(+150):${avg(h0,'r150').padStart(7)} H1(+150):${avg(h1,'r150').padStart(7)} | med150:${med(sub,'r150')}`);
}

reportFilter('ALL samples (rq>=6)', () => true);
reportFilter('rq >= 20', s => s.rq >= 20);
reportFilter('rq >= 35', s => s.rq >= 35);
reportFilter('rq >= 50', s => s.rq >= 50);
reportFilter('age >= 100', s => s.age >= 100);
reportFilter('age >= 300', s => s.age >= 300);
reportFilter('age >= 1000', s => s.age >= 1000);
reportFilter('age < 30 (very young)', s => s.age < 30);
reportFilter('sniperHeldShare < 0.05', s => s.sniperHeldShare < 0.05);
reportFilter('sniperHeldShare < 0.15', s => s.sniperHeldShare < 0.15);
reportFilter('sniperHeldShare >= 0.40 (heavy snipers)', s => s.sniperHeldShare >= 0.40);
reportFilter('creatorExited (creator sold >=90%)', s => s.creatorExited);
reportFilter('creatorShare == 0', s => s.creatorShare === 0);
reportFilter('creatorShare >= 0.10', s => s.creatorShare >= 0.10);
reportFilter('top3 < 0.25 (decentralized)', s => s.top3 < 0.25);
reportFilter('top3 < 0.35', s => s.top3 < 0.35);
reportFilter('top3 >= 0.50 (concentrated)', s => s.top3 >= 0.50);
reportFilter('effHolders >= 20', s => s.effHolders >= 20);
reportFilter('effHolders >= 35', s => s.effHolders >= 35);
reportFilter('effHolders >= 50', s => s.effHolders >= 50);
reportFilter('holders >= 50', s => s.holders >= 50);
reportFilter('holders >= 100', s => s.holders >= 100);
reportFilter('turnover >= 5', s => s.turnover >= 5);
reportFilter('turnover >= 10', s => s.turnover >= 10);
reportFilter('hadPullback && isNewPriceHigh (2nd wave)', s => s.hadPullback && s.isNewPriceHigh);
reportFilter('hadPullback && isNewPriceHigh && rq>=15', s => s.hadPullback && s.isNewPriceHigh && s.rq >= 15);
reportFilter('effHolders>=25 && sniperHeld<0.15', s => s.effHolders >= 25 && s.sniperHeldShare < 0.15);
reportFilter('effHolders>=25 && sniperHeld<0.15 && net15>2', s => s.effHolders >= 25 && s.sniperHeldShare < 0.15 && s.net15 > 2);
reportFilter('effHolders>=25 && sniperHeld<0.15 && rq>=15', s => s.effHolders >= 25 && s.sniperHeldShare < 0.15 && s.rq >= 15);
reportFilter('effHolders>=25 && top3<0.30 && rq>=15', s => s.effHolders >= 25 && s.top3 < 0.30 && s.rq >= 15);
reportFilter('effHolders>=35 && top3<0.25 && net15>0', s => s.effHolders >= 35 && s.top3 < 0.25 && s.net15 > 0);
reportFilter('effHolders>=35 && drawdown 0.15..0.50', s => s.effHolders >= 35 && s.drawdownFromPeak >= 0.15 && s.drawdownFromPeak <= 0.50);
reportFilter('holders>=60 && net15<-2 (dip on strong coin)', s => s.holders >= 60 && s.net15 < -2);
reportFilter('holders>=60 && net15>2 (mom on strong coin)', s => s.holders >= 60 && s.net15 > 2);
reportFilter('age>=200 && effHolders>=25 && net15>1', s => s.age >= 200 && s.effHolders >= 25 && s.net15 > 1);
reportFilter('age>=200 && effHolders>=25 && net15<-1', s => s.age >= 200 && s.effHolders >= 25 && s.net15 < -1);
