import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const BPS = 10_000n;
const MASK64 = (1n << 64n) - 1n;
const GAMMA = 0x9e3779b97f4a7c15n;
const DOMAIN_FAILED_TX = 0x6661696c65642d74n;
const DOMAIN_PUBLIC_FAIL = 0x6661696c2d6b6579n;

function mix64(z0) {
  let z = z0 & MASK64;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
  return z ^ (z >> 31n);
}

function keyedU64(seed, ...parts) {
  let h = mix64((seed + GAMMA) & MASK64);
  for (const p of parts) h = mix64((h ^ (p & MASK64)) + GAMMA);
  return h;
}

function txFails(failKey, seq, index, failedBps) {
  if (failedBps <= 0) return false;
  return keyedU64(failKey, DOMAIN_FAILED_TX, BigInt(seq), BigInt(index)) % 10_000n < BigInt(failedBps);
}

const ceilDiv = (a, b) => (a + b - 1n) / b;
const feeOf = (amt, bps) => ceilDiv(amt * bps, BPS);
const sellQuoteOut = (t, s) => (t * s.vq) / (s.vt + t);
const buyQuoteInForTokens = (t, s) => (t * s.vq) / (s.vt - t) + 1n;
const buyTokensOutForQuote = (q, s) => (q <= 1n ? 0n : ((q - 1n) * s.vt) / (s.vq + q - 1n));

function exactInSplit(spendable, feeBps, creatorBps) {
  const net0 = (spendable * BPS) / (BPS + feeBps + creatorBps);
  const fee = feeOf(net0, feeBps);
  const creatorFee = feeOf(net0, creatorBps);
  const over = net0 + fee + creatorFee > spendable ? net0 + fee + creatorFee - spendable : 0n;
  return { q: net0 - over, fee, creatorFee };
}

function quoteBuyExactIn(spendable, s, bps) {
  const sp = exactInSplit(spendable, bps.protocol, bps.creator);
  const t = buyTokensOutForQuote(sp.q, s);
  if (t > s.rt) {
    const tc = s.rt;
    if (tc === 0n) return { q: 0n, t: 0n, fee: 0n, creatorFee: 0n, paid: 0n };
    const q = buyQuoteInForTokens(tc, s);
    const fee = feeOf(q, bps.protocol);
    const creatorFee = feeOf(q, bps.creator);
    return { q, t: tc, fee, creatorFee, paid: q + fee + creatorFee };
  }
  return { q: sp.q, t, fee: sp.fee, creatorFee: sp.creatorFee, paid: sp.q + sp.fee + sp.creatorFee };
}

function quoteSell(t, s, bps) {
  const q = sellQuoteOut(t, s);
  const fee = feeOf(q, bps.protocol);
  const creatorFee = feeOf(q, bps.creator);
  return { q, fee, creatorFee, proceeds: q - fee - creatorFee };
}

function offsetReserves(rec, off) {
  let num = 1n, den = 1n;
  if (off.tokens > rec.rt) { num = rec.rt; den = off.tokens; }
  if (off.quote < 0n && rec.rq * den < num * -off.quote) { num = rec.rq; den = -off.quote; }
  const scale = (x) => (num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den));
  const q = scale(off.quote);
  const t = scale(off.tokens);
  return { vq: rec.vq + q, rq: rec.rq + q, vt: rec.vt - t, rt: rec.rt - t };
}

export function loadDevDataset(datasetDir = path.resolve('kit/dataset')) {
  const manifest = JSON.parse(fs.readFileSync(path.join(datasetDir, 'manifest.json'), 'utf8'));
  const excluded = new Set((manifest.excluded_mints || []).map((x) => (typeof x === 'string' ? x : x.mint)));
  const events = [];
  for (const f of manifest.files) {
    const buf = zlib.gunzipSync(fs.readFileSync(path.join(datasetDir, f.path)));
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      const ev = JSON.parse(line);
      if (!excluded.has(ev.mint)) events.push(ev);
    }
  }
  return { manifest, events };
}

export function sliceEventsByTime(events, startTime, endTime) {
  // Include only mints whose CreateEvent falls inside [startTime, endTime) and events with block_time < endTime
  const keptMints = new Set();
  const out = [];
  for (const e of events) {
    if (e.event === 'CreateEvent') {
      if (e.block_time >= startTime && e.block_time < endTime) {
        keptMints.add(e.mint);
        out.push(e);
      }
    } else if (keptMints.has(e.mint) && (e.block_time === null || e.block_time < endTime)) {
      out.push(e);
    }
  }
  return out;
}

