// Bot for two players: samples the hidden cards, simulates play, and searches the last tricks exactly.
// It plays the games with two seats and no contract phase; every other case goes to the library bot.
// Entry point: chooseAction. See REPORT.md in this folder.
import {
	FOOL_IDX, CARD_SUIT, CARD_IS_TRUMP,
	compileRules, makeFastRng, followBeatsLead, legalPlaysInto,
	basePointsFromView, applyFoolExchange, mortoRaoBlackwellWinProb, normCdf
} from './fastsim.mjs';
import { smartPlay2p, ExactSolver2p } from './search_core.mjs';

import { INDEX } from '../../../core/cards.js';
import { chooseAction as fallbackChoose } from '../../../bots/index.js';

const solverCache = new WeakMap();
function getSolver(rules) {
	let s = solverCache.get(rules);
	if (!s) { s = new ExactSolver2p(rules, 17); solverCache.set(rules, s); }
	return s;
}

function shuffleInPlace(arr, len, rng) {
	for (let i = len - 1; i > 0; i--) {
		const j = rng.int(i + 1);
		const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
	}
}

function extractOppVoids(rules, oppSeat, trickLists) {
	let voidMask = 0;
	if (!rules.followSuit) return 0;
	for (const cards of trickLists) {
		let ledSuit = -1;
		for (const p of cards) {
			const ci = INDEX[p.card];
			if (!rules.foolTrump && ci === FOOL_IDX) continue;
			const cs = CARD_SUIT[ci];
			if (ledSuit < 0) { ledSuit = cs; continue; }
			if (p.seat === oppSeat && cs !== ledSuit) {
				voidMask |= (1 << ledSuit);
				if (rules.mustTrump && cs !== 4) voidMask |= (1 << 4);
			}
		}
	}
	return voidMask;
}

function groupEquivalentPlays(rules, legalPlays, playedOrDeadMask) {
	if (legalPlays.length <= 2) return legalPlays.map((a) => ({ a, ci: INDEX[a.card] }));
	const legalSet = new Uint8Array(78);
	for (const a of legalPlays) legalSet[INDEX[a.card]] = 1;
	const reps = [];
	for (const a of legalPlays) {
		const ci = INDEX[a.card];
		if (!rules.foolTrump && ci === FOOL_IDX) { reps.push({ a, ci }); continue; }
		const s = CARD_SUIT[ci];
		const rIdx = rules.rankInSuit[ci];
		const desc = rules.suitCardsDesc[s];
		let dup = false;
		for (let k = rIdx - 1; k >= 0; k--) {
			const hi = desc[k];
			if (playedOrDeadMask[hi]) continue;
			if (legalSet[hi] && rules.tw[hi] === rules.tw[ci]) dup = true;
			break;
		}
		if (!dup) reps.push({ a, ci });
	}
	return reps;
}

function stockStats(rules, arr, start, len) {
	if (len <= 0) return { sum: 0, varPop: 0 };
	let sum = 0;
	for (let i = start; i < start + len; i++) sum += rules.tw[arr[i]];
	const mean = sum / len;
	let vSum = 0;
	for (let i = start; i < start + len; i++) {
		const d = rules.tw[arr[i]] - mean;
		vSum += d * d;
	}
	return { sum, varPop: vSum / len };
}

// Boss-card and void aware two-player play policy for midgame hand rollouts (venticinque / morto)
const R_LEG = new Int8Array(30);
function smartPlayHandBoss(rules, legal, nLegal, ledCard, hand, handLen, seatPts, oppPts, goneMask, oppVoidMask, rng, slip) {
	if (nLegal === 1) return legal[0];
	if (slip > 0 && rng && rng.next() < slip) return legal[rng.int(nLegal)];

	const tw = rules.tw;
	const str = rules.str;
	const foolTrump = rules.foolTrump;
	const isMorto = rules.hasPrizeStock;
	const prizeValue = isMorto ? 14 : 0;

	// Helper: is card `c` the highest remaining unplayed card of its suit?
	const isBoss = (c) => {
		const desc = rules.suitCardsDesc[CARD_SUIT[c]];
		const rIdx = rules.rankInSuit[c];
		for (let k = 0; k < rIdx; k++) if (!goneMask[desc[k]]) return false;
		return true;
	};

	// === CASE A: FOLLOWING ===
	if (ledCard >= 0) {
		const ledTw = tw[ledCard];
		const ledSuit = (!foolTrump && ledCard === FOOL_IDX) ? -1 : CARD_SUIT[ledCard];
		if (ledSuit === -1) {
			// Opponent played Excuse Fool -> we win uncontested! Bank highest vulnerable court/Bagatto!
			let bestC = legal[0], bestS = -1e9;
			for (let i = 0; i < nLegal; i++) {
				const c = legal[i];
				// Banking Bagatto (T1) or an unprotected Q/N/J/K safely is huge!
				let sc = tw[c] * 2.2 - (CARD_IS_TRUMP[c] ? str[c] * 0.7 : str[c] * 0.15);
				if (rules.isHonour[c] && CARD_IS_TRUMP[c] && str[c] <= 3) sc += 40; // Bagatto safe!
				if (sc > bestS) { bestS = sc; bestC = c; }
			}
			return bestC;
		}

		let hasFool = false;
		let bestWin = -1, bestWinScore = -1e9;
		let bestLose = -1, bestLoseScore = -1e9;
		let minLoseTw = 1e9;
		let winCount = 0, loseCount = 0;

		for (let i = 0; i < nLegal; i++) {
			const c = legal[i];
			if (!foolTrump && c === FOOL_IDX) { hasFool = true; continue; }
			if (followBeatsLead(rules, ledCard, c)) {
				winCount++;
				let sc = 0;
				if (CARD_IS_TRUMP[c]) {
					if (rules.isHonour[c] && str[c] <= 3) sc = 500 + ledTw; // Bagatto saves itself!
					else {
						const bossPen = isBoss(c) ? 16 : 0;
						sc = 100 - str[c] * 2.5 - bossPen - (rules.isHonour[c] ? 12 : 0);
					}
				} else {
					// Plain suit win: prefer lowest winning card (keeps Boss/King to capture opponent's Q/N/J later!)
					// Exception: if ledCard is ALREADY a court (Q/N/J), winning with Boss K is great!
					const bossPen = (isBoss(c) && ledTw <= 12) ? 14 : 0;
					sc = 100 - str[c] * 2.2 - bossPen;
				}
				if (sc > bestWinScore) { bestWinScore = sc; bestWin = c; }
			} else {
				loseCount++;
				if (tw[c] < minLoseTw) minLoseTw = tw[c];
				// Lose with cheapest card; avoid stripping sole guard of a court/King or throwing Boss!
				let sc = -tw[c] * 10.0 - str[c] * 0.45 - (CARD_IS_TRUMP[c] ? 14 : 0);
				if (sc > bestLoseScore) { bestLoseScore = sc; bestLose = c; }
			}
		}

		if (hasFool) {
			if (winCount === 0 && minLoseTw >= 18) return FOOL_IDX;
			if (winCount === 0 && handLen <= 4 && minLoseTw >= 6) return FOOL_IDX;
		}
		if (winCount === 0) return bestLose >= 0 ? bestLose : legal[0];
		if (loseCount === 0) return bestWin;

		// Decide WIN vs DUCK:
		if (minLoseTw >= 18) return bestWin; // NEVER dump Bagatto or a court under opponent's card when we can win!
		if (!CARD_IS_TRUMP[bestWin]) return bestWin; // Plain-suit win is almost always good in 2p!
		const trickGain = ledTw + minLoseTw + prizeValue + 6;
		const trumpCost = (rules.isHonour[bestWin] && str[bestWin] <= 3) ? -20
			: isBoss(bestWin) ? 24
			: str[bestWin] >= 15 ? 13 : 6;
		return trickGain >= trumpCost ? bestWin : bestLose;
	}

	// === CASE B: LEADING ===
	const sLen = [0, 0, 0, 0, 0];
	let hiTrumps = 0, bossTrumps = 0;
	let hasBagatto = false;
	for (let i = 0; i < handLen; i++) {
		const c = hand[i];
		if (!foolTrump && c === FOOL_IDX) continue;
		const cs = CARD_SUIT[c];
		sLen[cs]++;
		if (cs === 4) {
			if (str[c] >= 15) hiTrumps++;
			if (isBoss(c)) bossTrumps++;
			if (rules.isHonour[c] && str[c] <= 3) hasBagatto = true;
		}
	}
	const oppVoidTrump = (oppVoidMask & (1 << 4)) !== 0;
	const trumpStrong = !oppVoidTrump && (sLen[4] >= Math.max(3, Math.ceil(handLen * 0.34)) && (hiTrumps >= 2 || bossTrumps >= 1));

	let bestC = legal[0], bestS = -1e9;
	for (let i = 0; i < nLegal; i++) {
		const c = legal[i];
		if (!foolTrump && c === FOOL_IDX) {
			const sc = -48;
			if (sc > bestS) { bestS = sc; bestC = c; }
			continue;
		}
		const s = CARD_SUIT[c];
		const boss = isBoss(c);
		let sc = 0;
		if (s === 4) {
			if (rules.isHonour[c] && str[c] <= 3) {
				// Bagatto: ONLY cash on lead if opponent is known VOID in trumps!!
				sc = oppVoidTrump ? 120 : -85;
			} else if (oppVoidTrump) {
				// Opponent out of trumps: don't waste trumps unless no plain winners left
				sc = -15 - str[c] * 0.4;
			} else if (trumpStrong) {
				// Pull the opponent's trumps with boss or high trumps
				sc = boss ? 34 : (str[c] >= 17 ? 24 : str[c] <= 7 ? 14 : -4);
			} else {
				sc = -12 - tw[c] * 0.5 - str[c] * 0.35;
			}
		} else {
			const oppVoidS = (oppVoidMask & (1 << s)) !== 0;
			if (oppVoidS && !oppVoidTrump) {
				// Opponent is VOID in this suit and may have trumps!
				// Great to lead a cheap plain card (forces them to spend a trump!), TERRIBLE to lead a court!
				sc = tw[c] <= 12 ? (24 - str[c] * 0.5) : (-tw[c] * 2.5);
			} else if (boss) {
				// Boss card in suit (King, or Q after K played, etc.)!
				// Cash immediately if opponent is out of trumps, OR late game, OR strong in trumps (and in Morto, winning tricks is huge!)
				if (oppVoidTrump) sc = 55 + tw[c];
				else sc = (isMorto ? 22 : 10) + (handLen <= 8 || trumpStrong ? 14 : -6) - sLen[s] * 1.2;
			} else if (tw[c] <= 12) {
				// Plain card: probing / void-creating lead!
				// Singleton plain card when we hold Bagatto or >= 3 trumps creates an immediate ruffing lane!
				const voidBonus = sLen[s] === 1 ? (hasBagatto || sLen[4] >= 3 ? 12 : 6) : (sLen[s] === 2 ? 3 : 0);
				sc = 18 - str[c] * 0.65 + voidBonus;
			} else {
				// Non-boss court (e.g., Q while K is still out, or N/J): risky to lead!
				sc = -tw[c] * 0.85;
			}
		}
		if (sc > bestS) { bestS = sc; bestC = c; }
	}
	return bestC;
}

