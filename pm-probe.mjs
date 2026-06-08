/**
 * Polymarket data probe — resolve the unknowns BEFORE building the calibration test.
 * Q1: Does Gamma give resolved binary markets with a derivable outcome? (final outcomePrices)
 * Q2: Does CLOB /prices-history return usable daily history for a resolved market's token?
 *     (needed to read the implied prob at a lead time before resolution)
 */
const GAMMA = "https://gamma-api.polymarket.com";
const CLOB = "https://clob.polymarket.com";

async function j(url, opts) {
  const r = await fetch(url, { signal: AbortSignal.timeout(30000), ...opts });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url.slice(0, 100)}`);
  return r.json();
}
const parse = (x) => { try { return JSON.parse(x); } catch { return x; } };

async function main() {
  console.log("=== Q1: Gamma resolved markets ===");
  // closed, resolved, binary, sorted by volume
  const mkts = await j(`${GAMMA}/markets?closed=true&limit=8&order=volumeNum&ascending=false`);
  console.log(`got ${mkts.length} markets. Sample fields of [0]:`, Object.keys(mkts[0]).join(", "));
  let resolvedBinary = [];
  for (const m of mkts) {
    const outcomes = parse(m.outcomes);
    const prices = parse(m.outcomePrices);
    const tokens = parse(m.clobTokenIds);
    const isBinary = Array.isArray(outcomes) && outcomes.length === 2;
    const settled = Array.isArray(prices) && prices.some((p) => +p === 1) && prices.some((p) => +p === 0);
    console.log(`\n  Q: ${String(m.question).slice(0, 70)}`);
    console.log(`     outcomes=${JSON.stringify(outcomes)} finalPrices=${JSON.stringify(prices)} binary=${isBinary} settled=${settled}`);
    console.log(`     umaStatus=${m.umaResolutionStatuses ?? m.umaResolutionStatus} end=${m.endDate} vol=${m.volumeNum ?? m.volume}`);
    console.log(`     clobTokenIds=${Array.isArray(tokens) ? tokens.map((t) => String(t).slice(0, 14) + "..") : tokens}`);
    if (isBinary && settled && Array.isArray(tokens)) resolvedBinary.push({ m, outcomes, prices, tokens });
  }

  console.log(`\n=== Q2: CLOB prices-history for a resolved binary market's YES token ===`);
  if (!resolvedBinary.length) { console.log("no resolved binary market found to test"); return; }
  const { m, tokens, prices } = resolvedBinary[0];
  const yesTok = tokens[0];
  console.log(`market: ${String(m.question).slice(0, 70)} | final=${JSON.stringify(prices)} | token0=${String(yesTok).slice(0, 18)}..`);
  for (const fidelity of [1440, 60]) {
    try {
      const h = await j(`${CLOB}/prices-history?market=${yesTok}&interval=max&fidelity=${fidelity}`);
      const pts = h.history || h;
      const n = Array.isArray(pts) ? pts.length : 0;
      console.log(`  fidelity=${fidelity}min -> ${n} points` + (n ? ` | first=${JSON.stringify(pts[0])} last=${JSON.stringify(pts[n - 1])}` : ""));
      if (n) {
        const span = (pts[n - 1].t - pts[0].t) / 86400;
        console.log(`     span ~${span.toFixed(0)} days; mid-life price ~${pts[Math.floor(n / 2)].p}`);
      }
    } catch (e) { console.log(`  fidelity=${fidelity} -> ERROR ${e.message}`); }
  }

  console.log(`\n=== Q3: how many resolved binary markets can we page? (sample 2 pages) ===`);
  let total = 0, binResolved = 0;
  for (let off = 0; off < 1000; off += 500) {
    const page = await j(`${GAMMA}/markets?closed=true&limit=500&offset=${off}&order=volumeNum&ascending=false`);
    total += page.length;
    for (const mm of page) {
      const o = parse(mm.outcomes), p = parse(mm.outcomePrices);
      if (Array.isArray(o) && o.length === 2 && Array.isArray(p) && p.some((x) => +x === 1)) binResolved++;
    }
    if (page.length < 500) break;
  }
  console.log(`  scanned ${total} closed markets -> ${binResolved} are resolved-binary with a clear winner`);
}
main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
