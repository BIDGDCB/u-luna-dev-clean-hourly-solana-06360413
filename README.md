# Clean Hourly Solana Paper Bot

Deterministic paper-trading bot for make.fun's `bars-replay/v1` hourly Solana
template. Trend-filtered (EMA + trailing return), inverse-volatility weighted,
breadth-scaled exposure, 24% per-symbol cap, 6%/8% risk exits with cooldowns,
12-bar rebalances. Paper money only; no real funds, keys, network, clock, or
randomness. Entry point: `main.ts` (Node 22), protocol shim in
`vendor/makefun-bars.ts`.