// Fast single-deal rollout (passes w0Init for the prize stock; tracks goneMask and the opponent's voids)
function fastRolloutHand(rules, h0In, len0In, h1In, len1In, toActIn, ledIn, pts0In, pts1In, nf0In, nf1In, mw0In, mw1In, fOwnIn, w0Init, me, remStockR, stockSum, stockVarPop, goneBase, void0Init, void1Init, rng, slip) {
	const h0 = h0In.slice(0, len0In);
	const h1 = h1In.slice(0, len1In);
	const gone = goneBase.slice();
	let len0 = len0In, len1 = len1In;
	let toAct = toActIn, led = ledIn;
	let pts0 = pts0In, pts1 = pts1In;
	let nf0 = nf0In, nf1 = nf1In, mw0 = mw0In, mw1 = mw1In, fOwn = fOwnIn;
	let w0 = w0Init;
	let v0 = void0Init, v1 = void1Init;
	const tw = rules.tw;
	const foolTrump = rules.foolTrump;
	const isMorto = rules.hasPrizeStock;

	while (len0 > 0 || len1 > 0) {
		const hand = toAct === 0 ? h0 : h1;
		const hLen = toAct === 0 ? len0 : len1;
		const nLeg = legalPlaysInto(rules, hand, hLen, led, R_LEG);
		const myP = toAct === 0 ? pts0 : pts1;
		const oppP = toAct === 0 ? pts1 : pts0;
		const oppV = toAct === 0 ? v1 : v0;
		const c = nLeg === 1 ? R_LEG[0] : smartPlayHandBoss(rules, R_LEG, nLeg, led, hand, hLen, myP, oppP, gone, oppV, rng, slip);

		let pos = 0; while (hand[pos] !== c) pos++;
		hand[pos] = hand[hLen - 1];
		if (toAct === 0) len0--; else len1--;
		gone[c] = 1;

		if (led < 0) {
			led = c;
			toAct = 1 - toAct;
		} else {
			const leader = 1 - toAct;
			// Track newly revealed void inside rollout
			if (rules.followSuit && (foolTrump || (led !== FOOL_IDX && c !== FOOL_IDX))) {
				const ls = CARD_SUIT[led], fs = CARD_SUIT[c];
				if (fs !== ls) {
					if (toAct === 0) { v0 |= (1 << ls); if (rules.mustTrump && fs !== 4) v0 |= (1 << 4); }
					else { v1 |= (1 << ls); if (rules.mustTrump && fs !== 4) v1 |= (1 << 4); }
				}
			}
			const winner = followBeatsLead(rules, led, c) ? toAct : leader;
			let tFool = -1;
			if (!foolTrump && led === FOOL_IDX) { tFool = leader; fOwn = leader; if (leader === 0) pts0 += tw[led]; else pts1 += tw[led]; }
			else if (winner === 0) { pts0 += tw[led]; nf0++; if (tw[led] < mw0) mw0 = tw[led]; }
			else { pts1 += tw[led]; nf1++; if (tw[led] < mw1) mw1 = tw[led]; }
			if (!foolTrump && c === FOOL_IDX) { tFool = toAct; fOwn = toAct; if (toAct === 0) pts0 += tw[c]; else pts1 += tw[c]; }
			else if (winner === 0) { pts0 += tw[c]; nf0++; if (tw[c] < mw0) mw0 = tw[c]; }
			else { pts1 += tw[c]; nf1++; if (tw[c] < mw1) mw1 = tw[c]; }

			if (isMorto) {
				let drawer = winner;
				if (tFool >= 0) {
					if (rules.prizeFoolTrick === 'fool_owner') drawer = tFool;
					else if (rules.prizeFoolTrick === 'nobody') drawer = -1;
				}
				if (drawer === 0) w0++;
			}
			led = -1;
			toAct = winner;
		}
	}

	const [fp0, fp1] = applyFoolExchange(rules, pts0, pts1, nf0, nf1, mw0, mw1, fOwn);
	const myP = me === 0 ? fp0 : fp1;
	const oppP = me === 0 ? fp1 : fp0;

	if (isMorto) {
		const myW = me === 0 ? w0 : (remStockR - w0);
		const p = mortoRaoBlackwellWinProb(myP - oppP, myW, remStockR, stockSum, stockVarPop);
		const expDiff = (myP - oppP) + (remStockR > 0 ? (2 * myW - remStockR) * (stockSum / remStockR) : 0);
		return p + 0.025 * Math.tanh(expDiff / 96);
	}
	const diff = myP - oppP;
	const win = diff > 0 ? 1.0 : diff < 0 ? 0.0 : 0.5;
	return win + 0.03 * Math.tanh(diff / 96);
}

