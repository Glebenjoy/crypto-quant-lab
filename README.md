# crypto-quant-lab

Honest, cost-aware, multiple-testing-aware backtests for crypto perps and prediction
markets. Built to answer one question without fooling myself: **do simple mechanical
retail edges actually survive?**

Spoiler: mostly no. That's the point. Knowing it in a day for $0 beats months of
paper trading or real losses.

## What it tests

- **Perps (Binance USDⓈ-M, free public data):** time-series momentum, funding-rate
  mean-reversion, and dollar-neutral cross-sectional carry + momentum.
- **Polymarket:** favorite-longshot / calibration on resolved binary markets (daily
  implied-probability history vs actual resolution).

## Findings (3.4 years, 2023–2026)

| strategy | verdict |
|---|---|
| time-series momentum | **dead** — in-sample only; flips negative out-of-sample. It's just beta to a coin that pumped. |
| funding mean-reversion | **dead** — looked great on BTC, negative on ETH/SOL OOS. Lucky-1-of-N, t≈0.8. |
| cross-sectional momentum | **dead** — train ≈ 0. |
| **cross-sectional funding carry (weekly)** | **weak-but-live** — positive in both train and test, survives pessimistic cost, beats a random null by ~1.2 Sharpe. BUT Sharpe ~0.5, below significance (t≈0.8–1.1). Status: forward-test, don't bet. |
| Polymarket favorite-longshot | **dead** — market is well-calibrated at the extremes; both favorites and longshots lose after slippage. |

## Methodology (why most backtests lie, and how this avoids it)

- **Record-forward, no look-ahead.** Three timestamps; a signal only reads data with `event_time ≤ decision_time`.
- **Benchmark vs the SAME-window baseline**, never the all-window number. (That single apples-to-oranges bug manufactures most fake "it beats the market" claims.)
- **Require train AND test positive** to mean anything.
- **Pessimistic costs from bar one:** taker fees + slippage + funding accrual. Mid-price P&L is banned.
- **Multiple-testing aware.** ~45 trials → you expect 2–3 false positives by chance. Bonferroni needs t≈3.3; nothing here cleared it.

## Run

```bash
node backtest.mjs        # per-coin: time-series momentum + funding mean-reversion
node xsection.mjs        # dollar-neutral cross-sectional carry + momentum
node pm-calibration.mjs  # Polymarket calibration / favorite-longshot
```

Plain Node 18+, **no dependencies, no API keys** (public Binance + Polymarket APIs).
Data is cached under `data/` (gitignored). All scripts are env-parameterized — see the
header of each file.

## Why I built this

I'm an AI engineer who builds crypto-AI and MCP tools. This is the honest version of
"can you beat the market" — most people sell you the fantasy; here's the data instead.

- MCP servers (DexScreener, DefiLlama, Hyperliquid): https://github.com/Glebenjoy
- Hire me: https://www.upwork.com/freelancers/~01946645ed245c263d

## License

MIT
