// Shared code of bot.mjs: a play policy for rollouts, an exact two-player alpha-beta solver with a transposition table,
// and closed-form continuation values. It reads rules only from `rules`. See REPORT.md in this folder.
import {
	FOOL_IDX, CARD_SUIT, CARD_IS_TRUMP,
	followBeatsLead, legalPlaysInto, applyFoolExchange, normCdf, mortoRaoBlackwellWinProb
} from './fastsim.mjs';

// ---------- 1. Closed-form continuation win probability for repeat+fuora games ----------
// At the end of a round (when neither player reached `target`), both players draw `handSize` cards
// from the remaining stock `stockCards` (length `stockLen`). The state is fully characterized by:
//   needMe = target - myPts (twelfths), needOpp = target - oppPts (twelfths),
//   nextLeader (0 = me, 1 = opp), and the remaining stock's card-point statistics.
export function fuoraContinuationProb(rules, myPts, oppPts, meLeadsNext, stockTwSum, stockCount, stockVarPop) {
	const T = rules.fuoraTargetTw;
	if (myPts >= T && oppPts < T) return 1.0;
	if (oppPts >= T && myPts < T) return 0.0;
	if (stockCount < 2 * rules.handSize) {
		// Stock exhausted before anyone reached target -> draw (0.5 credit)
		return 0.5;
	}
	const needMe = T - myPts;
	const needOpp = T - oppPts;
	const remRounds = Math.floor(stockCount / (2 * rules.handSize));
	const usableCards = remRounds * 2 * rules.handSize;
	const meanCard = stockTwSum / stockCount;
	const expectedTotalRemaining = meanCard * usableCards;

	// If remaining usable stock cannot even let EITHER player reach target, it's a draw;
	// if one is much closer, model expected points per round for each player.
	// Empirically in 2p trick-taking, each player wins ~half the dealt points per round,
	// with a slight edge (~0.55 tricks or ~1.2 book pts in 12ths = ~14 twelfths) to the round leader.
	// Even more importantly, the leader gets FIRST claim opportunity when crossing the threshold!
	const leadEdgeTw = rules.plainValue === 0 ? 10 : 14; // about 0.8 to 1.2 book points of lead advantage
	const remPointsPerSide = expectedTotalRemaining * 0.5;

	// How many rounds until me vs opp crosses target?
	// Use Gaussian race model: after `k` rounds (2*handSize*k cards), my gain ~ Normal(mu_me, var_me),
	// opp gain ~ Normal(mu_opp, var_opp), negatively correlated (zero-sum of points dealt in those rounds!).
	// The race is decided at the crossing point `totalPtsDealt` about needMe + needOpp (capped by expectedTotalRemaining)
	const totalNeeded = needMe + needOpp;
	const effectiveBudget = Math.min(totalNeeded, expectedTotalRemaining);
	// Expected difference in surplus (myGain - needMe) - (oppGain - needOpp) = (myGain - oppGain) + (needOpp - needMe)
	// Expected (myGain - oppGain) is about (meLeadsNext ? +leadEdgeTw : -leadEdgeTw)
	const expAdvantage = (needOpp - needMe) + (meLeadsNext ? leadEdgeTw : -leadEdgeTw);

	// Variance of (myGain - oppGain) over `nCards` dealt cards:
	// Each trick swaps about 2 cards; roughly Var(myGain - oppGain) is about nCards * (meanCard^2 + stockVarPop) * 0.9
	const nCards = Math.min(usableCards, Math.max(2 * rules.handSize, effectiveBudget / Math.max(1, meanCard)));
	const cardSecondMoment = meanCard * meanCard + stockVarPop;
	const stdDiff = Math.sqrt(Math.max(144, nCards * cardSecondMoment * 0.85));

	// Probability of running out of stock before anyone reaches target (matters if both need a lot near end of deck)
	if (needMe > expectedTotalRemaining * 0.72 && needOpp > expectedTotalRemaining * 0.72) {
		// Blend toward 0.5 when stock is nearly empty and neither can likely reach target
		const pReach = normCdf((expectedTotalRemaining * 0.55 - Math.min(needMe, needOpp)) / Math.max(12, stdDiff * 0.5));
		return 0.5 + pReach * (normCdf(expAdvantage / stdDiff) - 0.5);
	}
	return normCdf(expAdvantage / stdDiff);
}

