/**
 * Bratishka Quant Lab — Tier-1 experiment: dollar-neutral CROSS-SECTIONAL.
 *
 * The first round (per-coin S1/S2) was refuted: it was contaminated by directional
 * beta and by lucky-1-of-N coin picking. This harness fixes both:
 *   - DOLLAR-NEUTRAL long/short across the whole universe => market beta cancels,
 *     so any positive Sharpe is relative-value, not "the market went up".
 *   - Aggregates breadth (whole universe each rebalance) instead of cherry-picking.
 *
 * Two pre-registered factors:
 *   XS-CARRY    — long the LOWEST-funding coins, short the HIGHEST-funding coins.
 *                 Harvests the funding risk premium as pure carry (not reversion).
 *   XS-MOM      — long the highest trailing-return coins, short the lowest.
 *                 Cross-sectional (relative) momentum, beta-neutral.
 * Plus a RANDOM null (shuffled legs) — should be ~0 Sharpe; sanity check.
 *
 * Honesty rules baked in (from the refutation lessons):
 *   - Pessimistic cost from bar one (default 6+4 bps/side).
 *   - Require BOTH train and test positive to mean anything; both printed.
 *   - Funding accrual on every held leg. Mid-price banned (close-to-close).
 *   - t-stat printed against the (small) trial count.
 *
 * Run:  node quant-lab/xsection.mjs
 *   env: SYMBOLS, START, REB (rebalance hrs), MOM_L, FRAC (leg size), FEE_BPS, SLIP_BPS
 */
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dir = dirname(fileURLToPath(import.meta.url));
const DATA = join(__dir, "data");
mkdirSync(DATA, { recursive: true });
const FAPI = "https://fapi.binance.com";

const UNIVERSE = (process.env.SYMBOLS ||
  "BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,XRPUSDT,DOGEUSDT,AVAXUSDT,LINKUSDT,LTCUSDT,ADAUSDT")
  .split(",").map((s) => s.trim()).filter(Boolean);
