/**
 * Bratishka Quant Lab — Phase 1 backtest harness (honest first read).
 *
 * Pulls Binance USDⓈ-M perp data (1h klines + 8h funding) via the public API
 * (no key), caches to ./data, then runs two PRE-REGISTERED mechanical strategies
 * with a conservative cost model and a train/test (early vs recent) split:
 *
 *   S1 — time-series momentum: sign of trailing 168h return, daily rebalance,
 *        exit on sign flip. (Liu & Tsyvinski: strongest crypto factor.)
 *   S2 — funding-extreme mean-reversion: funding above rolling 90th pct -> short
 *        (collect funding + bet reversion), below 10th pct -> long. Fixed hold.
 *
 * Costs: taker fee + slippage per side + 8h funding accrual on the held side.
 * Benchmark: buy-and-hold BTC on the same fill engine (cost-free).
 *
 * Nothing is tuned here — params are fixed a priori — so the whole window is
 * effectively out-of-sample. The split just exposes regime dependence.
 *
 * Run:  node quant-lab/backtest.mjs
 */
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dir = dirname(fileURLToPath(import.meta.url));
const DATA = join(__dir, "data");
mkdirSync(DATA, { recursive: true });

const FAPI = "https://fapi.binance.com";
// Env-overridable so adversarial cells can perturb without editing code:
//   SYMBOLS=BNBUSDT,XRPUSDT  MOM_L=72  FUND_HOLD=24  FEE_BPS=10  START=2024-01-01 node quant-lab/backtest.mjs
const SYMBOLS = (process.env.SYMBOLS || "BTCUSDT,ETHUSDT,SOLUSDT").split(",").map((s) => s.trim()).filter(Boolean);
const INTERVAL = "1h";
const START = Date.parse((process.env.START || "2023-01-01") + "T00:00:00Z");
const END = Date.now();
const MOM_L = +(process.env.MOM_L || 168);
const FUND_HOLD = +(process.env.FUND_HOLD || 48);