// ---------- 2. Two-player tactical play policy that reads only the rules ----------
// Used inside rollouts (with slip=0 or small slip) and move ordering.
// Fixes known problems of the library policy `greedyPlay`:
//  - Uses true effective card values (twelfths) instead of raw values.v
//  - NEVER dumps Bagatto/honours under a plain trump when holding a higher trump
//  - Properly overtrumps plain trumps when worth it (always in prize_stock / plainValue>0 / high card count / tempo)
//  - Properly uses the Excuse Fool (saves vulnerable courts/Bagatto, unblocks piles, ducks losing tricks)
//  - Open-piles aware (when oppOpen is provided): hunts exposed honours/courts/Bagatto, avoids leading into opp's winners, balances piles!
//  - Fuora-target aware: wins aggressively when close to target or when opponent is close to target!
export function smartPlay2p(rules, legal, nLegal, ledCard, hand, handLen, seatPts, oppPts, trickNum, totalTricks, oppOpen, oppOpenLen, pileSizes, myCardPile, rng, slip) {
	if (nLegal === 1) return legal[0];
	if (slip > 0 && rng && rng.next() < slip) return legal[rng.int(nLegal)];

	const tw = rules.tw;
	const str = rules.str;
	const foolTrump = rules.foolTrump;
	const prizeValue = rules.hasPrizeStock ? 14 : 0; // ~1.17 pts extra value per trick won in prize_stock games

	// Immediate fuora win check when following!
	const fuoraT = rules.fuoraTargetTw;
	const myNeed = fuoraT ? fuoraT - seatPts : 99999;
	const oppNeed = fuoraT ? fuoraT - oppPts : 99999;
	const urgentRace = fuoraT !== null && (myNeed <= 72 || oppNeed <= 72);

	// === CASE A: FOLLOWING (ledCard >= 0) ===
	if (ledCard >= 0) {
		const ledTw = tw[ledCard];
		const ledSuit = (!foolTrump && ledCard === FOOL_IDX) ? -1 : CARD_SUIT[ledCard];

		// If opponent led Excuse Fool, ANY card wins the trick (0 points from Fool since Fool stays with opponent,
		// EXCEPT we win our own card + prize stock + lead!). Play cheapest plain card (or medium/high court if safe? Wait: we keep our own card!).
		// Actually winning with a King/Queen banks our own King/Queen safely!
		if (ledSuit === -1) {
			let bestC = legal[0], bestS = -1e9;
			for (let i = 0; i < nLegal; i++) {
				const c = legal[i];
				// Banking an unprotected court/high-point card (especially Q/N/J/K/Bagatto!) when opponent played Fool is FREE SAFE POINTS!
				let sc = tw[c] * 2.0 - (CARD_IS_TRUMP[c] ? str[c] * 0.6 : str[c] * 0.15);
				// In open_piles, also prefer uncovering taller piles
				if (pileSizes && myCardPile) sc += pileSizes[myCardPile[c]] * 1.5;
				if (sc > bestS) { bestS = sc; bestC = c; }
			}
			return bestC;
		}

		// Partition legal plays into winners, losers, and Excuse Fool
		let hasFool = false;
		let bestWin = -1, bestWinScore = -1e9;
		let bestLose = -1, bestLoseScore = -1e9;
		let minLoseTw = 1e9;
		let winCount = 0, loseCount = 0;

		for (let i = 0; i < nLegal; i++) {
			const c = legal[i];
			if (!foolTrump && c === FOOL_IDX) { hasFool = true; continue; }
			const beats = followBeatsLead(rules, ledCard, c);
			if (beats) {
				winCount++;
				// Prefer winning with:
				// 1. If banking our own vulnerable honour/Bagatto/King safely? Wait: in 2p we are SECOND player, so winning guarantees we KEEP our card!
				//    - Winning a suit trick with K or Q is GREAT (banks points & clears high card safely), EXCEPT saving K if we can win with a weaker court/plain?
				//    - Actually: winning with cheapest STR card that wins, OR banking Bagatto/Q/K if it's our winning card!
				//    - Wait: if we have K and 10 and both beat 7, playing 10 saves K to catch opponent's Q later!
				//      EXCEPT if we need points right now to hit fuora!
				let sc = 0;
				if (fuoraT && (ledTw + tw[c] >= myNeed)) {
					// Instant win this trick -> take it immediately!!
					sc = 10000 + tw[c];
				} else if (CARD_IS_TRUMP[c]) {
					// Winning with trump: prefer lowest strength non-honour trump (don't waste T20/T21/high trumps unnecessarily,
					// and use T1 Bagatto only if it is the only or cheapest way to win a juicy trick (winning with Bagatto saves it)
					if (rules.isHonour[c] && str[c] <= 3) {
						// Bagatto winning a plain suit ruff or beating T0 -> HUGE bonus (saves Bagatto safely!!)
						sc = 500 + ledTw;
					} else {
						// Prefer lowest trump strength that wins; avoid wasting Angel T20 unless capturing high value
						sc = 100 - str[c] * 3.0 - (rules.isHonour[c] ? 18 : 0);
					}
				} else {
					// Winning in plain suit: prefer lowest-strength winning card (keeps K to catch Q/N/J later),
					// slight bonus for winning with a mid-court (J/N) over a plain card? Actually lower strength saves K/Q!
					sc = 100 - str[c] * 2.5;
				}
				if (pileSizes && myCardPile) sc += pileSizes[myCardPile[c]] * 1.2;
				if (sc > bestWinScore) { bestWinScore = sc; bestWin = c; }
			} else {
				loseCount++;
				if (tw[c] < minLoseTw) minLoseTw = tw[c];
				// Losing card: dump LEAST valuable card (by twelfths!), then weakest strength!
				// In open_piles, slight bonus for uncovering a taller pile.
				let sc = -tw[c] * 10.0 - str[c] * 0.4 - (CARD_IS_TRUMP[c] ? 15 : 0);
				if (pileSizes && myCardPile) sc += pileSizes[myCardPile[c]] * 1.5;
				if (sc > bestLoseScore) { bestLoseScore = sc; bestLose = c; }
			}
		}

		// Should we play Excuse Fool?
		if (hasFool) {
			// In open_piles: playing Fool unblocks its pile AND saves any court/honour we'd otherwise lose!
			// Never keep Fool sitting on a tall pile forever!
			if (pileSizes && myCardPile) {
				const fPileSz = pileSizes[myCardPile[FOOL_IDX]];
				// Use Fool if: (a) we can't win and cheapest lose costs >= 18 twelfths (J/N/Q/K/Bagatto!), OR
				// (b) Fool sits on a pile >= 2 cards deep and winning costs a high trump or isn't lucrative
				if (winCount === 0 && minLoseTw >= 18) return FOOL_IDX;
				if (fPileSz >= 3 && (winCount === 0 || (ledTw <= 6 && CARD_IS_TRUMP[bestWin] && str[bestWin] >= 14))) return FOOL_IDX;
			} else {
				// Hand games (venticinque, morto): save Fool to rescue a court/honour (val >= 18, especially Q/K/Bagatto!)
				// when we CANNOT win (or winning would cost T20 on a worthless trick), or near end of hand!
				if (winCount === 0 && minLoseTw >= 18) return FOOL_IDX;
				if (winCount === 0 && handLen <= 4 && minLoseTw >= 6) return FOOL_IDX;
			}
		}

		if (winCount === 0) return bestLose >= 0 ? bestLose : legal[0];
		if (loseCount === 0) return bestWin;

		// Both winning and losing moves exist! Decide whether to WIN or DUCK!
		// Fix over the library policy:
		// 1. If winning gives us immediate fuora -> ALWAYS WIN!
		if (fuoraT && (ledTw + tw[bestWin] >= myNeed)) return bestWin;
		// 2. If ducking lets opponent hit fuora -> ALWAYS WIN!
		if (fuoraT && (ledTw + minLoseTw >= oppNeed)) return bestWin;
		// 3. If our cheapest losing card is valuable (e.g., Bagatto = 54/60 tw, or Q/K/N/J >= 18 tw) -> ALWAYS WIN to save it!!
		//    (This fixes the Bagatto-dumping problem of the library policy.)
		if (minLoseTw >= 18) return bestWin;
		// 4. If winning in a plain suit -> almost ALWAYS win in 2-player! (Takes points + takes lead + denies opponent trick/prize!)
		if (!CARD_IS_TRUMP[bestWin]) return bestWin;
		// 5. Winning with a trump on a TRUMP LEAD or ruff:
		//    Worth of winning = ledTw + minLoseTw + prizeValue + tempo (~8 tw)
		//    Cost of winning = trump strength spent (high trumps T16-T21 are valuable to keep, low/mid trumps are cheap)
		const trickGain = ledTw + minLoseTw + prizeValue + (oppOpen ? 10 : 6);
		const trumpCost = str[bestWin] <= 3 && rules.isHonour[bestWin] ? -20 : // saving Bagatto is a GAIN!
			str[bestWin] >= 19 ? 26 : // Angel/World/19: save unless trick is juicy or prize_stock/urgent
			str[bestWin] >= 14 ? 14 : 6;
		if (trickGain >= trumpCost || urgentRace) return bestWin;
		return bestLose;
	}

	// === CASE B: LEADING (ledCard < 0) ===
	// 1. Open-piles special tactical lead (Baronetti): we SEE oppOpen[0..oppOpenLen-1]!
	if (oppOpen && oppOpenLen > 0) {
		let bestC = legal[0], bestS = -1e9;
		// Analyze opponent's open cards by suit
		const oppSuitCnt = [0, 0, 0, 0, 0];
		const oppSuitMaxStr = [-1, -1, -1, -1, -1];
		const oppSuitMinTw = [999, 999, 999, 999, 999];
		const oppSuitMaxTw = [-1, -1, -1, -1, -1];
		let oppHasFool = false;
		for (let j = 0; j < oppOpenLen; j++) {
			const oc = oppOpen[j];
			if (!foolTrump && oc === FOOL_IDX) { oppHasFool = true; continue; }
			const os = CARD_SUIT[oc];
			oppSuitCnt[os]++;
			if (str[oc] > oppSuitMaxStr[os]) oppSuitMaxStr[os] = str[oc];
			if (tw[oc] < oppSuitMinTw[os]) oppSuitMinTw[os] = tw[oc];
			if (tw[oc] > oppSuitMaxTw[os]) oppSuitMaxTw[os] = tw[oc];
		}

		for (let i = 0; i < nLegal; i++) {
			const c = legal[i];
			const pSz = pileSizes && myCardPile ? pileSizes[myCardPile[c]] : 0;
			if (!foolTrump && c === FOOL_IDX) {
				// Leading Fool gives opponent the trick & lead; only good to unblock a very tall pile when all other leads lose big
				const sc = -22 + pSz * 2.5;
				if (sc > bestS) { bestS = sc; bestC = c; }
				continue;
			}
			const s = CARD_SUIT[c];
			let sc = pSz * 2.8; // keep piles level
			if (oppSuitCnt[s] > 0) {
				// Opponent MUST follow in suit `s`!
				if (str[c] > oppSuitMaxStr[s]) {
					// GUARANTEED WIN! And if opponent has ONLY 1 card in suit `s`, we CAPTURE IT FOR SURE!
					const capturedTw = oppSuitCnt[s] === 1 ? oppSuitMaxTw[s] : oppSuitMinTw[s];
					// Wait: if opp holds Fool, they could duck with Fool to save a big honour
					const foolDiscount = (oppHasFool && capturedTw >= 30) ? 0.55 : 1.0;
					sc += (tw[c] + capturedTw) * 2.4 * foolDiscount + 18;
					// Don't waste Angel T20 to capture a plain T3 unless we're capturing Bagatto/high value
					if (s === 4 && str[c] >= 19 && capturedTw < 24) sc -= 22;
				} else {
					// Opponent CAN beat us in suit `s`!
					// Leading a valuable card into opponent's higher card is terrible!
					sc -= (tw[c] * 2.5 + 14);
					// Exception: if opponent's ONLY card of suit `s` is their King/T20 and we lead a plain card to flush it out?
					// That's only a tiny loss (plain card) and forces out their winner!
					if (tw[c] <= 6 && oppSuitCnt[s] === 1 && oppSuitMaxTw[s] >= 42) sc += 10;
				}
			} else if (s < 4) {
				// Opponent is VOID in plain suit `s`!
				if (oppSuitCnt[4] > 0 && rules.mustTrump) {
					// Opponent MUST ruff with a trump!
					// Great if we lead a cheap plain card (flushes their trump, especially if their ONLY trump is Bagatto/high trump!),
					// TERRIBLE if we lead a court card (K/Q/N/J) into their ruff!
					if (tw[c] <= 6) {
						sc += 8 + (oppSuitCnt[4] === 1 && oppSuitMaxStr[4] >= 16 ? 12 : 0);
					} else {
						sc -= tw[c] * 3.0;
					}
				} else {
					// Opponent has NO card of suit `s` AND NO open trump -> WE WIN UNCONTESTED!!
					// Cash our highest-point card (K/Q/N/J) safely!!
					sc += tw[c] * 2.5 + 22;
				}
			} else {
				// Leading trump when opponent has NO open trumps -> WE WIN UNCONTESTED!
				// Cash Bagatto (54 tw!) safely!! Or win with a low trump to keep Angel!
				if (rules.isHonour[c] && str[c] <= 3) sc += 140; // SAVE BAGATTO FREE!!
				else sc += tw[c] * 1.2 + 16 - str[c] * 0.7;
			}
			if (sc > bestS) { bestS = sc; bestC = c; }
		}
		return bestC;
	}

	// 2. Standard hand-game lead (sedici_2, trentuno, venticinque, morto)
	// Count my trumps and suit lengths
	const sLen = [0, 0, 0, 0, 0];
	let hiTrumps = 0;
	for (let i = 0; i < handLen; i++) {
		const c = hand[i];
		if (!foolTrump && c === FOOL_IDX) continue;
		const cs = CARD_SUIT[c];
		sLen[cs]++;
		if (cs === 4 && str[c] >= 15) hiTrumps++;
	}
	const trumpStrong = sLen[4] >= Math.max(3, Math.ceil(handLen * 0.38)) && hiTrumps >= 2;

	let bestC = legal[0], bestS = -1e9;
	for (let i = 0; i < nLegal; i++) {
		const c = legal[i];
		if (!foolTrump && c === FOOL_IDX) {
			const sc = -50;
			if (sc > bestS) { bestS = sc; bestC = c; }
			continue;
		}
		const s = CARD_SUIT[c];
		let sc = 0;
		if (fuoraT && myNeed <= tw[c] + (rules.plainValue > 0 ? 12 : 0)) {
			// If we hold T20 (guaranteed unstoppable winner!) and winning it hits fuora -> CASH IT NOW!!
			if (s === 4 && str[c] >= 21) sc = 5000;
			else if (s < 4 && str[c] === 14) sc = 200; // King
		}
		if (s === 4) {
			// Trump lead:
			// - If trump-strong: lead high top trumps (T20/T21/T19) to pull opponent's trumps / catch Bagatto
			// - NEVER lead Bagatto (T1) on lead!
			if (rules.isHonour[c] && str[c] <= 3) sc -= 80;
			else if (trumpStrong && str[c] >= 18) sc += 24 + (str[c] - 18) * 3;
			else if (trumpStrong && str[c] <= 8) sc += 12;
			else sc -= 12 + tw[c] * 0.6 + str[c] * 0.4;
		} else {
			// Plain suit lead:
			// - Avoid leading unprotected Q/N/J or a lone King early (lead kings seldom)
			// - Prefer low plain cards from medium/short suits (creating voids / preserving high courts to capture opponent's courts on follow!)
			// - If trump-strong or late game, Kings from long/solid suits are good cashers
			if (tw[c] <= 12) {
				// Plain card (its value comes from the rules): a safe probing lead
				sc += 20 - str[c] * 0.8 + (sLen[s] === 1 ? 6 : sLen[s] === 2 ? 3 : 0);
			} else if (str[c] === 14) {
				// King: wait unless late game or very strong in trumps or urgent race
				sc += (handLen <= 6 || trumpStrong ? 14 : -14) - sLen[s] * 1.0;
			} else {
				// Q / N / J: dangerous to lead into King/ruff; slightly less bad for Jack
				sc -= tw[c] * 0.85;
			}
		}
		if (sc > bestS) { bestS = sc; bestC = c; }
	}
	return bestC;
}