// ---------- MODE 1: REPEAT + FUORA (sedici_2, trentuno) ----------
function fuoraContinuationCalibrated(rules, myPts, oppPts, meLeadsNext, stockTwSum, stockCount, stockVarPop) {
	const T = rules.fuoraTargetTw;
	if (myPts >= T && oppPts < T) return 1.0;
	if (oppPts >= T && myPts < T) return 0.0;
	if (stockCount < 2 * rules.handSize) return 0.5;

	// Discrete minimum trick floor: if plain cards count > 0 (e.g. trentuno plainValue=1 -> 12 tw/card),
	// every won trick gives AT LEAST 24 twelfths (2 points), so needing 1..24 twelfths all require 1 trick!
	const minTrickTw = rules.plainValue > 0 ? 2 * rules.minPlainTw : 12;
	const needMe = Math.max(minTrickTw, T - myPts);
	const needOpp = Math.max(minTrickTw, T - oppPts);

	const remRounds = Math.floor(stockCount / (2 * rules.handSize));
	const usableCards = remRounds * 2 * rules.handSize;
	const meanCard = stockTwSum / stockCount;
	const expectedTotalRemaining = meanCard * usableCards;

	// Lead advantage is larger when close to finishing (leader gets first crack at crossing target!)
	const closeScale = Math.min(needMe, needOpp) <= 60 ? 1.45 : 1.0;
	const leadEdgeTw = (rules.plainValue === 0 ? 10 : 14) * closeScale;
	const expAdvantage = (needOpp - needMe) + (meLeadsNext ? leadEdgeTw : -leadEdgeTw);

	const totalNeeded = needMe + needOpp;
	const effectiveBudget = Math.min(totalNeeded, expectedTotalRemaining);
	const nCards = Math.min(usableCards, Math.max(2 * rules.handSize, effectiveBudget / Math.max(1, meanCard)));
	const cardSecondMoment = meanCard * meanCard + stockVarPop;
	const stdDiff = Math.sqrt(Math.max(144, nCards * cardSecondMoment * 0.85));

	if (needMe > expectedTotalRemaining * 0.72 && needOpp > expectedTotalRemaining * 0.72) {
		const pReach = normCdf((expectedTotalRemaining * 0.55 - Math.min(needMe, needOpp)) / Math.max(12, stdDiff * 0.5));
		return 0.5 + pReach * (normCdf(expAdvantage / stdDiff) - 0.5);
	}
	return normCdf(expAdvantage / stdDiff);
}

function decideRepeatFuora(rules, view, seed, cfg) {
	const me = view.seat;
	const opp = 1 - me;
	const legal = view.legal.filter((a) => a.type !== 'claim_fuora');
	if (legal.length === 1) return { action: legal[0], stats: { worlds: 0, plays: 0, candidates: 1 } };

	const known = new Uint8Array(78);
	const myHand = new Int8Array(view.hand.length);
	for (let i = 0; i < view.hand.length; i++) { const ci = INDEX[view.hand[i]]; myHand[i] = ci; known[ci] = 1; }

	const { pts, nonFoolCount, minWon, foolOwner } = basePointsFromView(rules, view);
	const playedDead = new Uint8Array(78);
	for (const t of view.tricks) for (const p of t.cards) { const ci = INDEX[p.card]; known[ci] = 1; playedDead[ci] = 1; }
	for (const p of view.trick.cards) { const ci = INDEX[p.card]; known[ci] = 1; playedDead[ci] = 1; }

	const curRound = view.round ? view.round.index : 0;
	const roundStart = curRound * rules.handSize;
	const roundTrickLists = [];
	for (let i = roundStart; i < view.tricks.length; i++) roundTrickLists.push(view.tricks[i].cards);
	if (view.trick.cards.length) roundTrickLists.push(view.trick.cards);
	const oppVoidMask = extractOppVoids(rules, opp, roundTrickLists);

	const oppNeed = view.handCounts[opp];
	const eligible = [];
	const forcedStock = [];
	for (let c = 0; c < 78; c++) {
		if (known[c]) continue;
		const s = CARD_SUIT[c];
		const isVoid = (rules.foolTrump || c !== FOOL_IDX) && ((oppVoidMask & (1 << s)) !== 0);
		if (isVoid) forcedStock.push(c);
		else eligible.push(c);
	}

	const reps = groupEquivalentPlays(rules, legal, playedDead);
	if (reps.length === 1) return { action: reps[0].a, stats: { worlds: 0, plays: 0, candidates: 1 } };

	const ledCard = view.trick.cards.length ? INDEX[view.trick.cards[0].card] : -1;
	const totalHandCards = myHand.length + oppNeed;

	const maxWorlds = totalHandCards <= 8 ? (cfg.fuoraSmallWorlds || 300)
		: totalHandCards <= 12 ? (cfg.fuoraMidWorlds || 160)
		: (cfg.fuoraBigWorlds || 80);
	const nodeLimitPerMove = totalHandCards <= 8 ? 50000
		: totalHandCards <= 12 ? 40000
		: (cfg.fuoraNodeCap || 24000);

	const solver = getSolver(rules);
	const rng = makeFastRng(seed + ':rf2');
	const sums = new Float64Array(reps.length);
	const cnts = new Int32Array(reps.length);
	const elArr = Int8Array.from(eligible);
	const elLen = elArr.length;
	const fStockLen = forcedStock.length;
	const stockAll = new Int8Array(elLen - oppNeed + fStockLen);
	for (let i = 0; i < fStockLen; i++) stockAll[i] = forcedStock[i];

	if (elLen < oppNeed) return fallbackChoose({ game: rules.game, view, level: cfg.fallbackLevel, seed });

	const oppHand = new Int8Array(oppNeed);
	const myNext = new Int8Array(myHand.length - 1);
	let worldsDone = 0, totalNodes = 0;
	const maxTotalNodes = cfg.maxTotalNodes || 1600000;

	for (let w = 0; w < maxWorlds; w++) {
		if (totalNodes >= maxTotalNodes && worldsDone >= 20) break;
		for (let j = 0; j < oppNeed; j++) {
			const r = j + rng.int(elLen - j);
			const tmp = elArr[j]; elArr[j] = elArr[r]; elArr[r] = tmp;
			oppHand[j] = elArr[j];
		}
		let sPtr = fStockLen;
		for (let j = oppNeed; j < elLen; j++) stockAll[sPtr++] = elArr[j];
		const stStats = stockStats(rules, stockAll, 0, sPtr);

		worldsDone++;
		for (let ci = 0; ci < reps.length; ci++) {
			const playCard = reps[ci].ci;
			let p = 0;
			for (let k = 0; k < myHand.length; k++) if (myHand[k] !== playCard) myNext[p++] = myHand[k];

			let pts0 = pts[0], pts1 = pts[1], nextToAct, nextLed;
			if (ledCard < 0) { nextLed = playCard; nextToAct = opp; }
			else {
				const winner = followBeatsLead(rules, ledCard, playCard) ? me : opp;
				if (winner === 0) pts0 += rules.tw[ledCard] + rules.tw[playCard];
				else pts1 += rules.tw[ledCard] + rules.tw[playCard];
				nextLed = -1; nextToAct = winner;
			}

			const fuoraT = rules.fuoraTargetTw;
			let val;
			if (nextLed < 0 && nextToAct === me && (me === 0 ? pts0 : pts1) >= fuoraT) val = 1.001;
			else if (nextLed < 0 && nextToAct === opp && (opp === 0 ? pts0 : pts1) >= fuoraT) val = -0.001;
			else if (myNext.length === 0 && oppNeed === 0) {
				const myP = me === 0 ? pts0 : pts1, oppP = me === 0 ? pts1 : pts0;
				val = fuoraContinuationCalibrated(rules, myP, oppP, nextToAct === me, stStats.sum, sPtr, stStats.varPop) + (myP - oppP) * 1e-5;
			} else {
				solver.newSearch(nodeLimitPerMove);
				const st = {
					h0: me === 0 ? myNext : oppHand, len0: me === 0 ? myNext.length : oppNeed,
					h1: me === 1 ? myNext : oppHand, len1: me === 1 ? myNext.length : oppNeed,
					toAct: nextToAct, ledCard: nextLed, pts0, pts1,
					nonFool0: nonFoolCount[0], nonFool1: nonFoolCount[1], minWon0: minWon[0], minWon1: minWon[1], foolOwner,
					tricksWon0: 0, remStockCount: sPtr, stockTwSum: stStats.sum, stockVarPop: stStats.varPop, me,
				};
				val = solver.solve(st);
				totalNodes += solver.nodes;
				if (solver.aborted) val = fastRoundRollout(rules, st, rng);
			}
			sums[ci] += val;
			cnts[ci]++;
		}
	}

	let bestIdx = 0;
	for (let i = 1; i < reps.length; i++) {
		const mI = sums[i] / cnts[i], mB = sums[bestIdx] / cnts[bestIdx];
		if (mI > mB + 1e-9 || (Math.abs(mI - mB) <= 1e-9 && rules.tw[reps[i].ci] < rules.tw[reps[bestIdx].ci])) bestIdx = i;
	}
	return { action: reps[bestIdx].a, stats: { worlds: worldsDone, plays: totalNodes, candidates: reps.length } };
}

