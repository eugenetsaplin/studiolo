# Who plays better: two control variates, measured on five games

14 December 2026. Rules revision 14. The engine, the bots and the rule files were not changed; the scripts and the rows of every deal are in this folder.

Note: the measure was taken at rules revision 14. Revision 15, of the same day, changed the count of Venticinque for two: the dealer's discard is now out of the count. The Venticinque rows below are those of revision 14, and the files of the repository now give other results for that game. No played rule of the other four games changed.

The question is in [`QUESTIONS.md`](../../../QUESTIONS.md), section 3: «How do you tell who plays better?»

## The question

A mathematician proposed two ways to compare players of a card game with hidden cards with fewer games:

1. **Baseline** (J. Davidson, C. Archibald, M. Bowling, «Baseline: Practical Control Variates for Agent Evaluation in Zero-Sum Domains», AAMAS 2013, pp. 1005–1012): on the same deals a control bot plays itself; its result on each deal is a control variate for the candidate's result on that deal.
2. **A model of the deal** (after A. N. Angelopoulos, J. C. Duchi, T. Zrnic, «PPI++: Efficient Prediction-Powered Inference», arXiv:2311.01453): a model predicts the result from the initial deal; the prediction is the control variate, and its mean comes from many deals that are dealt but not played.

We measured by what factor each narrows the 95 % interval, at the same number of candidate games, when every deal is played once. That is the setting of live players: a person cannot play the same deal from both seats.

**The measure, fixed before the run:** k = half-width of the plain 95 % interval divided by the half-width with the control variate. A method was to be called useful if k ≥ 1.3 in at least three of the five games. We did not say beforehand which estimator of a method counts, so all of them are given.

## The setup

- Five games of two seats: `sedici_2`, `trentuno`, `venticinque`, `morto`, `baronetti`. 1,000 deals each, seed `cv-2026-12`. The candidate sits at one seat per deal; seats and dealers are balanced (250 deals in each of the four cells).
- Opponent and control bot: the library level `normal`. Candidates: the bot of [`solutions/001-stronger-opponent/outside-check/`](../../001-stronger-opponent/outside-check/REPORT.md), the level `easy`, and the random robot.
- Y = the candidate's result (1 win, 0.5 tie or no winner, 0 loss), B = the result of `normal` at the candidate's seat against `normal`, same deal. With balanced seats and this scoring E[B] = 0.5 exactly; the same symmetry gives E[margin_B] = 0.
- Estimators: `coef1` = mean(Y − B) + 0.5; `crossB` = mean(Y) − c·(mean(B) − 0.5), with c fitted by 5-fold cross-fitting; `model` = the same with the prediction f of an ordinary least squares model of B (13 features of the initial deal: card points, trumps, highest trump, kings, the Fool and trump 1 for each seat, and who deals), fitted on 2,000 other control games, its mean taken from 20,000 dealt-only deals, with the uncertainty of that mean in the variance; `both` = B and f together.
- Random numbers: the two games of a deal share the deal, the seats, the dealer and the opponent's seed for each decision. The streams line up only while the two games make the same moves.

## Results: the share of games won

k for each estimator; the outside-check bot is the candidate.

| Game | Plain share | corr(Y,B) | coef1 | crossB | model | both |
|---|---|---|---|---|---|---|
| sedici_2 | 0.487 ± 0.031 | 0.84 | 1.79 | 1.86 | 1.08 | 1.87 |
| trentuno | 0.543 ± 0.031 | 0.69 | 1.26 | 1.37 | 1.06 | 1.40 |
| venticinque | 0.564 ± 0.031 | 0.68 | 1.25 | 1.37 | 1.39 | 1.50 |
| morto | 0.606 ± 0.030 | 0.59 | 1.09 | 1.24 | 1.28 | 1.35 |
| baronetti | 0.699 ± 0.028 | 0.41 | 0.88 | 1.09 | 1.21 | 1.22 |

The bootstrap 95 % intervals of k (2,000 resamples of deals) are within about ±0.1 of these values; all are in `RESULT.json`. By the rule fixed beforehand: `coef1` 1 game of 5; `crossB` 3 of 5, narrowly (the lower ends at trentuno and venticinque are 1.31 and 1.30); `model` 1 of 5; `both` 4 of 5.

## Results: the margin in points

| Game | corr(margin_Y, margin_B) | crossB | model | both |
|---|---|---|---|---|
| sedici_2 | 0.90 | 2.34 | 1.17 | 2.37 |
| trentuno | 0.81 | 1.72 | 1.13 | 1.74 |
| venticinque | 0.87 | 2.04 | 1.95 | 2.25 |
| morto | 0.79 | 1.63 | 1.61 | 1.78 |
| baronetti | 0.64 | 1.30 | 1.47 | 1.51 |

## Other candidates on the same deals

The control games, the model and its mean are reused. Each cell: plain share / corr(Y,B) / k `crossB` / k `both`.