// ---------- 3. Exact 2-player Alpha-Beta Solver with Card-Equivalence & Transposition Table ----------
// Solves a complete 2-player round or endgame EXACTLY!
// Supports:
//  - repeat+fuora rounds (exact immediate fuora claim + closed-form end-of-round continuation)
//  - venticinque endgame (exact final margin -> win prob 1 / 0.5 / 0 + tiny margin tie-breaker!)
//  - morto endgame (exact tricks + closed-form win probability of the remaining prize stock)
//
// State representation is tiny & zero-allocation inside recursion using typed arrays + undo!

// Precompute Zobrist hashes for transposition table (deterministic!)
const ZOBRIST_H0 = new Uint32Array(78);
const ZOBRIST_H1 = new Uint32Array(78);
const ZOBRIST_H0_B = new Uint32Array(78);
const ZOBRIST_H1_B = new Uint32Array(78);
{
	let s = 0x12345678;
	const nxt = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return (t ^ (t >>> 14)) >>> 0; };
	for (let i = 0; i < 78; i++) {
		ZOBRIST_H0[i] = nxt(); ZOBRIST_H0_B[i] = nxt();
		ZOBRIST_H1[i] = nxt(); ZOBRIST_H1_B[i] = nxt();
	}
}

export class ExactSolver2p {
	constructor(rules, ttBits = 16) {
		this.rules = rules;
		this.ttSize = 1 << ttBits;
		this.ttMask = this.ttSize - 1;
		this.ttKeyA = new Uint32Array(this.ttSize);
		this.ttKeyB = new Uint32Array(this.ttSize);
		this.ttVal = new Float64Array(this.ttSize);
		this.ttFlag = new Uint8Array(this.ttSize); // 0=empty, 1=exact, 2=lower, 3=upper
		this.ttGen = new Uint16Array(this.ttSize);
		this.gen = 1;
		this.nodes = 0;
		this.nodeLimit = 200000;
		this.aborted = false;
		// Reusable legal buffers per ply (max 52 plies)
		this.legalBuf = Array.from({ length: 54 }, () => new Int8Array(30));
		this.scoreBuf = Array.from({ length: 54 }, () => new Float32Array(30));
		// Played bitmask (2x32 + 14 bits -> use 3 Uint32s for 78 cards)
		this.played0 = 0;
		this.played1 = 0;
		this.played2 = 0;
	}