function fastRoundRollout(rules, st, rng) {
	const h0 = st.h0.slice(0, st.len0), h1 = st.h1.slice(0, st.len1);
	let len0 = st.len0, len1 = st.len1, toAct = st.toAct, led = st.ledCard, pts0 = st.pts0, pts1 = st.pts1;
	const tw = rules.tw, fuoraT = rules.fuoraTargetTw, me = st.me;
	let tNum = 0, tot = Math.max(len0, len1);
	while (len0 > 0 || len1 > 0) {
		if (toAct === 0 && pts0 >= fuoraT) return me === 0 ? 1.001 : -0.001;
		if (toAct === 1 && pts1 >= fuoraT) return me === 1 ? 1.001 : -0.001;
		const hand = toAct === 0 ? h0 : h1, hLen = toAct === 0 ? len0 : len1;
		const nLeg = legalPlaysInto(rules, hand, hLen, led, R_LEG);
		const c = nLeg === 1 ? R_LEG[0] : smartPlay2p(rules, R_LEG, nLeg, led, hand, hLen, toAct === 0 ? pts0 : pts1, toAct === 0 ? pts1 : pts0, tNum, tot, null, 0, null, null, rng, 0);
		let pos = 0; while (hand[pos] !== c) pos++;
		hand[pos] = hand[hLen - 1];
		if (toAct === 0) len0--; else len1--;
		if (led < 0) { led = c; toAct = 1 - toAct; }
		else {
			const winner = followBeatsLead(rules, led, c) ? toAct : (1 - toAct);
			if (winner === 0) pts0 += tw[led] + tw[c]; else pts1 += tw[led] + tw[c];
			led = -1; toAct = winner; tNum++;
		}
	}
	if (toAct === 0 && pts0 >= fuoraT) return me === 0 ? 1.001 : -0.001;
	if (toAct === 1 && pts1 >= fuoraT) return me === 1 ? 1.001 : -0.001;
	const myP = me === 0 ? pts0 : pts1, oppP = me === 0 ? pts1 : pts0;
	return fuoraContinuationCalibrated(rules, myP, oppP, toAct === me, st.stockTwSum, st.remStockCount, st.stockVarPop) + (myP - oppP) * 1e-5;
}

// ---------- MODE 2: SINGLE-DEAL HAND GAMES (venticinque, morto) ----------
function generateDiscardPlans(rules, handIndices, legalCardIndices, k) {
	if (k === 1) return legalCardIndices.map((c) => [c]);
	const tw = rules.tw, str = rules.str;
	const legalSet = new Uint8Array(78);
	for (const c of legalCardIndices) legalSet[c] = 1;
	const bySuit = [[], [], [], [], []];
	for (const c of handIndices) {
		if (!rules.foolTrump && c === FOOL_IDX) continue;
		bySuit[CARD_SUIT[c]].push(c);
	}
	const cardScore = (c) => {
		const s = CARD_SUIT[c], slen = bySuit[s].length;
		let sc = (rules.keepsDiscard ? tw[c] * 2.5 : -tw[c] * 2.5);
		if (s === 4) sc -= (45 + str[c] * 3.5);
		else {
			if (slen === 1) sc += 26;
			else if (slen === 2) sc += 14;
			else if (slen === 3) sc += 6;
			const hasKing = bySuit[s].some((x) => str[x] === 14);
			if (hasKing && slen === 2) sc -= 28;
		}
		return sc;
	};
	const ranked = legalCardIndices.slice().sort((a, b) => cardScore(b) - cardScore(a));
	const plans = [], seen = new Set();
	const addPlan = (cards) => {
		if (cards.length !== k) return;
		const key = cards.slice().sort((a, b) => a - b).join(',');
		if (seen.has(key)) return;
		seen.add(key);
		plans.push(cards.slice());
	};
	addPlan(ranked.slice(0, k));
	for (let s = 0; s < 4; s++) {
		const sc = bySuit[s];
		if (sc.length >= 1 && sc.length <= k && sc.every((c) => legalSet[c])) {
			const rem = k - sc.length;
			if (rem === 0) addPlan(sc);
			else {
				const rest = ranked.filter((c) => !sc.includes(c));
				if (rest.length >= rem) addPlan([...sc, ...rest.slice(0, rem)]);
				if (rest.length >= rem + 1) addPlan([...sc, rest[0], ...(rem === 2 ? [rest[2]] : [])]);
				for (let s2 = s + 1; s2 < 4; s2++) {
					const sc2 = bySuit[s2];
					if (sc2.length >= 1 && sc2.length <= rem && sc2.every((c) => legalSet[c])) {
						const rem2 = rem - sc2.length;
						if (rem2 === 0) addPlan([...sc, ...sc2]);
						else {
							const rest2 = ranked.filter((c) => !sc.includes(c) && !sc2.includes(c));
							if (rest2.length >= rem2) addPlan([...sc, ...sc2, ...rest2.slice(0, rem2)]);
						}
					}
				}
			}
		}
	}
	const topN = Math.min(7, ranked.length);
	if (k === 2) {
		for (let i = 0; i < topN; i++) for (let j = i + 1; j < topN; j++) addPlan([ranked[i], ranked[j]]);
	} else if (k === 3) {
		for (let i = 0; i < Math.min(6, topN); i++)
			for (let j = i + 1; j < Math.min(6, topN); j++)
				for (let m = j + 1; m < Math.min(6, topN); m++) addPlan([ranked[i], ranked[j], ranked[m]]);
	}
	return plans.slice(0, 24);
}

