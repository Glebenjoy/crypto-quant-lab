/**
 * Polymarket calibration / favorite-longshot test (historical, honest).
 *
 * Thesis (favorite-longshot bias, FLB): longshots (low implied prob) are
 * OVER-priced and favorites (high implied) are UNDER-priced. If true, buying
 * favorites has positive EV and buying longshots negative.
 *
 * Method (record-from-history, no look-ahead):
 *   1. Page Gamma for RESOLVED binary markets; outcome = which side settled to 1.
 *   2. For each, pull CLOB daily price history; read implied prob of YES at a
 *      fixed LEAD time before resolution (default 7 days) — the price you could
 *      actually have traded at, not the settlement jump.
 *   3. Calibrate: bucket implied-YES into deciles, compare to realized YES freq.
 *   4. Strategy EV net of cost: buy the FAVORITE side (implied>THR) hold to
 *      resolution; compare to buying longshots. Conservative slippage applied.
 *
 * Run: node quant-lab/pm-calibration.mjs
 *   env: LEAD_DAYS, MIN_VOL, MAX_MARKETS, SLIP_C (slippage in cents), FAV_THR
 */
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
const __dir = dirname(fileURLToPath(import.meta.url));
const PM = join(__dir, "data", "pm");
mkdirSync(PM, { recursive: true });

const GAMMA = "https://gamma-api.polymarket.com";
const CLOB = "https://clob.polymarket.com";
const LEAD_DAYS = +(process.env.LEAD_DAYS || 7);
const MIN_VOL = +(process.env.MIN_VOL || 20000);
const MAX_MARKETS = +(process.env.MAX_MARKETS || 1200);
const SLIP_C = +(process.env.SLIP_C || 1) / 100; // slippage in dollars (1c default)
const FAV_THR = +(process.env.FAV_THR || 0.85);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parse = (x) => { try { return JSON.parse(x); } catch { return x; } };
async function j(url) {
  for (let a = 0; a < 3; a++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(30000) }); if (r.ok) return r.json(); if (r.status === 429) { await sleep(1500); continue; } throw new Error(`HTTP ${r.status}`); }
    catch (e) { if (a === 2) throw e; await sleep(800); }
  }
}

async function collectMarkets() {
  const cache = join(PM, "markets.json");
  if (existsSync(cache)) return JSON.parse(readFileSync(cache, "utf8"));
  const out = [];
  for (let off = 0; off < 20000 && out.length < MAX_MARKETS; off += 500) {
    const page = await j(`${GAMMA}/markets?closed=true&limit=500&offset=${off}&order=volumeNum&ascending=false`);
    if (!page || !page.length) break;
    for (const m of page) {
      const o = parse(m.outcomes), p = parse(m.outcomePrices), tok = parse(m.clobTokenIds);
      if (!(Array.isArray(o) && o.length === 2 && Array.isArray(p) && p.length === 2 && Array.isArray(tok) && tok.length === 2)) continue;
      const winIdx = +p[0] === 1 ? 0 : +p[1] === 1 ? 1 : -1;
      if (winIdx < 0) continue;
      const vol = +m.volumeNum || 0;
      if (vol < MIN_VOL) continue;
      const end = Date.parse(m.endDate || m.endDateIso || m.closedTime);
      if (!end) continue;
      const uma = parse(m.umaResolutionStatuses) || [];
      const disputed = Array.isArray(uma) && uma.some((s) => String(s).includes("disputed"));
      out.push({ id: m.id, q: String(m.question).slice(0, 80), yesTok: tok[0], winYes: winIdx === 0 ? 1 : 0, end, vol, disputed });
    }
    process.stdout.write(`\r  collected ${out.length} resolved-binary markets (offset ${off})   `);
    await sleep(120);
  }
  console.log("");
  writeFileSync(cache, JSON.stringify(out));
  return out;
}

async function history(token) {
  const cache = join(PM, `h-${token}.json`);
  if (existsSync(cache)) return JSON.parse(readFileSync(cache, "utf8"));
  const h = await j(`${CLOB}/prices-history?market=${token}&interval=max&fidelity=1440`);
  const pts = (h && h.history) || [];
  writeFileSync(cache, JSON.stringify(pts));
  await sleep(80);
  return pts;
}
function impliedAt(pts, endMs, leadDays) {
  if (!pts.length) return null;
  const target = endMs / 1000 - leadDays * 86400;
  let best = null;
  for (const pt of pts) { if (pt.t <= target) best = pt; else break; }
  return best ? best.p : null;
}

function wilson(k, n) { // 95% CI for a proportion
  if (!n) return [0, 0];
  const z = 1.96, ph = k / n, d = 1 + z * z / n;
  const c = (ph + z * z / (2 * n)) / d;
  const hw = (z * Math.sqrt(ph * (1 - ph) / n + z * z / (4 * n * n))) / d;
  return [c - hw, c + hw];
}

