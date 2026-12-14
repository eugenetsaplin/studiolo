# 001. A stronger opponent: a solution

This is a bot for the five two-player games that [card 001](../../../problems/001-stronger-opponent/TASK.md) names: Sedici, Trent'uno, Venticinque, Morto and Baronetti. It was written during an outside check of the project in November 2026. It passes the measure of the card. On 1,000 deals of each game on our own seed against `normal` (28 November 2026, rules revision 14) the lower end of the 95 % interval is above 0.52 in three games, Trent'uno, Morto and Baronetti. On 14 December 2026, at rules revision 15, Venticinque was measured again and the lower end is 0.530: the bot clears the line in four games, Trent'uno, Venticinque, Morto and Baronetti (see «Venticinque again» below). At revision 14 a move took at most 64 ms at the 95th percentile and 178 ms at worst on one core (from 20 deals of each game on the seed `tune`); at Venticinque under revision 15 it took 60 ms and 271 ms.

## The files

- `bot.mjs`: the module with `chooseAction`. It picks a mode by the features of the rules, samples the hidden cards, searches, and hands what it does not handle to the library bot.
- `fastsim.mjs`: compiles the rules of a game into tables; a seeded random generator; helpers for tricks and points; two probability functions.
- `search_core.mjs`: a play policy for rollouts, and an alpha-beta solver for two players with a transposition table.
- `REPORT.md`: this file.

Before the code was put here we changed its import lines, so that they point into this repository, and some of its comments. The logic was not touched: with the comments and the import lines taken out, the three files are equal to the measured ones. We then repeated the measure of the card on the code as it lies here, with six worker threads where the lab run had eight: in all five games it gave the same share of wins, margin, number of decisions and mean number of worlds as the lab run.

## How it plays

The bot does not know the games by name. It reads the rules from the `game` argument and picks a mode from their features. It plays by itself a game of two seats with no contract phase, where the count is by single cards (or an odd card is worth half a point) and the most points win. Any other game goes to the library bot.

1. It claims `fuora` as soon as its own points reach the target; below the target it leaves the claim aside. It shows the Fool at once when that is offered.
2. It samples the cards it cannot see. The hand of the opponent is a random draw from the unseen cards. A suit in which the opponent showed a void gets no card in the sampled hand of the opponent; at Sedici and Trent'uno only the voids of the current round count.
3. For each candidate card it plays out the sampled worlds and takes the card with the highest mean value. A tie goes to the card worth fewer points (at the discard, to the plan found first). At Sedici, Trent'uno, Venticinque and Morto, when three or more cards are legal, cards that are equivalent (next to each other in strength, of the same value, with nothing between them left in play) count as one candidate.
4. At Sedici and Trent'uno (the hand is dealt again from the stock, and a target of points ends the game) it samples up to 300 worlds when the two hands together hold 8 cards or fewer, up to 160 for 12 or fewer, else up to 80; it stops earlier once the decision has used 1,600,000 nodes and at least 20 worlds are done. At Sedici a hand is four cards, so it is always the first case. In each world it searches the rest of the round by alpha-beta, with a limit of 50,000, 40,000 or 24,000 nodes for one search. The end of a round is valued by a normal-curve model of which side reaches the target sooner. A search that hits its limit is replaced by a playout of the round with a hand-written policy.
5. At Venticinque and Morto it uses the solver when it holds 9 cards or fewer, with up to 240, 120 or 50 worlds (5 cards or fewer, 6 or 7, 8 or 9) and a limit of 30,000 or 40,000 nodes for one search; a search that hits its limit is replaced by a rollout. With more cards it uses up to 200 worlds and one rollout for each candidate and world; in a rollout each move comes from a hand-written policy with a 5 % chance of a random legal card. In both cases the candidates are halved after 28, 56 and 112 worlds, never below two, and the decision stops once it has used 1,300,000 nodes (320,000 plays in the rollouts) and at least 16 worlds are done.
6. At Morto the value of a position counts the prize stock: a normal approximation of the chance to win, given the cards still to be drawn. At Venticinque and Baronetti the value is the result by the target of points of the rules, a win, a draw or a loss, plus a small term for the margin. At Sedici and Trent'uno it is the model of point 4.
7. When the discard of the dealer is hidden (Venticinque and Morto), the bot draws the cards the opponent discarded with weights: courts are likely, trumps very unlikely.
8. At its own discard, while two or more cards are still to discard, it tries up to 24 plans, each in 100 worlds with one rollout, and discards the leading card of the plan with the highest mean; for the last card it tries every legal card. It plans again at the next card.
9. At Baronetti it samples 300 worlds in which the unseen cards fill the covered places of the piles of both seats, and plays one rollout for each candidate and world, with a 4 % chance of a random legal card at each move. When it leads and sees the open cards of the opponent, it plays one rollout for each candidate, reply and world, and scores a lead by the worst reply.
10. Every random stream is made anew at each call from the `seed` argument and a fixed tag; for the rollouts the tag carries the number of the world, and all the candidates of one world share one stream.

