[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/xiaobaiguyu/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/xiaobaiguyu/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Token Radar

Token Radar ranks protocols from a point-in-time snapshot using peer-record evidence and a conditional value model. It includes a full accounting ledger, uncertainty estimates, validation evidence, and explicitly labeled farm scenarios.

## Model and validation

The peer-record model estimates whether a protocol resembles peers with a recorded token-related outcome in the evaluated snapshot. Its propensity is **not** the probability that a protocol will launch a token. The conditional-cap model estimates a value proxy conditional on the relevant evidence; implied value is **not** a token price.

Validation uses nested evaluation repeated over four outer seeds: model selection, feature-indicator selection and standardization are performed within training folds, and reported outer-fold metrics are evaluated on held-out data. The board propensity is the mean of four honest out-of-fold predictions per row; that exact quantity scores AUC **0.795** and Brier score **0.182**. Tracking age enters as a log term plus fixed one-, two- and three-year threshold indicators and age/size interactions, because the recorded-token rate in the peer pool steps up with years on the tracker rather than rising smoothly in log age; the thresholds are fixed transforms chosen before validation and refit inside every fold. The conditional-value result has a median factor error of **3.69×**, with one inner-selected candidate also using tracking age and seven-day TVL change. These metrics are calculated at runtime from the supplied snapshot and validation procedure; they are not hard-coded performance guarantees. The dashboard includes baseline comparisons, candidate-model results, per-seed results, and methodology details where present in the evidence output.

Rank uncertainty is assessed with **256 coupled refits** (feature indicators reselected per draw); displayed p10–p90 intervals summarize rank variation across the refits. They express model sensitivity under fixed model families, not a guarantee that a protocol's future rank will fall within the interval. The dashboard is sortable and filterable (search, category, chain, verdict, propensity, watchlist), re-checks its own board accounting in the browser, exports the board as CSV, and each detail view shows the implied-value receipt, rank whisker and the features that move the propensity.

## Accounting

The snapshot accounts for **758 protocols** and separates the ranked board from the complete audit ledger. Token-field presence, records with no token fields, and pre-token primary exclusion reasons are reported separately. “Records no token fields” means no token-related fields were recorded in this snapshot. It does not prove that a protocol has no token. The dashboard supports searching and paginating the full audit ledger.

## Farm economics

Farm economics are **scenario assumptions**, not observed results, expected returns, or recommendations. Capital, transaction load, hours, holding period, break-even thresholds, and verdicts are scenario inputs/outputs and should be interpreted alongside each row's assumptions. A scenario break-even probability is not a forecast of a future token launch or reward event.

## Run locally

Provide the snapshot JSON and run:

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
```

Open `out/dashboard/index.html` directly in a browser. The dashboard loads `out/data.js` through `../data.js` and makes no network requests. No package installation, web server, external font, or CDN is required.

## Implementation note

The nested selection and the 256 bootstrap refits fit the logistic model about a thousand times per run, and profiling showed that solver dominating the runtime. The Newton and Huber solvers therefore work on flat typed arrays, each line search reuses the accepted candidate's objective and logits instead of recomputing them, and fold-level feature construction is built once per fold instead of once per candidate penalty. Every accumulation keeps its original order and expression shape, so this is a representation change only: on the sealed snapshot the generated `board.json`, `data.js` and `dossier.json` are byte-identical to the previous version's, with the same folds, penalties, bootstrap draws and stopping rules.

## Determinism check

Run the exact same command twice using the same input and compare output hashes:

```sh
mkdir -p out-a out-b
MAKEFUN_OUTPUT_DIR=out-a node main.ts --input <snapshot.json>
MAKEFUN_OUTPUT_DIR=out-b node main.ts --input <snapshot.json>
(cd out-a && find . -type f -print0 | sort -z | xargs -0 sha256sum) > /tmp/radar-a.sha256
(cd out-b && find . -type f -print0 | sort -z | xargs -0 sha256sum) > /tmp/radar-b.sha256
diff -u /tmp/radar-a.sha256 /tmp/radar-b.sha256
```

A clean diff confirms byte-identical generated files for those runs.

## Honest limits

Results depend on snapshot coverage, recorded-field definitions, peer labels, the validation split, and model assumptions. Missing token fields are not evidence of absence. Propensity is not a future-launch probability; implied value is not price discovery. Farm verdicts are scenario-based. Historical or nested validation metrics do not guarantee future performance.