function decideDiscard2p(rules, view, seed, cfg) {
	const me = view.seat, opp = 1 - me, legal = view.legal;
	if (legal.length === 1) return { action: legal[0], stats: { worlds: 0, plays: 0, candidates: 1 } };

	const handIdx = view.hand.map((c) => INDEX[c]);
	const legalIdx = legal.map((a) => INDEX[a.card]);
	const kLeft = Math.max(1, rules.discardCount - (view.discard.mine ? view.discard.mine.length : 0));
	const plans = generateDiscardPlans(rules, handIdx, legalIdx, kLeft);

	const known = new Uint8Array(78);
	const goneBase = new Uint8Array(78);
	for (const ci of handIdx) known[ci] = 1;
	for (const c of view.discard.mine || []) { const ci = INDEX[c]; known[ci] = 1; goneBase[ci] = 1; }
	const pool = [];
	for (let c = 0; c < 78; c++) if (!known[c]) pool.push(c);

	const oppNeed = view.handCounts[opp];
	const { pts } = basePointsFromView(rules, view);
	const rng = makeFastRng(seed + ':disc2');
	const poolArr = Int8Array.from(pool);
	const poolLen = poolArr.length;
	const oppHand = new Int8Array(oppNeed);
	const W = cfg.discardWorlds || 100;
	const sums = new Float64Array(plans.length);
	const slip = cfg.rolloutSlip ?? 0.05;
	const firstLead = rules.firstLeader === 'non_dealer' || rules.firstLeader === 'dealer_right' ? (1 - view.dealer) : view.dealer;

	for (let w = 0; w < W; w++) {
		for (let j = 0; j < oppNeed; j++) {
			const r = j + rng.int(poolLen - j);
			const tmp = poolArr[j]; poolArr[j] = poolArr[r]; poolArr[r] = tmp;
			oppHand[j] = poolArr[j];
		}
		const remR = rules.hasPrizeStock ? (poolLen - oppNeed) : 0;
		const stStats = remR > 0 ? stockStats(rules, poolArr, oppNeed, remR) : { sum: 0, varPop: 0 };

		for (let pi = 0; pi < plans.length; pi++) {
			const plan = plans[pi];
			const myNext = new Int8Array(handIdx.length - kLeft);
			const gCopy = goneBase.slice();
			let ptr = 0, discTw = 0;
			for (let i = 0; i < handIdx.length; i++) {
				const c = handIdx[i];
				if (plan.includes(c)) { discTw += rules.tw[c]; gCopy[c] = 1; }
				else myNext[ptr++] = c;
			}
			const p0 = pts[0] + (me === 0 && rules.keepsDiscard ? discTw : 0);
			const p1 = pts[1] + (me === 1 && rules.keepsDiscard ? discTw : 0);
			const h0 = me === 0 ? myNext : oppHand;
			const h1 = me === 1 ? myNext : oppHand;
			const rRng = slip > 0 ? makeFastRng(`${seed}:dr${w}`) : null;
			sums[pi] += fastRolloutHand(rules, h0, h0.length, h1, h1.length, firstLead, -1, p0, p1, 0, 0, 1000, 1000, -1, 0, me, remR, stStats.sum, stStats.varPop, gCopy, 0, 0, rRng, slip);
		}
	}

	let bestP = 0;
	for (let i = 1; i < plans.length; i++) if (sums[i] > sums[bestP]) bestP = i;
	const bestCard = plans[bestP][0];
	const bestAction = legal.find((a) => INDEX[a.card] === bestCard) || legal[0];
	return { action: bestAction, stats: { worlds: W, plays: W * plans.length * 50, candidates: plans.length } };
}