const START = Date.parse((process.env.START || "2023-01-01") + "T00:00:00Z");
const END = Date.now();
const REB = +(process.env.REB || 24);
const L = +(process.env.MOM_L || 168);
const FRAC = +(process.env.FRAC || 0.3);
const COST_SIDE = (+(process.env.FEE_BPS || 6) + +(process.env.SLIP_BPS || 4)) / 10000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url.slice(0, 90)}`);
  return r.json();
}
async function fetchKlines(symbol) {
  const cache = join(DATA, `${symbol}-1h.json`);
  if (existsSync(cache)) return JSON.parse(readFileSync(cache, "utf8"));
  let out = [], cur = START;
  while (cur < END) {
    const b = await getJson(`${FAPI}/fapi/v1/klines?symbol=${symbol}&interval=1h&startTime=${cur}&endTime=${END}&limit=1500`);
    if (!b.length) break;
    out.push(...b); cur = b[b.length - 1][6] + 1;
    process.stdout.write(`\r  ${symbol} klines: ${out.length}   `);
    if (b.length < 1500) break; await sleep(120);
  }
  const rows = out.map((k) => ({ t: k[0], c: +k[4] }));
  writeFileSync(cache, JSON.stringify(rows)); console.log("");
  return rows;
}
async function fetchFunding(symbol) {
  const cache = join(DATA, `${symbol}-funding.json`);
  if (existsSync(cache)) return JSON.parse(readFileSync(cache, "utf8"));
  let out = [], cur = START;
  while (cur < END) {
    const b = await getJson(`${FAPI}/fapi/v1/fundingRate?symbol=${symbol}&startTime=${cur}&endTime=${END}&limit=1000`);
    if (!b.length) break;
    out.push(...b); cur = b[b.length - 1].fundingTime + 1;
    process.stdout.write(`\r  ${symbol} funding: ${out.length}   `);
    if (b.length < 1000) break; await sleep(120);
  }
  const rows = out.map((f) => ({ t: f.fundingTime, rate: +f.fundingRate }));
  writeFileSync(cache, JSON.stringify(rows)); console.log("");
  return rows;
}
function buildHourlyFunding(kl, funding) {
  const out = new Array(kl.length).fill(0);
  let fi = 0;
  for (let i = 0; i < kl.length; i++) {
    while (fi < funding.length && funding[fi].t <= kl[i].t) { out[i] += funding[fi].rate; fi++; }
  }
  return out;
}
function stats(rets) {
  const n = rets.length;
  if (!n) return { n: 0, sharpe: 0, total: 0, maxDD: 0, hit: 0, t: 0 };
  const mean = rets.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  const sharpe = sd > 0 ? (mean / sd) * Math.sqrt(24 * 365) : 0;
  const t = sd > 0 ? (mean / (sd / Math.sqrt(n))) : 0; // per-hour t-stat (upper bound; autocorrelated)
  let eq = 1, peak = 1, mdd = 0;
  for (const x of rets) { eq *= 1 + x; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); }
  const nz = rets.filter((x) => x !== 0);
  const hit = nz.length ? nz.filter((x) => x > 0).length / nz.length : 0;
  return { n, sharpe, total: eq - 1, maxDD: mdd, hit, t };
}

// deterministic pseudo-shuffle (seeded) so the null is reproducible without Math.random
function seededOrder(C, seed) {
  const a = [...Array(C).keys()];
  let s = seed;
  for (let i = C - 1; i > 0; i--) { s = (s * 1103515245 + 12345) & 0x7fffffff; const j = s % (i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function runXS(close, fund, T, C, mode) {
  let w = new Array(C).fill(0);
  const rets = [];
  const nLeg = Math.max(1, Math.floor(C * FRAC));
  const legW = 1 / (2 * nLeg); // gross exposure = 1, net = 0
  for (let k = 1; k < T; k++) {
    let cost = 0;
    if (k % REB === 0 || k === 1) {
      let order;
      if (mode === "carry") {
        order = [...Array(C).keys()].sort((a, b) => fund[a][k] - fund[b][k]); // asc funding
      } else if (mode === "mom") {
        const f = close.map((cl, ci) => (k - L >= 0 ? (close[ci][k] - close[ci][k - L]) / close[ci][k - L] : 0));
        order = [...Array(C).keys()].sort((a, b) => f[a] - f[b]); // asc return
      } else {
        order = seededOrder(C, k); // random null
      }
      const nw = new Array(C).fill(0);
      if (mode === "carry") {
        for (let j = 0; j < nLeg; j++) { nw[order[j]] = +legW; nw[order[C - 1 - j]] = -legW; } // long low funding, short high
      } else {
        for (let j = 0; j < nLeg; j++) { nw[order[C - 1 - j]] = +legW; nw[order[j]] = -legW; } // long high ret, short low
      }
      let turn = 0; for (let ci = 0; ci < C; ci++) turn += Math.abs(nw[ci] - w[ci]);
      cost = turn * COST_SIDE; w = nw;
    }
    let pnl = -cost;
    for (let ci = 0; ci < C; ci++) {
      pnl += w[ci] * ((close[ci][k] - close[ci][k - 1]) / close[ci][k - 1]); // price
      pnl += -w[ci] * (fund[ci][k] || 0); // funding accrual
    }
    rets.push(pnl);
  }
  return rets;
}

function report(name, rets) {
  const cut = Math.floor(rets.length * 0.7);
  const A = stats(rets), Tr = stats(rets.slice(0, cut)), Te = stats(rets.slice(cut));
  const f = (s) => `Sh ${s.sharpe.toFixed(2).padStart(6)} | ret ${(s.total * 100).toFixed(0).padStart(6)}% | mDD ${(s.maxDD * 100).toFixed(0).padStart(5)}% | hit ${(s.hit * 100).toFixed(1)}% | t ${s.t.toFixed(2)}`;
  console.log(`  ${name}`);
  console.log(`     ALL  : ${f(A)}`);
  console.log(`     train: ${f(Tr)}`);
  console.log(`     TEST : ${f(Te)}`);
  console.log(`     verdict: ${Tr.sharpe > 0.3 && Te.sharpe > 0.3 ? "BOTH halves positive — worth a hard look" : "fails (needs train>0.3 AND test>0.3)"}`);
}

async function main() {
  console.log(`XS lab — ${UNIVERSE.length} coins, ${new Date(START).toISOString().slice(0, 10)}..${new Date(END).toISOString().slice(0, 10)}`);
  console.log(`rebalance ${REB}h | momentum L=${L}h | legs ${(FRAC * 100).toFixed(0)}% each side | cost ${(COST_SIDE * 1e4).toFixed(0)}bps/side (pessimistic)\n`);
  const coins = [];
  for (const s of UNIVERSE) {
    const kl = await fetchKlines(s); const fu = await fetchFunding(s);
    coins.push({ s, kl, hf: buildHourlyFunding(kl, fu), map: new Map(kl.map((r, i) => [r.t, i])) });
  }
  let common = coins[0].kl.map((r) => r.t).filter((t) => coins.every((c) => c.map.has(t)));
  common.sort((a, b) => a - b);
  const C = coins.length, T = common.length;
  console.log(`\naligned timeline: ${T} common hourly bars across all ${C} coins (${new Date(common[0]).toISOString().slice(0,10)}..${new Date(common[T-1]).toISOString().slice(0,10)})\n`);
  const close = coins.map((c) => common.map((t) => c.kl[c.map.get(t)].c));
  const fund = coins.map((c) => common.map((t) => c.hf[c.map.get(t)] || 0));

  report("XS-CARRY (long low funding / short high funding, $-neutral)", runXS(close, fund, T, C, "carry"));
  console.log("");
  report(`XS-MOM (long top / short bottom by ${L}h return, $-neutral)`, runXS(close, fund, T, C, "mom"));
  console.log("");
  report("RANDOM null (shuffled legs — should be ~0)", runXS(close, fund, T, C, "rand"));
}
main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