// Cost model (per side, basis points). Binance USDⓈ-M taker = 4 bps; add slippage.
const FEE_BPS = +(process.env.FEE_BPS || 4);
const SLIP_BPS = +(process.env.SLIP_BPS || 3);
const COST_SIDE = (FEE_BPS + SLIP_BPS) / 10000; // fractional, per side

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url.slice(0, 90)}`);
  return r.json();
}

async function fetchKlines(symbol) {
  const cache = join(DATA, `${symbol}-${INTERVAL}.json`);
  if (existsSync(cache)) return JSON.parse(readFileSync(cache, "utf8"));
  let out = [], cur = START;
  while (cur < END) {
    const url = `${FAPI}/fapi/v1/klines?symbol=${symbol}&interval=${INTERVAL}&startTime=${cur}&endTime=${END}&limit=1500`;
    const batch = await getJson(url);
    if (!batch.length) break;
    out.push(...batch);
    cur = batch[batch.length - 1][6] + 1; // last closeTime + 1
    process.stdout.write(`\r  ${symbol} klines: ${out.length}   `);
    if (batch.length < 1500) break;
    await sleep(120);
  }
  const rows = out.map((k) => ({ t: k[0], c: +k[4] }));
  writeFileSync(cache, JSON.stringify(rows));
  console.log("");
  return rows;
}

async function fetchFunding(symbol) {
  const cache = join(DATA, `${symbol}-funding.json`);
  if (existsSync(cache)) return JSON.parse(readFileSync(cache, "utf8"));
  let out = [], cur = START;
  while (cur < END) {
    const url = `${FAPI}/fapi/v1/fundingRate?symbol=${symbol}&startTime=${cur}&endTime=${END}&limit=1000`;
    const batch = await getJson(url);
    if (!batch.length) break;
    out.push(...batch);
    cur = batch[batch.length - 1].fundingTime + 1;
    process.stdout.write(`\r  ${symbol} funding: ${out.length}   `);
    if (batch.length < 1000) break;
    await sleep(120);
  }
  const rows = out.map((f) => ({ t: f.fundingTime, rate: +f.fundingRate }));
  writeFileSync(cache, JSON.stringify(rows));
  console.log("");
  return rows;
}

// ---- stats over an array of per-hour net returns ----
function stats(rets) {
  const n = rets.length;
  if (n === 0) return { n: 0, sharpe: 0, total: 0, maxDD: 0, hit: 0 };
  const mean = rets.reduce((a, b) => a + b, 0) / n;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const sd = Math.sqrt(variance);
  const sharpe = sd > 0 ? (mean / sd) * Math.sqrt(24 * 365) : 0;
  let eq = 1, peak = 1, mdd = 0;
  for (const x of rets) { eq *= 1 + x; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); }
  const nz = rets.filter((x) => x !== 0);
  const hit = nz.length ? nz.filter((x) => x > 0).length / nz.length : 0;
  return { n, sharpe, total: eq - 1, maxDD: mdd, hit };
}

// funding paid by a position at funding timestamps: pnl_funding = -pos * rate
function fundingMap(funding) {
  const m = new Map();
  for (const f of funding) m.set(f.t, f.rate);
  return m;
}
// nearest funding rate active at hour t: last funding <= t
function buildHourlyFunding(kl, funding) {
  // returns array aligned to kl: funding charged at the bar whose close crosses a funding ts
  const out = new Array(kl.length).fill(0);
  let fi = 0;
  for (let i = 0; i < kl.length; i++) {
    while (fi < funding.length && funding[fi].t <= kl[i].t) {
      // charge this funding at bar i
      out[i] += funding[fi].rate;
      fi++;
    }
  }
  return out; // out[i] = sum of funding rates whose timestamp falls in bar i
}

// ---- S1: time-series momentum ----
function momentum(kl, hourlyFunding, L = 168) {
  const c = kl.map((r) => r.c);
  let pos = 0;
  const rets = [], times = [];
  let flips = 0;
  for (let i = L; i < c.length; i++) {
    let cost = 0;
    if ((i - L) % 24 === 0) {
      const r = (c[i] - c[i - L]) / c[i - L];
      const np = r > 0 ? 1 : r < 0 ? -1 : 0;
      if (np !== pos) { cost = COST_SIDE * Math.abs(np - pos); flips++; }
      pos = np;
    }
    const price = pos * ((c[i] - c[i - 1]) / c[i - 1]);
    const fund = -pos * (hourlyFunding[i] || 0);
    rets.push(price + fund - cost);
    times.push(kl[i].t);
  }
  return { rets, times, flips };
}

// ---- S2: funding mean-reversion ----
function fundingRev(kl, funding, hourlyFunding, { win = 90, hold = 48 } = {}) {
  // rolling percentile of funding (90 obs = ~30d at 8h)
  const pos = new Array(kl.length).fill(0);
  // map funding ts -> kl index (first bar with close >= ts)
  let ki = 0;
  const idxOf = (ts) => {
    while (ki < kl.length && kl[ki].t < ts) ki++;
    return ki < kl.length ? ki : -1;
  };
  ki = 0;
  for (let j = win; j < funding.length; j++) {
    const wnd = funding.slice(j - win, j).map((f) => f.rate).sort((a, b) => a - b);
    const rate = funding[j].rate;
    const p90 = wnd[Math.floor(win * 0.9)];
    const p10 = wnd[Math.floor(win * 0.1)];
    let target = 0;
    if (rate > p90) target = -1; // crowded longs -> short
    else if (rate < p10) target = 1; // crowded shorts -> long
    if (target !== 0) {
      const start = idxOf(funding[j].t);
      if (start >= 0) for (let h = start; h < Math.min(kl.length, start + hold); h++) pos[h] = target;
    }
  }
  const c = kl.map((r) => r.c);
  const rets = [], times = [];
  let flips = 0, prev = 0;
  for (let i = 1; i < c.length; i++) {
    let cost = 0;
    if (pos[i] !== prev) { cost = COST_SIDE * Math.abs(pos[i] - prev); flips++; prev = pos[i]; }
    const price = pos[i] * ((c[i] - c[i - 1]) / c[i - 1]);
    const fund = -pos[i] * (hourlyFunding[i] || 0);
    rets.push(price + fund - cost);
    times.push(kl[i].t);
  }
  return { rets, times, flips };
}

function splitReport(name, rets, times, flips) {
  const cut = Math.floor(rets.length * 0.7);
  const all = stats(rets);
  const train = stats(rets.slice(0, cut));
  const test = stats(rets.slice(cut));
  const fmt = (s) => `Sharpe ${s.sharpe.toFixed(2).padStart(6)} | ret ${(s.total * 100).toFixed(1).padStart(7)}% | maxDD ${(s.maxDD * 100).toFixed(1).padStart(7)}% | hit ${(s.hit * 100).toFixed(1)}%`;
  console.log(`  ${name.padEnd(22)} flips=${flips}`);
  console.log(`     ALL  : ${fmt(all)}`);
  console.log(`     train: ${fmt(train)}`);
  console.log(`     TEST : ${fmt(test)}   <- out-of-sample (recent 30%)`);
  return { all, train, test };
}

async function main() {
  console.log(`Bratishka Quant Lab — backtest ${new Date(START).toISOString().slice(0,10)} .. ${new Date(END).toISOString().slice(0,10)}`);
  console.log(`Cost model: ${FEE_BPS}bps fee + ${SLIP_BPS}bps slip per side, + 8h funding accrual\n`);

  const portfolioMom = [];
  for (const sym of SYMBOLS) {
    console.log(`=== ${sym} ===`);
    const kl = await fetchKlines(sym);
    const funding = await fetchFunding(sym);
    const hf = buildHourlyFunding(kl, funding);
    console.log(`  bars=${kl.length}  funding=${funding.length}`);

    // Benchmark buy & hold
    const bh = [];
    for (let i = 1; i < kl.length; i++) bh.push((kl[i].c - kl[i - 1].c) / kl[i - 1].c);
    const bhs = stats(bh);
    console.log(`  buy&hold        : Sharpe ${bhs.sharpe.toFixed(2)} | ret ${(bhs.total*100).toFixed(0)}% | maxDD ${(bhs.maxDD*100).toFixed(0)}%`);

    const m = momentum(kl, hf, MOM_L);
    splitReport(`S1 momentum ${MOM_L}h`, m.rets, m.times, m.flips);
    portfolioMom.push(m.rets);

    const f = fundingRev(kl, funding, hf, { win: 90, hold: FUND_HOLD });
    splitReport(`S2 funding-rev h${FUND_HOLD}`, f.rets, f.times, f.flips);
    console.log("");
  }

  // Equal-weight S1 portfolio (align by min length from the end)
  const minLen = Math.min(...portfolioMom.map((r) => r.length));
  const port = [];
  for (let i = 0; i < minLen; i++) {
    let s = 0;
    for (const r of portfolioMom) s += r[r.length - minLen + i];
    port.push(s / portfolioMom.length);
  }
  console.log("=== PORTFOLIO (equal-weight S1 momentum across symbols) ===");
  splitReport("S1 portfolio", port, [], 0);
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