	newSearch(nodeLimit = 100000) {
		this.gen = (this.gen + 1) & 0xffff;
		if (this.gen === 0) { this.ttGen.fill(0); this.gen = 1; }
		this.nodes = 0;
		this.nodeLimit = nodeLimit;
		this.aborted = false;
	}

	// Solve from a given state (works for both mid-trick and trick-start!).
	// state: {
	//   h0: Int8Array (cards of seat 0), len0: int,
	//   h1: Int8Array (cards of seat 1), len1: int,
	//   toAct: 0|1, ledCard: int (-1 if leading),
	//   pts0: int (twelfths), pts1: int (twelfths),
	//   nonFool0: int, nonFool1: int, minWon0: int, minWon1: int, foolOwner: -1|0|1,
	//   tricksWon0: int, // for prize_stock (morto): tricks won by seat 0 during THIS search
	//   remStockCount: int, stockTwSum: number, stockVarPop: number, // for morto or repeat+fuora
	//   me: 0|1,
	//   playedMask: [u0, u1, u2] // cards NOT in either hand (for exact card equivalence)
	// }
	// Returns value in [0, 1] (win prob + tiny margin tiebreak) from perspective of `me`!
	solve(st, alpha = -1e9, beta = 1e9) {
		const rules = this.rules;
		const me = st.me;
		const h0 = st.h0.slice(0, st.len0);
		const h1 = st.h1.slice(0, st.len1);

		let hashA = 0, hashB = 0;
		for (let i = 0; i < st.len0; i++) { hashA ^= ZOBRIST_H0[h0[i]]; hashB ^= ZOBRIST_H0_B[h0[i]]; }
		for (let i = 0; i < st.len1; i++) { hashA ^= ZOBRIST_H1[h1[i]]; hashB ^= ZOBRIST_H1_B[h1[i]]; }

		// Track cards still in either hand (bitmask of remaining cards in play, for equivalence pruning!)
		// Two cards in the same suit with same twelfths value and NO card strictly between them remaining in play are treated as equivalent
		let rem0 = 0, rem1 = 0, rem2 = 0;
		const setBit = (c) => { if (c < 30) rem0 |= (1 << c); else if (c < 60) rem1 |= (1 << (c - 30)); else rem2 |= (1 << (c - 60)); };
		const clrBit = (c) => { if (c < 30) rem0 &= ~(1 << c); else if (c < 60) rem1 &= ~(1 << (c - 30)); else rem2 &= ~(1 << (c - 60)); };
		const hasBit = (c) => (c < 30 ? (rem0 & (1 << c)) : c < 60 ? (rem1 & (1 << (c - 30))) : (rem2 & (1 << (c - 60)))) !== 0;

		for (let i = 0; i < st.len0; i++) setBit(h0[i]);
		for (let i = 0; i < st.len1; i++) setBit(h1[i]);

		const tw = rules.tw;
		const str = rules.str;
		const foolTrump = rules.foolTrump;
		const fuoraT = rules.fuoraTargetTw;
		const isMorto = rules.hasPrizeStock;
		const isRepeat = rules.hasRepeat;
		const remStockR = st.remStockCount;
		const stockSum = st.stockTwSum;
		const stockVarPop = st.stockVarPop;
		const suitDesc = rules.suitCardsDesc;
		const rankInSuit = rules.rankInSuit;
		const useTT = (st.len0 + st.len1) >= 6;

		const self = this;

		const evalTerminal = (pts0, pts1, nf0, nf1, mw0, mw1, fOwn, leader, w0) => {
			if (isRepeat && fuoraT !== null) {
				// End of round in sedici_2 / trentuno
				const myP = me === 0 ? pts0 : pts1;
				const oppP = me === 0 ? pts1 : pts0;
				const p = fuoraContinuationProb(rules, myP, oppP, leader === me, stockSum, remStockR, stockVarPop);
				return p + (myP - oppP) * 1e-5;
			}
			const [fp0, fp1] = applyFoolExchange(rules, pts0, pts1, nf0, nf1, mw0, mw1, fOwn);
			const myP = me === 0 ? fp0 : fp1;
			const oppP = me === 0 ? fp1 : fp0;
			if (isMorto) {
				const myW = me === 0 ? w0 : (remStockR - w0);
				const p = mortoRaoBlackwellWinProb(myP - oppP, myW, remStockR, stockSum, stockVarPop);
				const expDiff = (myP - oppP) + (remStockR > 0 ? (2 * myW - remStockR) * (stockSum / remStockR) : 0);
				return p + expDiff * 1e-5;
			}
			// Venticinque / Threshold games (exact end of hand!)
			if (rules.thresholdTargetTw !== null) {
				const win = myP >= rules.thresholdTargetTw ? 1.0 : oppP >= rules.thresholdTargetTw ? 0.0 : 0.5;
				return win + (myP - oppP) * 1e-5;
			}
			const win = myP > oppP ? 1.0 : myP < oppP ? 0.0 : 0.5;
			return win + (myP - oppP) * 1e-5;
		};

		// Recursive alpha-beta
		const ab = (ply, toAct, ledCard, len0, len1, pts0, pts1, nf0, nf1, mw0, mw1, fOwn, w0, hA, hB, al, be) => {
			if (++self.nodes > self.nodeLimit) { self.aborted = true; return 0.5; }

			// Immediate fuora claim check on own_turn (or after trick)
			if (fuoraT !== null) {
				if (toAct === 0 && pts0 >= fuoraT) return me === 0 ? (1.0 + 0.001) : -0.001;
				if (toAct === 1 && pts1 >= fuoraT) return me === 1 ? (1.0 + 0.001) : -0.001;
			}

			// Terminal: both hands empty
			if (len0 === 0 && len1 === 0) {
				return evalTerminal(pts0, pts1, nf0, nf1, mw0, mw1, fOwn, toAct, w0);
			}

			// TT probe ONLY at trick boundary (ledCard < 0) where state is compact!
			// Key includes (hA, hB), toAct, score diff bucket (exact diff!), w0 (for morto), fOwn
			let ttIdx = -1;
			let kA = 0, kB = 0;
			const origAlpha = al;
			if (useTT && ledCard < 0 && len0 >= 2) {
				const diff = pts0 - pts1;
				// Note: in fuora games, BOTH pts0 and pts1 matter (not just diff!), so include both!
				const extra = fuoraT !== null
					? ((pts0 * 977 + pts1 * 31 + toAct) | 0)
					: (((diff + 2000) * 64 + (w0 << 3) + ((fOwn + 1) << 1) + toAct) | 0);
				kA = (hA ^ Math.imul(extra, 2654435761)) >>> 0;
				kB = (hB ^ Math.imul(extra ^ 0x9e3779b9, 2246822519)) >>> 0;
				ttIdx = kA & self.ttMask;
				if (self.ttGen[ttIdx] === self.gen && self.ttKeyA[ttIdx] === kA && self.ttKeyB[ttIdx] === kB) {
					const fl = self.ttFlag[ttIdx];
					const tv = self.ttVal[ttIdx];
					if (fl === 1) return tv;
					if (fl === 2 && tv > al) al = tv;
					else if (fl === 3 && tv < be) be = tv;
					if (al >= be) return tv;
				}
			}

			const myHand = toAct === 0 ? h0 : h1;
			const myLen = toAct === 0 ? len0 : len1;
			const lbuf = self.legalBuf[ply];
			const nLeg = legalPlaysInto(rules, myHand, myLen, ledCard, lbuf);

			// Card equivalence pruning!
			// Two legal cards c1, c2 in the same suit (non-excuse) with identical tw[c] are equivalent
			// if NO card strictly between them in strength is held by the OPPONENT (here: even simpler & exact,
			// no card strictly between them is still in `rem` except cards in `myHand`, or simpler: adjacent in `rem`!).
			// Checking "adjacent in remaining cards of this suit AND same twelfths value" is the test of equivalence used here, for two players
			let mCount = nLeg;
			if (nLeg > 1) {
				// Quick inline dedup for plain cards of identical value that are adjacent in remaining deck
				// Sort lbuf? Instead, mark skipped moves in-place if another legal card of same suit & tw is adjacent in suitDesc!
				let write = 0;
				for (let i = 0; i < nLeg; i++) {
					const c = lbuf[i];
					if (!foolTrump && c === FOOL_IDX) { lbuf[write++] = c; continue; }
					const s = CARD_SUIT[c];
					const rIdx = rankInSuit[c];
					const desc = suitDesc[s];
					// Check if there is a STRONGER card in myHand of same suit & same tw with no opponent card in between
					let dup = false;
					for (let k = rIdx - 1; k >= 0; k--) {
						const hi = desc[k];
						if (!hasBit(hi)) continue; // already played/dead
						// hi is still in play! Is hi in legal (i.e. in myHand)?
						let inLegal = false;
						for (let j = 0; j < nLeg; j++) if (lbuf[j] === hi) { inLegal = true; break; }
						if (inLegal && tw[hi] === tw[c]) { dup = true; }
						break; // stopped at the nearest remaining higher card!
					}
					if (!dup) lbuf[write++] = c;
				}
				mCount = write;
			}

			// Move ordering for fast alpha-beta cutoffs!
			if (mCount > 1) {
				const sbuf = self.scoreBuf[ply];
				if (ledCard >= 0) {
					// Following: try cheapest winning move first, then cheapest losing move
					for (let i = 0; i < mCount; i++) {
						const c = lbuf[i];
						if (!foolTrump && c === FOOL_IDX) { sbuf[i] = 5; continue; }
						const beats = followBeatsLead(rules, ledCard, c);
						sbuf[i] = beats ? (200 - str[c] + tw[c] * 0.5) : (50 - tw[c] * 2 - str[c] * 0.1);
					}
				} else {
					// Leading: try high trumps / winners / cheap plain leads first
					for (let i = 0; i < mCount; i++) {
						const c = lbuf[i];
						if (!foolTrump && c === FOOL_IDX) { sbuf[i] = -50; continue; }
						sbuf[i] = CARD_IS_TRUMP[c] ? (str[c] - (rules.isHonour[c] && str[c] <= 3 ? 60 : 0)) : (20 - tw[c] * 0.3);
					}
				}
				// Insertion sort descending by sbuf
				for (let i = 1; i < mCount; i++) {
					const sc = sbuf[i], cv = lbuf[i];
					let j = i - 1;
					while (j >= 0 && sbuf[j] < sc) { sbuf[j + 1] = sbuf[j]; lbuf[j + 1] = lbuf[j]; j--; }
					sbuf[j + 1] = sc; lbuf[j + 1] = cv;
				}
			}

			const isMax = toAct === me;
			let best = isMax ? -1e9 : 1e9;

			for (let i = 0; i < mCount; i++) {
				const c = lbuf[i];
				// Remove c from myHand (swap with last element)
				let pos = 0;
				while (myHand[pos] !== c) pos++;
				const lastIdx = myLen - 1;
				myHand[pos] = myHand[lastIdx];
				myHand[lastIdx] = c;
				clrBit(c);

				const nLen0 = toAct === 0 ? len0 - 1 : len0;
				const nLen1 = toAct === 1 ? len1 - 1 : len1;
				const nHA = toAct === 0 ? (hA ^ ZOBRIST_H0[c]) >>> 0 : (hA ^ ZOBRIST_H1[c]) >>> 0;
				const nHB = toAct === 0 ? (hB ^ ZOBRIST_H0_B[c]) >>> 0 : (hB ^ ZOBRIST_H1_B[c]) >>> 0;

				let v;
				if (ledCard < 0) {
					// First card of trick -> opponent responds
					v = ab(ply + 1, 1 - toAct, c, nLen0, nLen1, pts0, pts1, nf0, nf1, mw0, mw1, fOwn, w0, nHA, nHB, al, be);
				} else {
					// Second card completes trick!
					const leader = 1 - toAct;
					const beats = followBeatsLead(rules, ledCard, c);
					const winner = beats ? toAct : leader;

					let np0 = pts0, np1 = pts1;
					let nnf0 = nf0, nnf1 = nf1, nmw0 = mw0, nmw1 = mw1, nfOwn = fOwn;
					let nw0 = w0;
					let trickFoolSeat = -1;

					// Process ledCard (played by leader) and c (played by toAct)
					const cards2 = [ledCard, c];
					const seats2 = [leader, toAct];
					for (let k = 0; k < 2; k++) {
						const ck = cards2[k];
						const sk = seats2[k];
						if (!foolTrump && ck === FOOL_IDX) {
							trickFoolSeat = sk;
							nfOwn = sk;
							if (sk === 0) np0 += tw[ck]; else np1 += tw[ck];
						} else {
							if (winner === 0) {
								np0 += tw[ck]; nnf0++;
								if (tw[ck] < nmw0) nmw0 = tw[ck];
							} else {
								np1 += tw[ck]; nnf1++;
								if (tw[ck] < nmw1) nmw1 = tw[ck];
							}
						}
					}
					if (isMorto) {
						let drawer = winner;
						if (trickFoolSeat >= 0) {
							if (rules.prizeFoolTrick === 'fool_owner') drawer = trickFoolSeat;
							else if (rules.prizeFoolTrick === 'nobody') drawer = -1;
						}
						if (drawer === 0) nw0++;
					}

					v = ab(ply + 1, winner, -1, nLen0, nLen1, np0, np1, nnf0, nnf1, nmw0, nmw1, nfOwn, nw0, nHA, nHB, al, be);
				}

				// Restore myHand and bitmask
				setBit(c);
				myHand[lastIdx] = myHand[pos];
				myHand[pos] = c;

				if (self.aborted) return best === -1e9 || best === 1e9 ? 0.5 : best;

				if (isMax) {
					if (v > best) best = v;
					if (best > al) al = best;
				} else {
					if (v < best) best = v;
					if (best < be) be = best;
				}
				if (al >= be) break;
			}

			if (ttIdx >= 0 && !self.aborted) {
				self.ttGen[ttIdx] = self.gen;
				self.ttKeyA[ttIdx] = kA;
				self.ttKeyB[ttIdx] = kB;
				self.ttVal[ttIdx] = best;
				self.ttFlag[ttIdx] = best <= origAlpha ? 3 : best >= beta ? 2 : 1;
			}
			return best;
		};

		return ab(
			0, st.toAct, st.ledCard, st.len0, st.len1,
			st.pts0, st.pts1, st.nonFool0, st.nonFool1, st.minWon0, st.minWon1,
			st.foolOwner, st.tricksWon0, hashA >>> 0, hashB >>> 0, alpha, beta
		);
	}
}