function decideSingleDealPlay(rules, view, seed, cfg) {
	const me = view.seat, opp = 1 - me, legal = view.legal;
	if (legal.length === 1) return { action: legal[0], stats: { worlds: 0, plays: 0, candidates: 1 } };

	const known = new Uint8Array(78);
	const playedDead = new Uint8Array(78);
	const myHand = new Int8Array(view.hand.length);
	for (let i = 0; i < view.hand.length; i++) { const ci = INDEX[view.hand[i]]; myHand[i] = ci; known[ci] = 1; }
	for (const c of view.discard.mine || []) { const ci = INDEX[c]; known[ci] = 1; playedDead[ci] = 1; }
	for (const t of view.tricks) {
		for (const p of t.cards) { const ci = INDEX[p.card]; known[ci] = 1; playedDead[ci] = 1; }
		if (t.prize) { const ci = INDEX[t.prize]; known[ci] = 1; playedDead[ci] = 1; }
	}
	for (const p of view.trick.cards) { const ci = INDEX[p.card]; known[ci] = 1; playedDead[ci] = 1; }

	const reps = groupEquivalentPlays(rules, legal, playedDead);
	if (reps.length === 1) return { action: reps[0].a, stats: { worlds: 0, plays: 0, candidates: 1 } };

	const { pts, nonFoolCount, minWon, foolOwner } = basePointsFromView(rules, view);
	const trickLists = view.tricks.map((t) => t.cards);
	if (view.trick.cards.length) trickLists.push(view.trick.cards);
	const oppVoidMask = extractOppVoids(rules, opp, trickLists);
	const myVoidMask = extractOppVoids(rules, me, trickLists);

	const oppNeed = view.handCounts[opp];
	const oppDiscNeed = view.discard && view.discard.counts ? (view.discard.counts[opp] || 0) : 0;
	const remStockR = rules.hasPrizeStock ? view.stock.count : 0;

	const pool = [];
	for (let c = 0; c < 78; c++) if (!known[c]) pool.push(c);

	const ledCard = view.trick.cards.length ? INDEX[view.trick.cards[0].card] : -1;
	const cardsLeftPerPlayer = myHand.length;
	const endDepth = cfg.endgameDepth ?? 9;
	const useExactEndgame = cfg.endgameExact !== false && cardsLeftPerPlayer <= endDepth;

	const maxWorlds = useExactEndgame
		? (cardsLeftPerPlayer <= 5 ? 240 : cardsLeftPerPlayer <= 7 ? 120 : 50)
		: (cfg.handWorlds || 200);

	const rng = makeFastRng(seed + ':sd2');
	const sums = new Float64Array(reps.length);
	const cnts = new Int32Array(reps.length);
	const alive = new Uint8Array(reps.length).fill(1);
	let aliveCnt = reps.length;

	const solver = useExactEndgame ? getSolver(rules) : null;
	const slip = cfg.rolloutSlip ?? 0.05;
	const oppDiscTilt = cfg.oppDiscTilt ?? (rules.keepsDiscard ? 6.0 : 1.0);

	const oppHand = new Int8Array(oppNeed);
	const myNext = new Int8Array(myHand.length - 1);
	const eligForHand = new Int8Array(pool.length);
	const restAfterHand = new Int8Array(pool.length);

	let worldsDone = 0, totalWork = 0;
	const workCap = useExactEndgame ? (cfg.endgameNodeCap || 1300000) : (cfg.rolloutPlayCap || 320000);

	const nonBarred = [];
	for (const c of pool) if (!rules.isBarred[c]) nonBarred.push(c);

	// Precompute rational dealer-discard weights for nonBarred pool cards
	const nbWeight = new Float64Array(nonBarred.length);
	for (let j = 0; j < nonBarred.length; j++) {
		const c = nonBarred[j];
		if (oppDiscTilt <= 1.0) nbWeight[j] = 1.0;
		else if (CARD_IS_TRUMP[c]) nbWeight[j] = 0.04;
		else if (rules.tw[c] >= 40) nbWeight[j] = oppDiscTilt * 3.0; // Queen (4 pts)
		else if (rules.tw[c] >= 28) nbWeight[j] = oppDiscTilt * 1.6; // Knight (3 pts)
		else if (rules.tw[c] >= 16) nbWeight[j] = oppDiscTilt * 0.7; // Jack (2 pts)
		else nbWeight[j] = 0.45; // Plain card (for void making)
	}

	for (let w = 0; w < maxWorlds * 2 && worldsDone < maxWorlds; w++) {
		if (totalWork >= workCap && worldsDone >= 16) break;

		let oppDiscTw = 0;
		const usedDisc = new Uint8Array(78);
		if (oppDiscNeed > 0) {
			if (nonBarred.length < oppDiscNeed) break;
			for (let d = 0; d < oppDiscNeed; d++) {
				let totW = 0;
				for (let j = 0; j < nonBarred.length; j++) if (!usedDisc[nonBarred[j]]) totW += nbWeight[j];
				let u = rng.next() * totW;
				let chosen = -1;
				for (let j = 0; j < nonBarred.length; j++) {
					const c = nonBarred[j];
					if (usedDisc[c]) continue;
					u -= nbWeight[j];
					if (u <= 0) { chosen = c; break; }
				}
				if (chosen < 0) chosen = nonBarred.find((c) => !usedDisc[c]);
				usedDisc[chosen] = 1;
				oppDiscTw += rules.tw[chosen];
			}
		}

		let eLen = 0, rLen = 0;
		for (let i = 0; i < pool.length; i++) {
			const c = pool[i];
			if (usedDisc[c]) continue;
			const isVoid = (rules.foolTrump || c !== FOOL_IDX) && ((oppVoidMask & (1 << CARD_SUIT[c])) !== 0);
			if (isVoid) restAfterHand[rLen++] = c;
			else eligForHand[eLen++] = c;
		}
		if (eLen < oppNeed) continue;

		for (let j = 0; j < oppNeed; j++) {
			const r = j + rng.int(eLen - j);
			const tmp = eligForHand[j]; eligForHand[j] = eligForHand[r]; eligForHand[r] = tmp;
			oppHand[j] = eligForHand[j];
		}
		for (let j = oppNeed; j < eLen; j++) restAfterHand[rLen++] = eligForHand[j];

		const stStats = remStockR > 0 ? stockStats(rules, restAfterHand, 0, Math.min(remStockR, rLen)) : { sum: 0, varPop: 0 };
		const baseP0 = pts[0] + (opp === 0 && rules.keepsDiscard ? oppDiscTw : 0);
		const baseP1 = pts[1] + (opp === 1 && rules.keepsDiscard ? oppDiscTw : 0);

		worldsDone++;
		const worldRollSeed = `${seed}:wr${w}`;

		for (let ci = 0; ci < reps.length; ci++) {
			if (!alive[ci]) continue;
			const playCard = reps[ci].ci;
			let p = 0;
			for (let k = 0; k < myHand.length; k++) if (myHand[k] !== playCard) myNext[p++] = myHand[k];

			let p0 = baseP0, p1 = baseP1;
			let nf0 = nonFoolCount[0], nf1 = nonFoolCount[1];
			let mw0 = minWon[0], mw1 = minWon[1], fOwn = foolOwner;
			let nextToAct, nextLed, w0Init = 0;

			if (ledCard < 0) { nextLed = playCard; nextToAct = opp; }
			else {
				const leader = opp;
				const winner = followBeatsLead(rules, ledCard, playCard) ? me : leader;
				let tFool = -1;
				if (!rules.foolTrump && ledCard === FOOL_IDX) { tFool = leader; fOwn = leader; if (leader === 0) p0 += rules.tw[ledCard]; else p1 += rules.tw[ledCard]; }
				else if (winner === 0) { p0 += rules.tw[ledCard]; nf0++; if (rules.tw[ledCard] < mw0) mw0 = rules.tw[ledCard]; }
				else { p1 += rules.tw[ledCard]; nf1++; if (rules.tw[ledCard] < mw1) mw1 = rules.tw[ledCard]; }
				if (!rules.foolTrump && playCard === FOOL_IDX) { tFool = me; fOwn = me; if (me === 0) p0 += rules.tw[playCard]; else p1 += rules.tw[playCard]; }
				else if (winner === 0) { p0 += rules.tw[playCard]; nf0++; if (rules.tw[playCard] < mw0) mw0 = rules.tw[playCard]; }
				else { p1 += rules.tw[playCard]; nf1++; if (rules.tw[playCard] < mw1) mw1 = rules.tw[playCard]; }
				if (rules.hasPrizeStock) {
					let drawer = winner;
					if (tFool >= 0) {
						if (rules.prizeFoolTrick === 'fool_owner') drawer = tFool;
						else if (rules.prizeFoolTrick === 'nobody') drawer = -1;
					}
					if (drawer === 0) w0Init = 1;
				}
				nextLed = -1; nextToAct = winner;
			}

			const h0 = me === 0 ? myNext : oppHand;
			const h1 = me === 1 ? myNext : oppHand;
			const gAfter = playedDead.slice();
			gAfter[playCard] = 1;
			const v0Init = me === 0 ? myVoidMask : oppVoidMask;
			const v1Init = me === 1 ? myVoidMask : oppVoidMask;
			let val;

			if (useExactEndgame) {
				solver.newSearch(cardsLeftPerPlayer <= 7 ? 30000 : 40000);
				const st = {
					h0, len0: h0.length, h1, len1: h1.length,
					toAct: nextToAct, ledCard: nextLed, pts0: p0, pts1: p1,
					nonFool0: nf0, nonFool1: nf1, minWon0: mw0, minWon1: mw1, foolOwner: fOwn,
					tricksWon0: w0Init, remStockCount: remStockR, stockTwSum: stStats.sum, stockVarPop: stStats.varPop, me,
				};
				val = solver.solve(st);
				totalWork += solver.nodes;
				if (solver.aborted) {
					const rRng = slip > 0 ? makeFastRng(worldRollSeed) : null;
					val = fastRolloutHand(rules, h0, h0.length, h1, h1.length, nextToAct, nextLed, p0, p1, nf0, nf1, mw0, mw1, fOwn, w0Init, me, remStockR, stStats.sum, stStats.varPop, gAfter, v0Init, v1Init, rRng, slip);
				}
			} else {
				const rRng = slip > 0 ? makeFastRng(worldRollSeed) : null;
				val = fastRolloutHand(rules, h0, h0.length, h1, h1.length, nextToAct, nextLed, p0, p1, nf0, nf1, mw0, mw1, fOwn, w0Init, me, remStockR, stStats.sum, stStats.varPop, gAfter, v0Init, v1Init, rRng, slip);
				totalWork += h0.length + h1.length;
			}
			sums[ci] += val;
			cnts[ci]++;
		}

		const hStart = cfg.halvingStart || 28;
		if (aliveCnt > 2 && worldsDone >= hStart && (worldsDone === hStart || worldsDone === hStart * 2 || worldsDone === hStart * 4)) {
			const idx = [];
			for (let i = 0; i < reps.length; i++) if (alive[i]) idx.push(i);
			idx.sort((a, b) => (sums[b] / cnts[b]) - (sums[a] / cnts[a]));
			const keep = Math.max(2, Math.ceil(idx.length / 2));
			for (let k = keep; k < idx.length; k++) { alive[idx[k]] = 0; aliveCnt--; }
		}
	}

	if (worldsDone === 0) return fallbackChoose({ game: rules.game, view, level: cfg.fallbackLevel, seed });

	let bestIdx = -1;
	for (let i = 0; i < reps.length; i++) {
		if (!alive[i] || cnts[i] === 0) continue;
		if (bestIdx < 0) { bestIdx = i; continue; }
		const mI = sums[i] / cnts[i], mB = sums[bestIdx] / cnts[bestIdx];
		if (mI > mB + 1e-9 || (Math.abs(mI - mB) <= 1e-9 && rules.tw[reps[i].ci] < rules.tw[reps[bestIdx].ci])) bestIdx = i;
	}
	return { action: reps[bestIdx].a, stats: { worlds: worldsDone, plays: totalWork, candidates: reps.length } };
}

// ---------- MODE 3: OPEN PILES (baronetti) ----------
const P_OPEN0 = new Int8Array(8), P_OPEN1 = new Int8Array(8), P_LEG = new Int8Array(8);
const P_MAP0 = new Int8Array(78), P_MAP1 = new Int8Array(78);