async function main() {
  console.log(`Polymarket FLB/calibration — lead ${LEAD_DAYS}d, minVol $${MIN_VOL}, max ${MAX_MARKETS} markets, slip ${SLIP_C * 100}c\n`);
  const markets = await collectMarkets();
  console.log(`markets: ${markets.length} (disputed: ${markets.filter((m) => m.disputed).length})`);

  // pair (impliedYes, winYes)
  const rows = [];
  let done = 0, noHist = 0;
  for (const m of markets) {
    let pts; try { pts = await history(m.yesTok); } catch { pts = []; }
    const imp = impliedAt(pts, m.end, LEAD_DAYS);
    done++;
    if (done % 50 === 0) process.stdout.write(`\r  priced ${done}/${markets.length}   `);
    if (imp == null || imp <= 0 || imp >= 1) { noHist++; continue; }
    rows.push({ imp, win: m.winYes, vol: m.vol, disputed: m.disputed });
  }
  console.log(`\nusable: ${rows.length} markets with a tradeable implied price at ${LEAD_DAYS}d lead (skipped ${noHist} no/edge history)\n`);
  if (rows.length < 30) { console.log("too few — loosen MIN_VOL or LEAD_DAYS"); return; }

  // ---- Calibration table (deciles of implied YES) ----
  console.log("=== CALIBRATION (implied YES vs realized YES) ===");
  console.log("bucket        n   avgImplied  realized   gap(real-impl)   95% CI");
  const clean = rows.filter((r) => !r.disputed);
  for (let b = 0; b < 10; b++) {
    const lo = b / 10, hi = (b + 1) / 10;
    const g = clean.filter((r) => r.imp >= lo && r.imp < hi);
    if (!g.length) continue;
    const ai = g.reduce((a, r) => a + r.imp, 0) / g.length;
    const k = g.filter((r) => r.win).length;
    const real = k / g.length;
    const [cl, ch] = wilson(k, g.length);
    const gap = real - ai;
    console.log(`${lo.toFixed(1)}-${hi.toFixed(1)}  ${String(g.length).padStart(5)}   ${ai.toFixed(3).padStart(8)}   ${real.toFixed(3).padStart(7)}   ${(gap >= 0 ? "+" : "") + gap.toFixed(3)}        [${cl.toFixed(2)},${ch.toFixed(2)}]`);
  }

  // ---- Strategy EV net of cost ----
  // Buy the FAVORITE side at lead time, hold to resolution. Favorite = implied>FAV_THR (buy YES)
  // or implied<1-FAV_THR (buy NO at price 1-imp). Payoff 1 if that side wins, else 0.
  function evFavorite(set) {
    const trades = [];
    for (const r of set) {
      if (r.imp >= FAV_THR) { const price = r.imp + SLIP_C; if (price >= 1) continue; trades.push((r.win ? 1 : 0) - price); } // buy YES favorite
      else if (r.imp <= 1 - FAV_THR) { const price = (1 - r.imp) + SLIP_C; if (price >= 1) continue; trades.push((r.win ? 0 : 1) - price); } // buy NO favorite
    }
    return trades;
  }
  function evLongshot(set) {
    const trades = [];
    for (const r of set) {
      if (r.imp <= 1 - FAV_THR) { const price = r.imp + SLIP_C; if (price <= 0 || price >= 1) continue; trades.push((r.win ? 1 : 0) - price); } // buy YES longshot
      else if (r.imp >= FAV_THR) { const price = (1 - r.imp) + SLIP_C; if (price <= 0 || price >= 1) continue; trades.push((r.win ? 0 : 1) - price); } // buy NO longshot
    }
    return trades;
  }
  const summarize = (name, trades) => {
    if (!trades.length) { console.log(`  ${name}: no trades`); return; }
    const n = trades.length, mean = trades.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(trades.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
    const t = sd > 0 ? mean / (sd / Math.sqrt(n)) : 0;
    console.log(`  ${name}: n=${n}  avg P&L/trade=${(mean * 100).toFixed(2)}c per $1  t=${t.toFixed(2)}  ${mean > 0 && Math.abs(t) > 1.96 ? "<- positive & significant" : ""}`);
  };
  console.log(`\n=== STRATEGY EV (net of ${SLIP_C * 100}c slippage; favorite thr=${FAV_THR}) ===`);
  summarize(`Buy FAVORITE (implied>${FAV_THR})`, evFavorite(clean));
  summarize(`Buy LONGSHOT (implied<${(1 - FAV_THR).toFixed(2)})`, evLongshot(clean));
  console.log(`\n(clean = excludes disputed markets; ${clean.length} of ${rows.length})`);
}
main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