## What it uses besides its four arguments

It imports tables and pure functions of this repository: `core/cards.js` (the numbers of the cards, the suits, which are trumps), `core/points.js` (the value of a card in twelfths under the count of the game) and `core/selectors.js` (to compile what a game file bars at the discard). It imports `chooseAction` from `bots/index.js` as the library bot. [`docs/BOT.md`](../../../docs/BOT.md) tells a bot not to import `core/` to look into the hand; this bot imports it for the tables above, and none of the three modules reaches the state of a hand. It reads no file and uses no network, no clock, no `Math.random`, no `process` and no timer.

It does keep memory between two calls, and here is all of it: the compiled rules of each `game` object; one solver for each set of compiled rules, with its transposition table and a counter of searches; a few scratch arrays. The library bot it calls keeps a cache of its own for each game. None of this can change an answer. The compiled rules depend on the rules alone. The scratch arrays are written before they are read. Each entry of the table carries the number of the search that wrote it, a search reads only its own entries, and the table is cleared when the counter starts again; so nothing left by an earlier decision, seat or game is read. What the table holds comes from sampled worlds, not from the real hidden cards.

The checks, on 28 November 2026 at rules revision 14. The first two used the seed `tune`; the third used seeds of its own.

- **Two numbers of worker threads.** Each thread of the lab keeps its own copy of the module and has played other deals before. 60 deals of each game (40 at Baronetti) against `normal` gave equal results with 2 threads and with 7, in all five games: the share of wins, the margin, the number of decisions and the mean number of worlds.
- **The order of the deals.** In one process, 24 deals of each of four games and 14 deals of Baronetti were played forwards and backwards. Every deal ended the same way in both orders.
- **Twin deals.** We swapped hidden cards between the hand of the other seat, its hidden discard, the stock and the covered piles, so that the view of the bot stayed the same. The answer was the same in all 53 pairs we tried (11 in each of four games, 9 at Baronetti). The same scripts asked for the same answer twice, after another decision and with a frozen view, and, except at Baronetti, with a new `Game` object and with a copy of the view made through JSON. Every answer was legal and equal.

The checks of `test/check-bot/` run on the library bot and cannot be pointed at a bot file. We ran checks of the same kind with their helpers.

## The measure of the card

The lab run of 28 November 2026: 1,000 deals of each game on our own seed against `normal`, 8 worker threads, rules revision 14. The share is the share of games the bot won, with its 95 % interval as the lab prints it. A row marked * has the lower end above 0.52.

| Game | Share, with 95 % interval | Seconds |
|---|---|---|
| `sedici_2` | 0.521 [0.490..0.552] | 28 |
| `trentuno` * | 0.572 [0.541..0.602] | 159 |
| `morto` * | 0.584 [0.553..0.614] | 406 |
| `venticinque` | 0.549 [0.518..0.580] | 377 |
| `baronetti` * | 0.693 [0.664..0.721] | 965 |

The time of a move, from 20 deals of each game on the seed `tune`, one worker thread, the same day. A move with a single legal action is not counted.

| Game | 95th percentile, ms | Worst, ms | Moves |
|---|---|---|---|
| `sedici_2` | 5 | 15 | 155 |
| `trentuno` | 64 | 171 | 307 |
| `morto` | 46 | 178 | 475 |
| `venticinque` | 42 | 162 | 475 |
| `baronetti` | 34 | 49 | 618 |

The card asks for a lower end above 0.52 in at least two games, and for a move of at most 0.5 s at the 95th percentile and 2 s at worst. At rules revision 14 the first is met in three games, the second in all five. At revision 15, with Venticinque measured again, the first is met in four games.

For comparison, the level `strong` of this repository against `normal` at Morto on the same 1,000 deals: 0.504 [0.473..0.535].

