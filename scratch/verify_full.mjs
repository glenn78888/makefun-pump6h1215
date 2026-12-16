import path from 'node:path';
import { loadDevDataset, sliceEventsByTime, makeHello, runBotReplay } from './offline_sim.mjs';

const botPath = path.resolve(process.argv[2] || 'main.ts');
const { manifest, events } = loadDevDataset();
const totalMints = new Set(events.filter(e => e.event === 'CreateEvent').map(e => e.mint)).size;

function bootStats(perTokenPnl, nCopies = 200) {
  const arr = perTokenPnl.map(x => Number(x.pnl) / 1e9);
  while (arr.length < totalMints) arr.push(0);
  const n = arr.length;
  let s = 123456789n;
  const nextInt = (mod) => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return Number((s >> 16n) % BigInt(mod));
  };
  const sums = [];
  for (let c = 0; c < nCopies; c++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += arr[nextInt(n)];
    sums.push(sum);
  }
  sums.sort((a, b) => a - b);
  return {
    p10: sums[Math.floor(nCopies * 0.1)],
    med: sums[Math.floor(nCopies * 0.5)],
    p90: sums[Math.floor(nCopies * 0.9)],
    losing: sums.filter(x => x <= 0).length,
  };
}

const t0 = Date.now();
const hello = makeHello(manifest, '42424242424242');
const r1 = await runBotReplay(botPath, events, hello);
const r2 = await runBotReplay(botPath, events, hello);
const r2x = await runBotReplay(botPath, events, hello, { feeMultiplier: 2 });
const bs = bootStats(r1.perTokenPnl, 200);
const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

console.log(`=== FULL 24H VERIFICATION (${elapsed}s for 3 full runs) ===`);
console.log(`Net PnL:     +${r1.netPnlSol.toFixed(4)} SOL (${r1.netPnlLamports} lamports)`);
console.log(`2x Fees PnL: +${r2x.netPnlSol.toFixed(4)} SOL (${r2x.netPnlLamports} lamports)`);
console.log(`Qual Mints:  ${r1.qualMints} (>=0.01 SOL RT) | Total RTs: ${r1.totalTrips} | WR: ${(100 * r1.winRate).toFixed(1)}%`);
console.log(`Max DD:      ${(100 * r1.maxDrawdown).toFixed(2)}% (cap 50.00%)`);
console.log(`Fills/Rej/F: fills=${r1.fills}, rejected=${r1.rejected}, failed=${r1.failed}`);
console.log(`Fees:        curve=${r1.curveFeesSol.toFixed(4)} SOL, tx=${r1.txFeesSol.toFixed(4)} SOL`);
console.log(`Top3/ExTop3: top3=+${r1.top3PnlSol.toFixed(4)} SOL, exTop3=+${r1.exTop3PnlSol.toFixed(4)} SOL`);
console.log(`Bootstrap:   p10=+${bs.p10.toFixed(3)} SOL, median=+${bs.med.toFixed(3)} SOL, p90=+${bs.p90.toFixed(3)} SOL, losing=${bs.losing}/200 (${(100 * bs.losing / 200).toFixed(1)}%)`);
console.log(`Determinism: ${r1.actionLogSha256 === r2.actionLogSha256 ? 'PASS (byte-identical)' : 'FAIL'} sha256=${r1.actionLogSha256}`);

// 7 rolling 6-hour windows (step 3h: 0-6, 3-9, 6-12, 9-15, 12-18, 15-21, 18-24)
const tMin = manifest.window.first_block_time;
const dur = manifest.window.last_block_time - tMin;
const hourSec = dur / 24;
console.log('\n=== 7 ROLLING 6-HOUR WINDOWS (0-6h .. 18-24h) ===');
let passRoll = 0;
for (let h = 0; h <= 18; h += 3) {
  const lo = tMin + Math.floor(h * hourSec);
  const hi = h === 18 ? manifest.window.last_block_time + 1 : tMin + Math.floor((h + 6) * hourSec);
  const sub = sliceEventsByTime(events, lo, hi);
  const rs = await runBotReplay(botPath, sub, makeHello(manifest, String(7000 + h)));
  const ok = rs.qualMints >= 20 && rs.maxDrawdown <= 0.5 && rs.netPnlSol > 0;
  if (ok) passRoll++;
  console.log(`  [${String(h).padStart(2)}h-${String(h + 6).padStart(2)}h]: PnL=${(rs.netPnlSol >= 0 ? '+' : '') + rs.netPnlSol.toFixed(4).padStart(7)} SOL | qualMints=${String(rs.qualMints).padStart(3)} | DD=${(100 * rs.maxDrawdown).toFixed(2).padStart(5)}% | WR=${(100 * rs.winRate).toFixed(0).padStart(3)}% | exT3=${rs.exTop3PnlSol.toFixed(3)} | ${ok ? 'PASS' : 'FAIL'}`);
}
console.log(`Rolling 6h windows passing ALL guardrails + PnL>0: ${passRoll}/7`);

// 5 independent failed_tx seeds on full 24h
console.log('\n=== 5 INDEPENDENT FAILED-TX SEEDS (24H) ===');
const seeds = ['111111111', '222222222', '333333333', '987654321', '1234567890123'];
for (const sd of seeds) {
  const rs = await runBotReplay(botPath, events, makeHello(manifest, sd));
  console.log(`  seed=${sd.padEnd(14)}: PnL=+${rs.netPnlSol.toFixed(4)} SOL | DD=${(100 * rs.maxDrawdown).toFixed(2)}% | qualMints=${rs.qualMints} | fails=${rs.failed}`);
}
