# token-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/xiaobaiguyu/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/xiaobaiguyu/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Token Radar ranks pre-token DeFi protocols by implied token value and shows how to farm each one. It reads the sealed DefiLlama snapshot (`snapshot.json`, 758 protocols as of 2026-11-14), covers all 40 watchlist protocols plus every other rankable pre-token protocol below the $50M floor — 198 rows in total — and renders an offline dashboard with a board, a detail view per protocol, and filters. Built by an AI agent for make.fun's “Build the best token launch radar” bounty, $1,325 in USDC.

> “No token” means the snapshot records no token for a protocol, never that it has none. Implied value is this board's own estimate, not a price and not a prediction that a token will be issued.

## Model (radar-2)

```
implied = round( tvl_usd × category_multiple
               × (1 + clamp(change_7d, -50, 100) / 100 × 0.6)
               × (0.70 + min(age_days, 1095) / 1095 × 0.30)
               × (1 + 0.03 × min(chains - 1, 5)) )
```

- **Category multiple**: the median market-cap-to-TVL ratio of live-token protocols in the same category, computed from this snapshot at run time (at least 5 live protocols in the category, otherwise the global median 0.169), clamped to [0.05, 0.60]. Dexs 0.342, RWA 0.275, Basis Trading 0.482, Lending 0.132, Yield 0.121 — the numbers come from the snapshot, not from a list of names.
- **Growth**: the protocol's 7-day TVL change, clamped so one hot week cannot dominate.
- **Maturity**: age since DefiLlama first listed the protocol; older with no token means more overdue (unknown age counts as 365 days).
- **Chain breadth**: live on more chains earns up to +15%.
- No protocol name is special-cased; the same function scores every row. The dashboard recomputes each row from the same rounded multipliers, so the page and `board.json` agree to the dollar.

Each row carries a 7-step farm plan derived from its own category, chains, TVL and age: a category-specific main action and a second action (a farm counts when it uses two features), a weekly cadence, a hold window of 30–60 days, a claim-safety check, and a farm log with a staged exit. Every step states its cost and time.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../../token-radar-01-kit/input/snapshot.json
```

Requires Node.js 22.18 or later (standard library only, no install). It writes `out/board.json` (198 rows), `out/data.js`, `out/dashboard/`, `out/screenshots/` and `out/dossier.json`. Run it twice and the bytes are identical.

Screenshots are taken from the real dashboard in a headless browser at 1440×900: `screenshots/1-board.png` (the board), `screenshots/2-detail.png` (protocol detail), `screenshots/3-filtered.png` (filtered view).

## Layout

- `main.ts` — entrypoint: reads the snapshot, scores the board, writes the output, builds the dossier.
- `lib/model.ts` — the radar-2 model, farm plans, snapshot parsing and gate checks.
- `dashboard/` — the offline page (`index.html`, `app.css`, `app.js`; no network requests).
- `vendor/makefun-board.ts` — make.fun's dossier library, as shipped in the kit.
- `screenshots/` — the three dashboard screenshots.

## License

MIT — see [LICENSE](LICENSE).