## Venticinque again, rules revision 15

Measured on 14 December 2026, **rules revision 15**. We repeated the measure at Venticinque because revision 15 took the dealer's discard out of the count of Venticinque for two: the rows of revision 14 for that game are no longer what the files of this repository give. Revision 15 changed no played value in the other four games (Sedici, Trent'uno, Morto, Baronetti), so their rows above stand.

| Game | Deals, seed | Share, with 95 % interval | Seconds |
|---|---|---|---|
| `venticinque` * | 1,000, our own seed | 0.561 [0.530..0.591] | 452 |
| `venticinque` | 200, `tune` | 0.505 [0.436..0.574] | 90 |

The bot is the same, against `normal`, with 8 worker threads. The first row is the measure of the card: the lower end, 0.530, is above 0.52. The time of a move, from 20 deals on one worker thread, 95th percentile and worst, in ms: 60 and 271.

## Numbers you can repeat

The same bot against `normal` on the seed `tune`: 200 deals of each game, 8 worker threads, rules revision 14, 28 November 2026.

| Game | Share, with 95 % interval | Seconds |
|---|---|---|
| `sedici_2` | 0.525 [0.456..0.593] | 10 |
| `trentuno` | 0.610 [0.541..0.675] | 40 |
| `morto` | 0.633 [0.564..0.696] | 93 |
| `venticinque` | 0.480 [0.412..0.549] | 86 |
| `baronetti` | 0.705 [0.638..0.764] | 203 |

The command, with `<game>` one of `sedici_2`, `trentuno`, `morto`, `venticinque`, `baronetti`:

```
node tools/botlab.mjs --games <game>:2 --a-bot solutions/001-stronger-opponent/outside-check/bot.mjs --b normal --deals 200 --seed tune --workers 8
```

On 200 deals the interval is about 0.14 wide, so this table and the one above do not contradict each other: Venticinque stands at 0.480 here and at 0.549 there (rules revision 14). At revision 15 the same two measures give 0.505 and 0.561. For the measure of the card use `--deals 1000`.

## What it does not do

- It does not clear the line in one game, Sedici: 0.521 [0.490..0.552], level with `normal`. At rules revision 14 it did not clear it at Venticinque either: 0.549 [0.518..0.580], the lower end 0.002 under the line. At revision 15 Venticinque is 0.561 [0.530..0.591]: the lower end is 0.010 above the line.
- Outside the games named at the head of «How it plays» it is the library bot, and no stronger.
- In the five games of the card it also leaves some decisions to the library bot: an action that is neither the play of a card nor a discard (at Baronetti, which card to give for the Fool when there is a choice), and two cases of caution, when the unseen cards do not fill the hand of the opponent or no world could be built.
- The `level` argument changes nothing in its strength; it is passed on to the library bot and used for nothing else.
- Weak places we saw when we read the code. We did not change them, and we did not measure what they cost:
  - The solver marks a stored position as a lower bound only when its value reaches the upper end of the window of the whole search, and that end is always open. So a position whose search was cut off from above is stored as exact, though its value is only a lower bound. Later in the same search another line that reaches the position takes the underestimate as exact, and the bot can prefer a worse card.
  - At Venticinque and Morto the key of the table leaves out the count of cards other than the Fool and the cheapest card won. Two orders of tricks that reach the same hands and the same difference of points share an entry, though the exchange for the Fool at the end of the hand can differ between them.
  - The end of a round at Sedici and Trent'uno is valued by two variants of one normal-curve model: one in the solver, and one, with a floor of one trick and a larger edge for the lead near the target, for the last card and after a search that hit its limit. Their constants are set by hand (0.85, 0.72, 0.55, an edge of 10 or 14 twelfths, and 1.45 in the second), with no derivation in the files.
  - At the discard only the leading card of the chosen plan is used, and the hand of the opponent is drawn uniformly.
  - At Baronetti the bot counts the exchange for the Fool as the cheapest card won, while the rule lets the owner choose.
  - Its own test of which cards may not be discarded is written, as its comment says, for rules without conditional exceptions.
  - The comments are the working notes of the author. Apart from the head of each file and a few lines they are left as they were, and some are out of date.
  - The names of games stand in comments, and the name of Morto in one function name and one local name (`mortoRaoBlackwellWinProb`, `isMorto`), against the advice of `docs/BOT.md`. No branch tests the id of a game.