export function makeHello(manifest, seed = '42424242424242') {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed,
    universe: manifest.universe,
    capital: { lamports: '10000000000' },
    caps: {
      max_open_positions: 5,
      max_order_bps_of_real_reserve: 100,
      max_orders_per_batch: 16,
      shorts: false,
      leverage: false,
    },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  };
}

export async function runBotReplay(botPath, events, hello, opts = {}) {
  const feeMult = BigInt(opts.feeMultiplier ?? 1);
  const failKey = keyedU64(BigInt(hello.seed), DOMAIN_PUBLIC_FAIL);
  const txFee = (BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports)) * feeMult;
  const startCash = BigInt(hello.capital.lamports);
  let cash = startCash;

  // Group events into slot batches
  const batches = [];
  const mintSet = new Set();
  for (const e of events) {
    if (e.event === 'CreateEvent') mintSet.add(e.mint);
    if (!mintSet.has(e.mint)) continue;
    const tail = batches[batches.length - 1];
    if (tail && tail.slot === e.slot) tail.events.push(e);
    else batches.push({ slot: e.slot, events: [e] });
  }
  const endSlot = batches.length ? batches[batches.length - 1].slot : 0;

  const mints = new Map();
  const positions = new Map();
  const tokens = new Map();
  const pending = [];
  const usedIds = new Set();
  const roundTrips = [];
  const replies = [];
  const spent = { seq: -1, byMint: new Map() };
  let undelivered = [];
  let closeCounter = 0;
  let fillsCount = 0, rejectedCount = 0, failedCount = 0;
  let totalCurveFees = 0n, totalTxFees = 0n;
  let peakEquity = startCash;
  let maxDd = 0;

  const getToken = (mint) => {
    let t = tokens.get(mint);
    if (!t) { t = { pnl: 0n, fills: 0, fees: 0n, txFees: 0n, open: null }; tokens.set(mint, t); }
    return t;
  };
  const reserves = (m) => offsetReserves(m.state, m.offset);
  const impact = (m, isBuy, q, t) => {
    m.offset = isBuy ? { quote: m.offset.quote + q, tokens: m.offset.tokens + t } : { quote: m.offset.quote - q, tokens: m.offset.tokens - t };
  };
  const feesFor = (landing) => {
    if (landing && BigInt(landing.fee_basis_points) > 0n) {
      return { protocol: BigInt(landing.fee_basis_points) * feeMult, creator: BigInt(landing.creator_fee_basis_points) * feeMult, fallback: false };
    }
    return { protocol: BigInt(hello.fees.protocol_bps_fallback) * feeMult, creator: BigInt(hello.fees.creator_bps_fallback) * feeMult, fallback: true };
  };
  const closeQuote = (m, tokAmt, s = reserves(m)) => {
    const bps = feesFor(m.lastTrade);
    const raw = quoteSell(tokAmt, s, bps);
    const q = raw.q > s.rq ? s.rq : raw.q;
    const fee = feeOf(q, bps.protocol);
    const creatorFee = feeOf(q, bps.creator);
    const proceeds = q - fee - creatorFee;
    return { bps, q, fee, creatorFee, proceeds, net: proceeds - txFee, abandon: proceeds - txFee <= 0n };
  };
  const equityNow = () => {
    let e = cash;
    for (const [mint, p] of positions) {
      const c = closeQuote(mints.get(mint), p.tokens);
      if (!c.abandon) e += c.net;
    }
    return e;
  };
  const recordDd = (eq) => {
    if (eq > peakEquity) peakEquity = eq;
    if (peakEquity > 0n) {
      const dd = Number(peakEquity - eq) / Number(peakEquity);
      if (dd > maxDd) maxDd = dd;
    }
  };
  const spentOn = (seq, mint) => {
    if (spent.seq !== seq) { spent.seq = seq; spent.byMint.clear(); }
    return spent.byMint.get(mint) ?? 0n;
  };
  const makeFill = (p, extra) => ({
    client_id: p.order.client_id, mint: p.order.mint, side: p.order.side,
    status: 'rejected', reason: null, decided_slot: p.decidedSlot, slot: p.fillSlot,
    quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: false,
    ...extra,
  });
  const reject = (p, reason) => { rejectedCount++; undelivered.push(makeFill(p, { reason })); };

  const forceClose = (mint, why, slot) => {
    const pos = positions.get(mint);
    const m = mints.get(mint);
    const t = pos.tokens;
    const s = reserves(m);
    const c = closeQuote(m, t, s);
    const n = closeCounter++;
    const tk = getToken(mint);
    const kind = c.abandon ? 'writeoff' : why;
    if (!c.abandon) {
      const before = cash;
      cash += c.net;
      impact(m, false, c.q, t);
      const delta = cash - before;
      tk.pnl += delta; tk.fees += c.fee + c.creatorFee; tk.txFees += txFee;
      totalCurveFees += c.fee + c.creatorFee; totalTxFees += txFee;
      if (tk.open) tk.open.pnl += delta;
      undelivered.push({
        client_id: `_${kind}_${n}`, mint, side: 'sell', status: 'filled', reason: null,
        decided_slot: slot, slot, quote_lamports: c.proceeds.toString(), token_amount: t.toString(),
        fee_lamports: (c.fee + c.creatorFee).toString(), tx_fee_lamports: txFee.toString(), fee_fallback: c.bps.fallback,
      });
    } else {
      undelivered.push({
        client_id: `_${kind}_${n}`, mint, side: 'sell', status: 'filled', reason: null,
        decided_slot: slot, slot, quote_lamports: '0', token_amount: t.toString(),
        fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: false,
      });
    }
    positions.delete(mint);
    if (tk.open) {
      roundTrips.push({ mint, opened_slot: tk.open.openedSlot, closed_slot: slot, pnl: tk.open.pnl, bought: tk.open.bought });
      tk.open = null;
    }
  };

  const resolve = (p) => {
    if (p.reject) return reject(p, p.reject);
    const m = mints.get(p.order.mint);
    if (!m) return reject(p, 'not_in_universe');
    if (m.complete) return reject(p, 'token_complete');
    const landing = m.lastTradeSlot === p.fillSlot ? m.lastTrade : null;
    const bps = feesFor(landing);
    const slip = BigInt(p.order.max_slippage_bps);
    const decision = p.decision;
    const s = reserves(m);

    if (p.order.side === 'sell') {
      const pos = positions.get(p.order.mint);
      const t = BigInt(p.order.token_amount);
      if (!pos || pos.tokens < t) return reject(p, 'insufficient_tokens');
      const sq = quoteSell(t, s, bps);
      if (sq.q > s.rq) return reject(p, 'max_order_size');
      if (sq.proceeds <= 0n) return reject(p, 'zero_amount');
      const expected = quoteSell(t, decision, bps).proceeds;
      if (sq.proceeds * BPS < expected * (BPS - slip)) return reject(p, 'max_slippage');
      if (cash < txFee) return reject(p, 'insufficient_cash');
      if (txFails(failKey, p.seq, p.index, hello.fees.failed_tx_bps)) {
        cash -= txFee; totalTxFees += txFee; failedCount++;
        const tk = getToken(p.order.mint); tk.pnl -= txFee; tk.txFees += txFee; if (tk.open) tk.open.pnl -= txFee;
        undelivered.push(makeFill(p, { status: 'failed', tx_fee_lamports: txFee.toString() }));
        return;
      }
      const before = cash;
      cash += sq.proceeds - txFee;
      const removed = pos.tokens === t ? pos.cost : (pos.cost * t) / pos.tokens;
      pos.tokens -= t; pos.cost -= removed;
      impact(m, false, sq.q, t);
      const tk = getToken(p.order.mint);
      const delta = cash - before;
      tk.pnl += delta; tk.fees += sq.fee + sq.creatorFee; tk.txFees += txFee; tk.fills++;
      totalCurveFees += sq.fee + sq.creatorFee; totalTxFees += txFee; fillsCount++;
      if (tk.open) tk.open.pnl += delta;
      if (pos.tokens === 0n) {
        positions.delete(p.order.mint);
        if (tk.open) {
          roundTrips.push({ mint: p.order.mint, opened_slot: tk.open.openedSlot, closed_slot: p.fillSlot, pnl: tk.open.pnl, bought: tk.open.bought });
          tk.open = null;
        }
      }
      undelivered.push(makeFill(p, {
        status: 'filled', quote_lamports: sq.proceeds.toString(), token_amount: t.toString(),
        fee_lamports: (sq.fee + sq.creatorFee).toString(), tx_fee_lamports: txFee.toString(), fee_fallback: bps.fallback,
      }));
      return;
    }

    const spend = BigInt(p.order.quote_lamports);
    const held = positions.get(p.order.mint);
    if ((!held || held.tokens === 0n) && positions.size >= hello.caps.max_open_positions) return reject(p, 'max_open_positions');
    const total = spentOn(p.seq, p.order.mint) + spend;
    if (total * BPS > decision.rq * BigInt(hello.caps.max_order_bps_of_real_reserve)) return reject(p, 'max_order_size');
    spent.byMint.set(p.order.mint, total);
    const bq = quoteBuyExactIn(spend, s, bps);
    if (bq.t === 0n) return reject(p, 'zero_amount');
    const expected = quoteBuyExactIn(spend, decision, bps).t;
    if (bq.t * BPS < expected * (BPS - slip)) return reject(p, 'max_slippage');
    if (cash < spend + txFee) return reject(p, 'insufficient_cash');
    if (txFails(failKey, p.seq, p.index, hello.fees.failed_tx_bps)) {
      cash -= txFee; totalTxFees += txFee; failedCount++;
      const tk = getToken(p.order.mint); tk.pnl -= txFee; tk.txFees += txFee; if (tk.open) tk.open.pnl -= txFee;
      undelivered.push(makeFill(p, { status: 'failed', tx_fee_lamports: txFee.toString() }));
      return;
    }
    const before = cash;
    cash -= bq.paid + txFee;
    let pos = held;
    const opening = !pos || pos.tokens === 0n;
    if (!pos) { pos = { tokens: 0n, cost: 0n }; positions.set(p.order.mint, pos); }
    pos.tokens += bq.t; pos.cost += bq.paid;
    impact(m, true, bq.q, bq.t);
    const tk = getToken(p.order.mint);
    if (opening) tk.open = { pnl: 0n, openedSlot: p.fillSlot, bought: 0n };
    if (tk.open) tk.open.bought += bq.paid;
    const delta = cash - before;
    tk.pnl += delta; tk.fees += bq.fee + bq.creatorFee; tk.txFees += txFee; tk.fills++;
    totalCurveFees += bq.fee + bq.creatorFee; totalTxFees += txFee; fillsCount++;
    if (tk.open) tk.open.pnl += delta;
    undelivered.push(makeFill(p, {
      status: 'filled', quote_lamports: bq.paid.toString(), token_amount: bq.t.toString(),
      fee_lamports: (bq.fee + bq.creatorFee).toString(), tx_fee_lamports: txFee.toString(), fee_fallback: bps.fallback,
    }));
  };

  // Spawn bot process
  const child = spawn(process.execPath, [botPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

  const lineQueue = [];
  let lineWaiter = null;
  let partial = '';
  child.stdout.on('data', (chunk) => {
    partial += chunk.toString('utf8');
    let nl;
    while ((nl = partial.indexOf('\n')) !== -1) {
      const line = partial.slice(0, nl);
      partial = partial.slice(nl + 1);
      if (lineWaiter) { const fn = lineWaiter; lineWaiter = null; fn(line); }
      else lineQueue.push(line);
    }
  });
  let childExited = false;
  let exitCode = null;
  child.on('exit', (code) => {
    childExited = true; exitCode = code;
    if (lineWaiter) { const fn = lineWaiter; lineWaiter = null; fn(null); }
  });
  const readReplyLine = () => {
    if (lineQueue.length > 0) return Promise.resolve(lineQueue.shift());
    if (childExited) return Promise.resolve(null);
    return new Promise((res) => { lineWaiter = res; });
  };
  const sendMsg = (obj) => {
    const str = JSON.stringify(obj) + '\n';
    if (!child.stdin.write(str)) return new Promise((r) => child.stdin.once('drain', r));
    return Promise.resolve();
  };

  await sendMsg(hello);

  for (let seq = 0; seq < batches.length; seq++) {
    const b = batches[seq];
    const x = b.slot;
    while (pending.length > 0 && pending[0].fillSlot < x) resolve(pending.shift());
    const completed = [];
    for (const e of b.events) {
      if (e.event === 'CreateEvent') {
        mints.set(e.mint, {
          state: { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: 0n, rt: BigInt(e.real_token_reserves) },
          stateSlot: x, lastTrade: null, lastTradeSlot: -1, complete: false, offset: { quote: 0n, tokens: 0n },
        });
      } else if (e.event === 'TradeEvent') {
        const m = mints.get(e.mint);
        m.state = { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: BigInt(e.real_quote_reserves), rt: BigInt(e.real_token_reserves) };
        m.stateSlot = x; m.lastTrade = e; m.lastTradeSlot = x;
      } else if (e.event === 'CompleteEvent') {
        const m = mints.get(e.mint);
        m.complete = true; completed.push(e.mint);
      }
    }
    for (const mint of completed) if (positions.has(mint)) forceClose(mint, 'complete', x);
    while (pending.length > 0 && pending[0].fillSlot === x) resolve(pending.shift());

    const markMints = new Set(positions.keys());
    for (const p of pending) if (mints.has(p.order.mint)) markMints.add(p.order.mint);
    const marks = [...markMints].sort().map((mint) => {
      const m = mints.get(mint);
      const s = reserves(m);
      return {
        mint, slot: m.stateSlot,
        virtual_token_reserves: s.vt.toString(), virtual_quote_reserves: s.vq.toString(),
        real_token_reserves: s.rt.toString(), real_quote_reserves: s.rq.toString(),
      };
    });
    const fills = undelivered;
    undelivered = [];
    recordDd(equityNow());

    const account = {
      cash_lamports: cash.toString(),
      positions: [...positions.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([mint, p]) => ({ mint, token_amount: p.tokens.toString(), cost_lamports: p.cost.toString() })),
    };

    await sendMsg({ type: 'batch', seq, slot: x, events: b.events, marks, fills, account });
    const rawReply = await readReplyLine();
    if (rawReply === null) throw new Error(`Bot exited prematurely at batch ${seq} (code ${exitCode}): ${stderr}`);
    const reply = JSON.parse(rawReply);
    if (reply.seq !== seq) throw new Error(`Seq mismatch: got ${reply.seq}, expected ${seq}`);
    replies.push(reply);

    reply.orders.forEach((order, index) => {
      let rej = null;
      const amt = order.side === 'buy' ? order.quote_lamports : order.token_amount;
      if (index >= hello.caps.max_orders_per_batch) rej = 'max_orders_per_batch';
      else if (usedIds.has(order.client_id)) rej = 'duplicate_client_id';
      else if (amt === '0') rej = 'zero_amount';
      else if (!mints.has(order.mint)) rej = 'not_in_universe';
      usedIds.add(order.client_id);
      const m = mints.get(order.mint);
      pending.push({ order, seq, index, decidedSlot: x, fillSlot: x + hello.latency_slots, reject: rej, decision: m ? reserves(m) : null });
    });
  }

  // Finish
  while (pending.length > 0) {
    const p = pending.shift();
    if (p.fillSlot > endSlot) reject(p, 'after_end');
    else resolve(p);
  }
  for (const mint of [...positions.keys()].sort()) forceClose(mint, 'flatten', endSlot);
  recordDd(cash);

  const finalAccount = { cash_lamports: cash.toString(), positions: [] };
  await sendMsg({ type: 'done', seq: batches.length, reason: 'end_of_data', account: finalAccount });
  child.stdin.end();
  await new Promise((r) => (childExited ? r() : child.once('exit', r)));

  const netPnl = cash - startCash;
  const qualMints = new Set();
  let qualTrips = 0, wins = 0;
  for (const rt of roundTrips) {
    if (rt.pnl > 0n) wins++;
    if (rt.bought >= 10_000_000n) { qualTrips++; qualMints.add(rt.mint); }
  }
  const perTokenPnl = [...tokens.entries()].map(([mint, t]) => ({ mint, pnl: t.pnl })).sort((a, b) => (a.pnl > b.pnl ? -1 : a.pnl < b.pnl ? 1 : 0));
  const top3Pnl = perTokenPnl.slice(0, 3).reduce((a, x) => a + x.pnl, 0n);
  const actionLogBytes = JSON.stringify(replies);
  const actionLogSha256 = crypto.createHash('sha256').update(actionLogBytes).digest('hex');

  return {
    netPnlLamports: netPnl,
    netPnlSol: Number(netPnl) / 1e9,
    maxDrawdown: maxDd,
    qualMints: qualMints.size,
    qualTrips,
    totalTrips: roundTrips.length,
    winRate: roundTrips.length ? wins / roundTrips.length : 0,
    fills: fillsCount,
    rejected: rejectedCount,
    failed: failedCount,
    curveFeesSol: Number(totalCurveFees) / 1e9,
    txFeesSol: Number(totalTxFees) / 1e9,
    top3PnlSol: Number(top3Pnl) / 1e9,
    exTop3PnlSol: Number(netPnl - top3Pnl) / 1e9,
    actionLogSha256,
    perTokenPnl,
    roundTrips,
    stderr,
  };
}

// CLI entry
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve('scratch/offline_sim.mjs')) {
  const botPath = path.resolve(process.argv[2] || 'main.ts');
  const { manifest, events } = loadDevDataset();
  const hello = makeHello(manifest);
  const t0 = Date.now();
  const r1 = await runBotReplay(botPath, events, hello);
  const r2 = await runBotReplay(botPath, events, hello);
  const detOk = r1.actionLogSha256 === r2.actionLogSha256;
  const r2x = await runBotReplay(botPath, events, hello, { feeMultiplier: 2 });

  console.log(`\n=== FULL 24H DEV WINDOW (${((Date.now() - t0) / 1000).toFixed(1)}s) ===`);
  console.log(`Net PnL: ${r1.netPnlSol >= 0 ? '+' : ''}${r1.netPnlSol.toFixed(4)} SOL (${r1.netPnlLamports} lamports) | 2x Fees: ${r2x.netPnlSol.toFixed(4)} SOL`);
  console.log(`Qual Mints (>=0.01 SOL RT): ${r1.qualMints} (${r1.qualTrips} qual RTs / ${r1.totalTrips} total RTs) | WR: ${(100 * r1.winRate).toFixed(1)}%`);
  console.log(`Max Drawdown: ${(100 * r1.maxDrawdown).toFixed(2)}% | Fills: ${r1.fills}, Rej: ${r1.rejected}, Fail: ${r1.failed}`);
  console.log(`Fees: curve=${r1.curveFeesSol.toFixed(4)} SOL, tx=${r1.txFeesSol.toFixed(4)} SOL | Top3=${r1.top3PnlSol.toFixed(4)} SOL, ExTop3=${r1.exTop3PnlSol.toFixed(4)} SOL`);
  console.log(`Determinism (2 runs identical sha256): ${detOk ? 'PASS' : 'FAIL'} (${r1.actionLogSha256.slice(0, 16)})`);
  if (r1.stderr.trim()) console.log(`Bot stderr (tail): ${r1.stderr.trim().split('\n').slice(-5).join(' | ')}`);

  // 4 x 6-hour slices
  const tMin = manifest.window.first_block_time;
  const dur = manifest.window.last_block_time - tMin;
  console.log('\n=== 4 x 6-HOUR SLICES (Mirroring Final 6H Window) ===');
  let passSlices = 0, posSlices = 0;
  for (let i = 0; i < 4; i++) {
    const lo = tMin + Math.floor(i * dur / 4);
    const hi = i === 3 ? manifest.window.last_block_time + 1 : tMin + Math.floor((i + 1) * dur / 4);
    const subEv = sliceEventsByTime(events, lo, hi);
    const rs = await runBotReplay(botPath, subEv, makeHello(manifest, String(1000 + i)));
    const ok = rs.qualMints >= 20 && rs.maxDrawdown <= 0.5 && rs.netPnlSol > 0;
    if (ok) passSlices++;
    if (rs.netPnlSol > 0) posSlices++;
    console.log(`  Slice ${i} (6h): PnL=${(rs.netPnlSol >= 0 ? '+' : '') + rs.netPnlSol.toFixed(4).padStart(7)} SOL | qualMints=${String(rs.qualMints).padStart(3)} | DD=${(100 * rs.maxDrawdown).toFixed(2).padStart(5)}% | WR=${(100 * rs.winRate).toFixed(0).padStart(3)}% | top3=${rs.top3PnlSol.toFixed(3)} exTop3=${rs.exTop3PnlSol.toFixed(3)} | ${ok ? 'PASS' : 'FAIL'}`);
  }
  console.log(`Slices positive: ${posSlices}/4 | Slices passing ALL guardrails + PnL>0: ${passSlices}/4`);
}