function fastRolloutPiles(rules, piles0, piles1, openFlag0, openFlag1, fromPile0, fromPile1, toActIn, ledIn, pts0In, pts1In, nf0In, nf1In, mw0In, mw1In, fOwnIn, me, rng, slip) {
	const nP = piles0.length;
	const l0 = new Int8Array(nP), l1 = new Int8Array(nP);
	const o0 = new Uint8Array(nP), o1 = new Uint8Array(nP);
	let tot0 = 0, tot1 = 0;
	for (let k = 0; k < nP; k++) {
		l0[k] = piles0[k].length; tot0 += l0[k]; o0[k] = openFlag0[k];
		l1[k] = piles1[k].length; tot1 += l1[k]; o1[k] = openFlag1[k];
	}
	let fp0 = fromPile0, fp1 = fromPile1;
	let toAct = toActIn, led = ledIn;
	let pts0 = pts0In, pts1 = pts1In, nf0 = nf0In, nf1 = nf1In, mw0 = mw0In, mw1 = mw1In, fOwn = fOwnIn;
	const tw = rules.tw, foolTrump = rules.foolTrump;
	let trickNum = 0, totalTricks = Math.max(tot0, tot1);

	while (tot0 > 0 && tot1 > 0) {
		let oc0 = 0, oc1 = 0;
		for (let k = 0; k < nP; k++) {
			if (o0[k] && l0[k] > 0) { const c = piles0[k][l0[k] - 1]; P_OPEN0[oc0++] = c; P_MAP0[c] = k; }
			if (o1[k] && l1[k] > 0) { const c = piles1[k][l1[k] - 1]; P_OPEN1[oc1++] = c; P_MAP1[c] = k; }
		}
		const myOpen = toAct === 0 ? P_OPEN0 : P_OPEN1, myOC = toAct === 0 ? oc0 : oc1;
		const oppOpen = toAct === 0 ? P_OPEN1 : P_OPEN0, oppOC = toAct === 0 ? oc1 : oc0;
		const mySz = toAct === 0 ? l0 : l1, myMap = toAct === 0 ? P_MAP0 : P_MAP1;

		const nLeg = legalPlaysInto(rules, myOpen, myOC, led, P_LEG);
		const c = nLeg === 1 ? P_LEG[0] : smartPlay2p(rules, P_LEG, nLeg, led, myOpen, myOC, toAct === 0 ? pts0 : pts1, toAct === 0 ? pts1 : pts0, trickNum, totalTricks, oppOpen, oppOC, mySz, myMap, rng, slip);

		const pk = myMap[c];
		if (toAct === 0) { l0[pk]--; o0[pk] = 0; fp0 = pk; tot0--; }
		else { l1[pk]--; o1[pk] = 0; fp1 = pk; tot1--; }

		if (led < 0) { led = c; toAct = 1 - toAct; }
		else {
			const leader = 1 - toAct;
			const winner = followBeatsLead(rules, led, c) ? toAct : leader;
			if (!foolTrump && led === FOOL_IDX) { fOwn = leader; if (leader === 0) pts0 += tw[led]; else pts1 += tw[led]; }
			else if (winner === 0) { pts0 += tw[led]; nf0++; if (tw[led] < mw0) mw0 = tw[led]; }
			else { pts1 += tw[led]; nf1++; if (tw[led] < mw1) mw1 = tw[led]; }
			if (!foolTrump && c === FOOL_IDX) { fOwn = toAct; if (toAct === 0) pts0 += tw[c]; else pts1 += tw[c]; }
			else if (winner === 0) { pts0 += tw[c]; nf0++; if (tw[c] < mw0) mw0 = tw[c]; }
			else { pts1 += tw[c]; nf1++; if (tw[c] < mw1) mw1 = tw[c]; }
			if (fp0 >= 0 && l0[fp0] > 0) o0[fp0] = 1;
			if (fp1 >= 0 && l1[fp1] > 0) o1[fp1] = 1;
			fp0 = -1; fp1 = -1; led = -1; toAct = winner; trickNum++;
		}
	}
	if (tot0 > 0) {
		for (let k = 0; k < nP; k++) for (let j = 0; j < l0[k]; j++) { const c = piles0[k][j]; pts0 += tw[c]; nf0++; if (tw[c] < mw0) mw0 = tw[c]; }
	} else if (tot1 > 0) {
		for (let k = 0; k < nP; k++) for (let j = 0; j < l1[k]; j++) { const c = piles1[k][j]; pts1 += tw[c]; nf1++; if (tw[c] < mw1) mw1 = tw[c]; }
	}
	const [fp0s, fp1s] = applyFoolExchange(rules, pts0, pts1, nf0, nf1, mw0, mw1, fOwn);
	const myP = me === 0 ? fp0s : fp1s, oppP = me === 0 ? fp1s : fp0s;
	const diff = myP - oppP;
	const win = rules.thresholdTargetTw !== null
		? (myP >= rules.thresholdTargetTw ? 1.0 : oppP >= rules.thresholdTargetTw ? 0.0 : 0.5)
		: (diff > 0 ? 1.0 : diff < 0 ? 0.0 : 0.5);
	return win + 0.03 * Math.tanh(diff / 96);
}

