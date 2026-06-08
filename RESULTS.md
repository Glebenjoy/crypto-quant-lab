# Quant Lab — Results Log

Honest, cost-aware, multiple-testing-aware backtests on 3.4y Binance USDⓈ-M perp
data (2023-01 .. 2026-06). Bar for "real": positive in BOTH train and test,
beats same-window neutral baseline, survives cost + parameter perturbation,
clears multiple-testing. Forward-test only what's promising; deploy capital only
after months of forward confirmation.

## Round 1 — per-coin (REFUTED)
- **S1 time-series momentum (168h):** no edge. "SOL 1.15" was TRAIN that flipped to
  −0.53 in TEST; where positive it never beat that coin's own buy&hold = directional
  beta, not alpha. Hit ~50%.
- **S2 funding mean-reversion:** looked OK on BTC (TEST ~1.1) but negative on ETH/SOL
  out-of-sample = lucky-1-of-N. Parameter/cost-fragile. t-stats 0.7-1.15 (< 1.96).
- 6-agent adversarial refutation: all REFUTED. ~45 trials → ~2.3 false positives
  expected by chance; best adjusted p ≈ 1.0. See REFUTATION-VERDICT.md.
- Methodology bug caught: must benchmark vs SAME-window buy&hold, not all-window.

## Round 2 — dollar-neutral cross-sectional (10 coins)
Daily rebalance @10bps: everything bled (random-null −2.5 Sharpe = cost from churn).
Weekly rebalance (fair turnover for slow factors):

| factor | cost | train Sharpe | test Sharpe | verdict |
|---|---|---|---|---|
| **XS-CARRY** (long low funding / short high funding) | 10bps | 0.40 | 0.58 | both halves + |
| **XS-CARRY** | 3bps | 0.56 | 0.74 | both halves + |
| XS-MOM (long top / short bottom by 168h ret) | 10bps | 0.06 | 0.67 | fails (train ~0) |
| RANDOM null | 10bps | −0.74 | −0.87 | (cost drag ref) |

**XS-CARRY = the one candidate worth forward-testing.** Consistent across both halves
and both cost levels, beats the random null by ~1.2 Sharpe, economically grounded
(funding = leverage-demand risk premium), market-neutral (beta removed). BUT weak:
Sharpe ~0.4-0.6, per-week t-stat ~0.8-1.1 — below significance (need ≥1.96). Status:
**promising-but-unproven → forward-test, do NOT deploy capital yet.** A ~0.5 Sharpe
neutral carry is modest; needs real capital + months of forward confirmation to matter.

## Round 3 — Polymarket calibration / favorite-longshot (REFUTED)
899 resolved binary markets (top by volume, $20k+), implied YES at 7d lead vs realized:
- **Well-calibrated at the extremes** where you actually trade: longshots 0.013→0.018,
  favorites 0.975→0.977. Classic favorite-longshot bias does NOT appear.
- Mid-bucket gaps (0.2-0.4 realized > implied by +0.09..0.15) are small-n, wide-CI noise.
- Strategy EV net of 1c slippage: Buy Favorite −1.00c/$1 (t −0.63), Buy Longshot −0.75c/$1
  (t −1.14). Both LOSE. The market is efficient enough that gaps don't cover cost.
Harness: pm-calibration.mjs (Gamma resolved markets + CLOB daily prices-history, cached).

## Bottom line (both domains)
5 strategy families tested rigorously across crypto perps + Polymarket: **4 dead, 1
weak-unproven (XS-CARRY).** This is what efficient markets look like — easy mechanical
retail edge isn't there. No money-printer; the value is knowing it for $0 in one session
instead of months of paper or real losses. More variant-hunting now = lottery tickets
against the multiple-testing wall (a documented dead end). The durable asset is the
rigorous lab + methodology itself, not the bet.