| Game | outside-check bot | `easy` | random robot |
|---|---|---|---|
| sedici_2 | 0.487 / 0.84 / 1.86 / 1.87 | 0.385 / 0.72 / 1.44 / 1.47 | 0.321 / 0.68 / 1.36 / 1.37 |
| trentuno | 0.543 / 0.69 / 1.37 / 1.40 | 0.320 / 0.53 / 1.18 / 1.20 | 0.243 / 0.46 / 1.13 / 1.15 |
| venticinque | 0.564 / 0.68 / 1.37 / 1.50 | 0.271 / 0.52 / 1.17 / 1.28 | 0.179 / 0.47 / 1.13 / 1.19 |
| morto | 0.606 / 0.59 / 1.24 / 1.35 | 0.256 / 0.45 / 1.12 / 1.23 | 0.179 / 0.35 / 1.07 / 1.16 |
| baronetti | 0.699 / 0.41 / 1.09 / 1.22 | 0.190 / 0.31 / 1.05 / 1.14 | 0.102 / 0.28 / 1.04 / 1.10 |

For the margin, k `both` is 1.82, 1.48, 1.78, 1.62, 1.40 for `easy` and 1.75, 1.47, 1.59, 1.49, 1.39 for the random robot (same order of games). With coefficient 1 the baseline is worse than the plain estimate for the weak candidates (down to 0.60).

## What the numbers say

- Both methods work, and they complement each other: together they are never worse than the better of the two.
- The baseline helps most when the candidate plays like the control bot (sedici_2) and least when it is far from it, stronger or weaker.
- The model helps where the whole hand is dealt at the start (venticinque, morto, baronetti) and hardly at all where cards are drawn from a stock (sedici_2, trentuno). It loses less than the baseline when the candidate moves away from the control bot.
- The coefficient must be fitted. With coefficient 1 the baseline can widen the interval.
- The margin is a better quantity to measure than the share: the gains are larger for every candidate.
- An illustration: at sedici_2 the plain share on these 1,000 deals is 0.487; the control games at the candidate's seat won only 0.460 (2.5 standard errors below 0.5: an unlucky set of deals). The corrected estimate is 0.521 ± 0.017, the number that card 001 has on another seed.

## Cost

Variance falls by k². The price is one control game per candidate game, and for the model 2,000 control games per game, once. In CPU seconds for 1,000 games (sedici_2, trentuno, venticinque, morto, baronetti): candidate 424, 2,195, 3,861, 3,970, 8,049; control 731, 3,179, 6,805, 6,193, 16,481; training 1,409, 5,885, 13,040, 11,745, 33,256. For a comparison of two bots at equal CPU time the gain is small or none. For live players the control games cost only machine time, and one bank of control games serves every player who meets the same deals.

## What was checked

- With `normal` itself as the candidate and the same seeds, the candidate game equals the control game on 200 of 200 deals. Through the lab's module path a bot receives a hashed seed, and the two games then agree on 176 of 200: a module bot never shares random numbers with the control game.
- Seats and dealers are balanced in every game; only morto has ties or hands with no winner (15 of 1,000).
- The plain shares are in the region of the numbers of card 001 on another seed (0.521, 0.572, 0.584, 0.549, 0.693).
- A separate review of the code and of the statistics of sedici_2 found no defect that changes the result. We recomputed the baseline estimators for all five games, and four cells of the other candidates, with a separate script: the numbers agree.
- Played again from this folder, the first 40 deals of sedici_2 give the stored rows, candidate and control, row for row.

## What was not checked, and limits

- One seed and 1,000 deals per game. The widths of the intervals were compared; how often they cover the true value was not.
- The candidates are programs. A person's result is probably less tied to the control game than a bot's; this was not measured. `easy` and the random robot also share part of their random numbers with the control game, which a person does not.
- The correction is tied to the opponent: it applies to games against the bot that plays the control games.
- Inside the bootstrap the folds are reassigned on resampled deals, so a repeated deal can sit in two folds: the intervals of k are slightly optimistic.
- The model has 13 hand-made features; a richer model was not tried. The cyclic mode of the lab was not run alongside.

## Files and commands

- `run.mjs`, `worker.mjs`, `pool.mjs`, `cv.mjs`, `analyze.mjs`: the first run and its statistics.
- `run_candidates.mjs`, `analyze_candidates.mjs`: the other candidates.
- `check_a.mjs`, `bcheck.mjs`, `sanity50.mjs`, `normal_bot.mjs`: the checks.
- `rows_<game>.json`: the raw rows of a game (candidate games, control games, 2,000 training games, the features of 20,000 dealt-only deals). `rows_<game>__easy.json`, `rows_<game>__random.json`: the other candidates. `perdeal_<game>.json`: one row per deal with Y, the margin, B, its margin, the features and the predictions.
- `RESULT.json`, `RESULT_candidates.json`: the numbers of the tables with their bootstrap intervals. `check_a.json`, `bcheck.json`, `sanity50.json`: the checks.

Run in this folder, with Node 24 and nothing to install:

```
node analyze.mjs              # the statistics, from the stored rows: a few seconds
node analyze_candidates.mjs
node run.mjs --force          # plays everything again: 2 h 44 min on 12 threads here
node run_candidates.mjs --force   # the other candidates: about 49 minutes
```

Both run scripts skip a game whose rows exist; `--force` plays it again. Flags: `--games`, `--deals`, `--train`, `--unlabeled`, `--threads`, `--boot`, `--skip-play`.