function decideOpenPiles(rules, view, seed, cfg) {
	const me = view.seat, opp = 1 - me, legal = view.legal;
	if (legal.length === 1) return { action: legal[0], stats: { worlds: 0, plays: 0, candidates: 1 } };

	const op = view.open_piles;
	const nP = op.piles[0].length;
	const known = new Uint8Array(78);
	for (const t of view.tricks) for (const p of t.cards) known[INDEX[p.card]] = 1;
	for (const p of view.trick.cards) known[INDEX[p.card]] = 1;
	for (let q = 0; q < 2; q++) {
		for (const c of (op.shown && op.shown[q]) || []) known[INDEX[c]] = 1;
		for (const p of op.piles[q]) if (p.top) known[INDEX[p.top]] = 1;
	}
	const pool = [];
	for (let c = 0; c < 78; c++) if (!known[c]) pool.push(c);

	const { pts, nonFoolCount, minWon, foolOwner } = basePointsFromView(rules, view);
	const ledCard = view.trick.cards.length ? INDEX[view.trick.cards[0].card] : -1;
	let oppFromPile = -1;
	if (ledCard >= 0) {
		for (let k = 0; k < nP; k++) if (op.piles[opp][k].size > 0 && op.piles[opp][k].top === null) { oppFromPile = k; break; }
	}

	const pInfo = [op.piles[0], op.piles[1]];
	const legalIdx = legal.map((a) => INDEX[a.card]);
	const myCardToPile = new Int8Array(78).fill(-1);
	for (let k = 0; k < nP; k++) if (pInfo[me][k].top) myCardToPile[INDEX[pInfo[me][k].top]] = k;

	const oppOpenArr = new Int8Array(nP);
	const oppCardToPile = new Int8Array(78).fill(-1);
	let oppOpenLen = 0;
	for (let k = 0; k < nP; k++) {
		if (pInfo[opp][k].top) {
			const ci = INDEX[pInfo[opp][k].top];
			oppOpenArr[oppOpenLen++] = ci;
			oppCardToPile[ci] = k;
		}
	}

	const W = cfg.pileWorlds || 300;
	const slip = cfg.pileSlip ?? 0.04;
	const useTwoPlyLead = cfg.pileTwoPly !== false && ledCard < 0 && oppOpenLen > 0;
	const rng = makeFastRng(seed + ':piles2');
	const poolArr = Int8Array.from(pool);
	const poolLen = poolArr.length;

	const pairs = [];
	const oppLegBuf = new Int8Array(8);
	for (let i = 0; i < legalIdx.length; i++) {
		if (useTwoPlyLead) {
			const nOpp = legalPlaysInto(rules, oppOpenArr, oppOpenLen, legalIdx[i], oppLegBuf);
			const replies = [];
			for (let j = 0; j < nOpp; j++) replies.push(oppLegBuf[j]);
			pairs.push({ i, ci: legalIdx[i], replies, sums: new Float64Array(replies.length) });
		} else {
			pairs.push({ i, ci: legalIdx[i], replies: null, sum: 0 });
		}
	}

	const piles0 = Array.from({ length: nP }, (_, k) => new Int8Array(pInfo[0][k].size));
	const piles1 = Array.from({ length: nP }, (_, k) => new Int8Array(pInfo[1][k].size));
	const oFlag0 = new Uint8Array(nP), oFlag1 = new Uint8Array(nP);
	for (let k = 0; k < nP; k++) {
		oFlag0[k] = pInfo[0][k].top ? 1 : 0;
		oFlag1[k] = pInfo[1][k].top ? 1 : 0;
		if (pInfo[0][k].top) piles0[k][pInfo[0][k].size - 1] = INDEX[pInfo[0][k].top];
		if (pInfo[1][k].top) piles1[k][pInfo[1][k].size - 1] = INDEX[pInfo[1][k].top];
	}

	let totalPlays = 0;
	for (let w = 0; w < W; w++) {
		shuffleInPlace(poolArr, poolLen, rng);
		let u = 0;
		for (let k = 0; k < nP; k++) {
			const cov0 = pInfo[0][k].size - oFlag0[k];
			for (let j = 0; j < cov0; j++) piles0[k][j] = poolArr[u++];
			const cov1 = pInfo[1][k].size - oFlag1[k];
			for (let j = 0; j < cov1; j++) piles1[k][j] = poolArr[u++];
		}
		const wSeed = slip > 0 ? `${seed}:pr${w}` : null;

		for (const item of pairs) {
			const playCard = item.ci;
			const myPk = myCardToPile[playCard];
			if (useTwoPlyLead) {
				for (let ri = 0; ri < item.replies.length; ri++) {
					const oc = item.replies[ri];
					const oppPk = oppCardToPile[oc];
					const winner = followBeatsLead(rules, playCard, oc) ? opp : me;
					let p0 = pts[0], p1 = pts[1], nf0 = nonFoolCount[0], nf1 = nonFoolCount[1];
					let mw0 = minWon[0], mw1 = minWon[1], fOwn = foolOwner;
					if (!rules.foolTrump && playCard === FOOL_IDX) { fOwn = me; if (me === 0) p0 += rules.tw[playCard]; else p1 += rules.tw[playCard]; }
					else if (winner === 0) { p0 += rules.tw[playCard]; nf0++; if (rules.tw[playCard] < mw0) mw0 = rules.tw[playCard]; }
					else { p1 += rules.tw[playCard]; nf1++; if (rules.tw[playCard] < mw1) mw1 = rules.tw[playCard]; }
					if (!rules.foolTrump && oc === FOOL_IDX) { fOwn = opp; if (opp === 0) p0 += rules.tw[oc]; else p1 += rules.tw[oc]; }
					else if (winner === 0) { p0 += rules.tw[oc]; nf0++; if (rules.tw[oc] < mw0) mw0 = rules.tw[oc]; }
					else { p1 += rules.tw[oc]; nf1++; if (rules.tw[oc] < mw1) mw1 = rules.tw[oc]; }

					const pk0 = me === 0 ? myPk : oppPk, pk1 = me === 1 ? myPk : oppPk;
					const saved0 = piles0[pk0], saved1 = piles1[pk1];
					piles0[pk0] = saved0.subarray(0, saved0.length - 1);
					piles1[pk1] = saved1.subarray(0, saved1.length - 1);
					const nO0 = oFlag0.slice(), nO1 = oFlag1.slice();
					nO0[pk0] = piles0[pk0].length > 0 ? 1 : 0;
					nO1[pk1] = piles1[pk1].length > 0 ? 1 : 0;

					const rRng = wSeed ? makeFastRng(wSeed) : null;
					item.sums[ri] += fastRolloutPiles(rules, piles0, piles1, nO0, nO1, -1, -1, winner, -1, p0, p1, nf0, nf1, mw0, mw1, fOwn, me, rRng, slip);
					totalPlays += 40;
					piles0[pk0] = saved0; piles1[pk1] = saved1;
				}
			} else {
				let p0 = pts[0], p1 = pts[1], nf0 = nonFoolCount[0], nf1 = nonFoolCount[1];
				let mw0 = minWon[0], mw1 = minWon[1], fOwn = foolOwner;
				const savedMy = (me === 0 ? piles0 : piles1)[myPk];
				(me === 0 ? piles0 : piles1)[myPk] = savedMy.subarray(0, savedMy.length - 1);
				const nO0 = oFlag0.slice(), nO1 = oFlag1.slice();
				let nextToAct, nextLed, fp0 = -1, fp1 = -1;
				if (ledCard < 0) {
					if (me === 0) { nO0[myPk] = 0; fp0 = myPk; } else { nO1[myPk] = 0; fp1 = myPk; }
					nextLed = playCard; nextToAct = opp;
				} else {
					const winner = followBeatsLead(rules, ledCard, playCard) ? me : opp;
					if (!rules.foolTrump && ledCard === FOOL_IDX) { fOwn = opp; if (opp === 0) p0 += rules.tw[ledCard]; else p1 += rules.tw[ledCard]; }
					else if (winner === 0) { p0 += rules.tw[ledCard]; nf0++; if (rules.tw[ledCard] < mw0) mw0 = rules.tw[ledCard]; }
					else { p1 += rules.tw[ledCard]; nf1++; if (rules.tw[ledCard] < mw1) mw1 = rules.tw[ledCard]; }
					if (!rules.foolTrump && playCard === FOOL_IDX) { fOwn = me; if (me === 0) p0 += rules.tw[playCard]; else p1 += rules.tw[playCard]; }
					else if (winner === 0) { p0 += rules.tw[playCard]; nf0++; if (rules.tw[playCard] < mw0) mw0 = rules.tw[playCard]; }
					else { p1 += rules.tw[playCard]; nf1++; if (rules.tw[playCard] < mw1) mw1 = rules.tw[playCard]; }
					if (me === 0) { nO0[myPk] = piles0[myPk].length > 0 ? 1 : 0; if (oppFromPile >= 0) nO1[oppFromPile] = piles1[oppFromPile].length > 0 ? 1 : 0; }
					else { nO1[myPk] = piles1[myPk].length > 0 ? 1 : 0; if (oppFromPile >= 0) nO0[oppFromPile] = piles0[oppFromPile].length > 0 ? 1 : 0; }
					nextLed = -1; nextToAct = winner;
				}
				const rRng = wSeed ? makeFastRng(wSeed) : null;
				item.sum += fastRolloutPiles(rules, piles0, piles1, nO0, nO1, fp0, fp1, nextToAct, nextLed, p0, p1, nf0, nf1, mw0, mw1, fOwn, me, rRng, slip);
				totalPlays += 40;
				(me === 0 ? piles0 : piles1)[myPk] = savedMy;
			}
		}
	}

	let bestI = 0, bestVal = -1e9;
	for (const item of pairs) {
		let val;
		if (useTwoPlyLead) {
			val = 1e9;
			for (let ri = 0; ri < item.replies.length; ri++) {
				const ev = item.sums[ri] / W;
				if (ev < val) val = ev;
			}
		} else val = item.sum / W;
		if (val > bestVal + 1e-9 || (Math.abs(val - bestVal) <= 1e-9 && rules.tw[item.ci] < rules.tw[legalIdx[bestI]])) {
			bestVal = val; bestI = item.i;
		}
	}
	return { action: legal[bestI], stats: { worlds: W, plays: totalPlays, candidates: legal.length } };
}

export function makeBotV2(cfg = {}) {
	return function chooseAction({ game, view, level, seed }) {
		const rules = compileRules(game);
		if (!rules.fast2p) return fallbackChoose({ game, view, level, seed });
		const legal = view.legal;
		if (!legal || !legal.length) return { action: null };

		const claim = legal.find((a) => a.type === 'claim_fuora');
		if (claim && rules.fuoraTargetTw !== null) {
			const myLivePts = view.points && typeof view.points.mine === 'number'
				? Math.round(view.points.mine * 12)
				: basePointsFromView(rules, view).pts[view.seat];
			if (myLivePts >= rules.fuoraTargetTw) return { action: claim };
		}
		const showF = legal.find((a) => a.type === 'show_fool');
		if (showF) return { action: showF };

		const filtered = legal.some((a) => a.type === 'claim_fuora') && legal.some((a) => a.type !== 'claim_fuora')
			? legal.filter((a) => a.type !== 'claim_fuora') : legal;
		if (filtered.length === 1) return { action: filtered[0] };

		const t = filtered[0].type;
		const fullCfg = { ...cfg, fallbackLevel: level };
		if (t === 'discard') return decideDiscard2p(rules, { ...view, legal: filtered }, String(seed), fullCfg);
		if (t !== 'play') return fallbackChoose({ game, view, level, seed });

		if (rules.hasOpenPiles && view.open_piles) return decideOpenPiles(rules, { ...view, legal: filtered }, String(seed), fullCfg);
		if (rules.hasRepeat && rules.hasFuora) return decideRepeatFuora(rules, { ...view, legal: filtered }, String(seed), fullCfg);
		return decideSingleDealPlay(rules, { ...view, legal: filtered }, String(seed), fullCfg);
	};
}

export const chooseAction = makeBotV2();
