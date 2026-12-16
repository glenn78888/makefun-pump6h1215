import path from 'node:path';
import { loadDevDataset, sliceEventsByTime, makeHello, runBotReplay } from './offline_sim.mjs';

const { manifest, events } = loadDevDataset();

// Bootstrap stress test over universe mints (20 deterministic resamples, like grade-local --stress 20)
function stressMetrics(perTokenPnl, allMintsCount, nCopies = 20) {
  // Build full universe array (0 for untouched mints)
  const arr = perTokenPnl.map(x => Number(x.pnl) / 1e9);
  while (arr.length < allMintsCount) arr.push(0);
  const n = arr.length;
  // Deterministic LCG for reproducible stress summary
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
  const losing = sums.filter(x => x <= 0).length;
  return {
    p10: sums[Math.floor(nCopies * 0.1)],
    med: sums[Math.floor(nCopies * 0.5)],
    p90: sums[Math.floor(nCopies * 0.9)],
    losing,
  };
}

const botPath = path.resolve(process.argv[2] || 'main.ts');
const r = await runBotReplay(botPath, events, makeHello(manifest));
const totalMints = new Set(events.filter(e => e.event === 'CreateEvent').map(e => e.mint)).size;
const st = stressMetrics(r.perTokenPnl, totalMints, 200);

console.log(`=== Diagnostics for ${path.basename(botPath)} ===`);
console.log(`Net PnL: +${r.netPnlSol.toFixed(4)} SOL | ExTop3: +${r.exTop3PnlSol.toFixed(4)} SOL | DD: ${(100*r.maxDrawdown).toFixed(2)}% | QualMints: ${r.qualMints}`);
console.log(`Bootstrap (200 resamples): p10=${st.p10.toFixed(3)} SOL, median=${st.med.toFixed(3)} SOL, p90=${st.p90.toFixed(3)} SOL, losing=${st.losing}/200 (${(100*st.losing/200).toFixed(1)}%)`);

// Breakdown of round trips by bought size (Core >= 0.05 SOL vs Guardrail < 0.05 SOL)
const coreRts = r.roundTrips.filter(x => x.bought >= 50_000_000n);
const guardRts = r.roundTrips.filter(x => x.bought < 50_000_000n);
const sumPnl = arr => Number(arr.reduce((a, x) => a + x.pnl, 0n)) / 1e9;
const wr = arr => arr.length ? (100 * arr.filter(x => x.pnl > 0n).length / arr.length).toFixed(1) : '0';
console.log(`Core RTs (>=0.05 SOL): n=${coreRts.length}, PnL=${sumPnl(coreRts).toFixed(4)} SOL, WR=${wr(coreRts)}%`);
console.log(`Guard RTs (<0.05 SOL): n=${guardRts.length}, PnL=${sumPnl(guardRts).toFixed(4)} SOL, WR=${wr(guardRts)}%`);
console.log('Top 5 winners:', r.perTokenPnl.slice(0, 5).map(x => `${x.mint.slice(0,6)}:+${(Number(x.pnl)/1e9).toFixed(3)}`).join(', '));
console.log('Top 5 losers: ', r.perTokenPnl.slice(-5).map(x => `${x.mint.slice(0,6)}:${(Number(x.pnl)/1e9).toFixed(3)}`).join(', '));
