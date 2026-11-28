// Pure rule compiler and simulator for two-player games, used by bot.mjs and search_core.mjs.
// It reads only the `game` argument and the `view`; it does not look into the state of a hand. See REPORT.md.
import { ALL, INFO, INDEX, FOOL } from '../../../core/cards.js';
import { cardTwelfths } from '../../../core/points.js';
import { compileSelector } from '../../../core/selectors.js';

export const FOOL_IDX = INDEX[FOOL]; // 77
export const SUIT_MAP = { swords: 0, batons: 1, cups: 2, coins: 3, trump: 4 };

// Precompute static card tables indexed 0..77
export const CARD_SUIT = new Uint8Array(78);
export const CARD_IS_TRUMP = new Uint8Array(78);
export const CARD_NUM = new Uint8Array(78);
export const CARD_ID = ALL.slice();
for (let i = 0; i < 78; i++) {
	const info = INFO[ALL[i]];
	CARD_IS_TRUMP[i] = info.trump ? 1 : 0;
	CARD_SUIT[i] = info.trump ? 4 : SUIT_MAP[info.suit];
	CARD_NUM[i] = info.num;
}

const ruleCache = new WeakMap();

export function compileRules(game) {
	let r = ruleCache.get(game);
	if (r) return r;

	const entry = (m) => game.plan.find((e) => e.module === m) || null;
	const hook = (m) => ((game.hooks && game.hooks.tricks) || []).find((e) => e.module === m) || null;

	const tricks = entry('tricks');
	const count = entry('count');
	const result = entry('result');
	const deal = entry('deal');
	const discard = entry('discard');
	const fuora = hook('fuora');
	const prizeStock = hook('prize_stock');
	const openPiles = hook('open_piles');
	const hasRepeat = game.plan.some((e) => e.group);
	const hasContracts = game.plan.some((e) => ['bidding', 'exchange', 'call_partner', 'declarations'].includes(e.module));

	const foolTrump = game.cfg.cards.fool === 'trump';
	const foolExchange = !foolTrump && game.cfg.cards.fool_exchange !== false;
	const foolNoTricksGiveFool = game.cfg.cards.fool_no_tricks === 'give_fool';
	const foolMayLead = !tricks || tricks.set.fool_may_lead !== false;
	const followSuit = !tricks || tricks.set.follow_suit !== false;
	const mustTrump = !tricks || tricks.set.must_trump !== false;
	const mustOvertrump = !!(tricks && tricks.set.must_overtrump);
	const firstLeader = tricks ? tricks.set.first_leader : 'non_dealer';

	const countGroup = count && count.set.group ? count.set.group : 2;
	const plainValue = count && count.set.plain_value !== undefined ? count.set.plain_value : 1;
	const oddCard = count && count.set.odd_card ? count.set.odd_card : 'half_point';

	// Effective point value per card in twelfths (exact when oddCard === 'half_point' or countGroup === 1)
	const tw = new Int16Array(78);
	const rawVal = new Float32Array(78);
	const str = new Int16Array(78);
	const isHonour = new Uint8Array(78);
	const isBarred = new Uint8Array(78);

	// Barred discard predicate (for simple discard rules without conditional exceptions)
	let barPred = () => false;
	if (discard) {
		const parts = [];
		if (discard.set.discard_honours_barred !== false) {
			if (game.cfg.cards.sets && game.cfg.cards.sets.honours) parts.push(compileSelector('set:honours', game.env));
			else parts.push((c) => game.tables.values.v[c] >= 5);
		}
		for (const b of discard.set.barred || []) parts.push(compileSelector(b, game.env));
		barPred = (c) => parts.some((p) => p(c, null));
	}

	let totalDeckTw = 0;
	for (let i = 0; i < 78; i++) {
		const id = ALL[i];
		const t = cardTwelfths(game.tables.values, id, countGroup, plainValue);
		tw[i] = t;
		totalDeckTw += t;
		rawVal[i] = t / 12;
		str[i] = CARD_IS_TRUMP[i] ? (game.tables.trumpStrength[id] || 0) : (game.tables.suitStrength[id] || 0);
		isHonour[i] = game.tables.values.v[id] >= 5 ? 1 : 0;
		isBarred[i] = barPred(id) ? 1 : 0;
	}

	// Minimum plain card value (for Excuse Fool exchange)
	let minPlainTw = 1000;
	for (let i = 0; i < 78; i++) if (i !== FOOL_IDX && tw[i] < minPlainTw) minPlainTw = tw[i];

	// Rank order within each suit (0..4) for card equivalence checks: sorted descending by strength
	const suitCardsDesc = [[], [], [], [], []];
	for (let i = 0; i < 78; i++) {
		if (i === FOOL_IDX && !foolTrump) continue;
		suitCardsDesc[CARD_SUIT[i]].push(i);
	}
	for (let s = 0; s < 5; s++) suitCardsDesc[s].sort((a, b) => str[b] - str[a]);

	// Rank position inside suit (0 = strongest)
	const rankInSuit = new Int8Array(78).fill(-1);
	for (let s = 0; s < 5; s++) {
		suitCardsDesc[s].forEach((c, idx) => { rankInSuit[c] = idx; });
	}

	const keepsDiscard = !discard || discard.set.counts_for !== 'nobody';
	const dealerForfeit = !!(count && count.set.dealer_forfeit);
	const discardCount = discard && typeof discard.set.count === 'number' ? discard.set.count : (deal && deal.set.dealer_extra ? deal.set.dealer_extra : 0);
	const handSize = deal && typeof deal.set.hand_size === 'number' ? deal.set.hand_size : 0;
	const winnerMode = result ? result.set.winner : 'more_points';
	const sign = winnerMode === 'fewest_points' ? -1 : 1;
	const fuoraTargetTw = fuora && Number.isFinite(fuora.set.target) ? Math.round(fuora.set.target * 12) : null;
	const thresholdTargetTw = result && winnerMode === 'threshold' && Number.isFinite(result.set.target) ? Math.round(result.set.target * 12) : null;

	// Supported by fast 2p engine?
	const fast2p = game.seats === 2
		&& !hasContracts
		&& (oddCard === 'half_point' || countGroup === 1)
		&& sign > 0;

	r = {
		game,
		fast2p,
		seats: game.seats,
		foolTrump,
		foolExchange,
		foolNoTricksGiveFool,
		foolMayLead,
		followSuit,
		mustTrump,
		mustOvertrump,
		firstLeader,
		countGroup,
		plainValue,
		oddCard,
		tw,
		rawVal,
		str,
		isHonour,
		isBarred,
		minPlainTw,
		totalDeckTw,
		suitCardsDesc,
		rankInSuit,
		hasDiscard: !!discard,
		discardCount,
		keepsDiscard,
		dealerForfeit,
		hasRepeat,
		handSize,
		hasFuora: !!fuora,
		fuoraTargetTw,
		fuoraClaimWhen: fuora ? fuora.set.claim_when : null,
		hasPrizeStock: !!prizeStock,
		prizeFoolTrick: prizeStock ? prizeStock.set.fool_trick : null,
		hasOpenPiles: !!openPiles,
		pileSizes: deal && Array.isArray(deal.set.piles) ? deal.set.piles : null,
		winnerMode,
		thresholdTargetTw,
		sign,
	};
	ruleCache.set(game, r);
	return r;
}

// Small seeded generator: pure, deterministic, no Math.random
export function makeFastRng(seedStr) {
	let h = 2166136261 >>> 0;
	const s = String(seedStr);
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619) >>> 0;
	}
	let a = h || 0x9e3779b9;
	return {
		next() {
			a = (a + 0x6d2b79f5) | 0;
			let t = Math.imul(a ^ (a >>> 15), 1 | a);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		},
		int(n) {
			return (this.next() * n) | 0;
		},
	};
}

// Does card `follow` beat card `lead` in 2-player trick?
export function followBeatsLead(rules, leadCard, followCard) {
	if (!rules.foolTrump) {
		if (leadCard === FOOL_IDX) return true; // Fool led: follower always wins
		if (followCard === FOOL_IDX) return false; // Fool followed: leader always wins
	}
	const ls = CARD_SUIT[leadCard];
	const fs = CARD_SUIT[followCard];
	if (fs === ls) return rules.str[followCard] > rules.str[leadCard];
	return fs === 4; // trump beats plain suit
}

// Compute legal play card indices from a hand array `cards` when responding to `ledCard` (-1 if leading).
// Writes into `out` array (returns count).
export function legalPlaysInto(rules, cards, len, ledCard, out) {
	let n = 0;
	if (ledCard < 0) {
		if (!rules.foolTrump && !rules.foolMayLead && len > 1) {
			for (let i = 0; i < len; i++) if (cards[i] !== FOOL_IDX) out[n++] = cards[i];
			return n;
		}
		for (let i = 0; i < len; i++) out[n++] = cards[i];
		return n;
	}
	// If Fool led (as excuse), follower may play ANY card
	if (!rules.foolTrump && ledCard === FOOL_IDX) {
		for (let i = 0; i < len; i++) out[n++] = cards[i];
		return n;
	}
	if (!rules.followSuit) {
		for (let i = 0; i < len; i++) out[n++] = cards[i];
		return n;
	}
	const ledSuit = CARD_SUIT[ledCard];
	let hasFool = false;
	for (let i = 0; i < len; i++) {
		const c = cards[i];
		if (!rules.foolTrump && c === FOOL_IDX) { hasFool = true; continue; }
		if (CARD_SUIT[c] === ledSuit) out[n++] = c;
	}
	if (n === 0 && (ledSuit === 4 || rules.mustTrump)) {
		for (let i = 0; i < len; i++) {
			const c = cards[i];
			if (!rules.foolTrump && c === FOOL_IDX) continue;
			if (CARD_SUIT[c] === 4) out[n++] = c;
		}
	}
	if (n > 0) {
		if (rules.mustOvertrump && CARD_SUIT[out[0]] === 4 && CARD_SUIT[ledCard] === 4) {
			const top = rules.str[ledCard];
			let hi = 0;
			for (let i = 0; i < n; i++) if (rules.str[out[i]] > top) out[hi++] = out[i];
			if (hi > 0) n = hi;
		}
		if (hasFool) out[n++] = FOOL_IDX;
		return n;
	}
	// Void in suit and trumps: any card is legal
	for (let i = 0; i < len; i++) out[n++] = cards[i];
	return n;
}

// Compute current exact points (in twelfths) of both seats from view (tricks + own discard + shown + drawn).
// Note: for opponent's discard (hidden), caller adds sampled discard twelfths separately!
export function basePointsFromView(rules, view) {
	const pts = [0, 0];
	const nonFoolCount = [0, 0];
	const minWon = [1000, 1000];
	let foolOwner = -1; // seat who already played/showed Excuse Fool

	const addWon = (seat, cIdx) => {
		pts[seat] += rules.tw[cIdx];
		if (rules.foolTrump || cIdx !== FOOL_IDX) {
			nonFoolCount[seat]++;
			if (rules.tw[cIdx] < minWon[seat]) minWon[seat] = rules.tw[cIdx];
		}
	};

	for (const t of view.tricks) {
		for (const p of t.cards) {
			const ci = INDEX[p.card];
			if (!rules.foolTrump && ci === FOOL_IDX) {
				foolOwner = p.seat;
				pts[p.seat] += rules.tw[ci];
			} else {
				addWon(t.winner, ci);
			}
		}
		if (t.prize) {
			// In morto, prize goes to trick winner (or fool owner per rule)
			let drawer = t.winner;
			if (t.fool !== null && rules.prizeFoolTrick === 'fool_owner') drawer = t.fool;
			else if (t.fool !== null && rules.prizeFoolTrick === 'nobody') drawer = -1;
			if (drawer >= 0) addWon(drawer, INDEX[t.prize]);
		}
	}
	if (view.open_piles && view.open_piles.shown) {
		for (let q = 0; q < 2; q++) {
			for (const c of view.open_piles.shown[q] || []) {
				const ci = INDEX[c];
				if (!rules.foolTrump && ci === FOOL_IDX) foolOwner = q;
				pts[q] += rules.tw[ci];
			}
		}
	}
	// Own discard (if it counts for discarder)
	if (rules.keepsDiscard && view.discard && view.discard.mine) {
		for (const c of view.discard.mine) pts[view.seat] += rules.tw[INDEX[c]];
	}
	return { pts, nonFoolCount, minWon, foolOwner };
}

// Compute final score margin (twelfths, positive = good for `me`) after all tricks are over,
// accounting for Excuse Fool exchange!
export function applyFoolExchange(rules, pts0, pts1, nonFool0, nonFool1, minWon0, minWon1, foolOwner) {
	if (!rules.foolExchange || foolOwner < 0) return [pts0, pts1];
	if (foolOwner === 0) {
		if (nonFool0 > 0) {
			const g = minWon0 < 1000 ? minWon0 : rules.minPlainTw;
			return [pts0 - g, pts1 + g];
		} else if (rules.foolNoTricksGiveFool) {
			const fv = rules.tw[FOOL_IDX];
			return [pts0 - fv, pts1 + fv];
		}
	} else {
		if (nonFool1 > 0) {
			const g = minWon1 < 1000 ? minWon1 : rules.minPlainTw;
			return [pts0 + g, pts1 - g];
		} else if (rules.foolNoTricksGiveFool) {
			const fv = rules.tw[FOOL_IDX];
			return [pts0 + fv, pts1 - fv];
		}
	}
	return [pts0, pts1];
}

// Standard normal CDF by the rational approximation of erf (Abramowitz and Stegun, section 7.1, formula 26; error below 1.5e-7)
export function normCdf(x) {
	if (x <= -8) return 0;
	if (x >= 8) return 1;
	const sign = x < 0 ? -1 : 1;
	const z = Math.abs(x) / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * z);
	const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
	return 0.5 * (1 + sign * y);
}

// Closed-form win probability for prize_stock (Morto) given:
// - baseDiff: (pts_me - pts_opp) in twelfths BEFORE drawing remaining R stock cards
// - W: number of remaining stock cards won by `me` (opponent gets R - W)
// - stockSum: sum of twelfths of remaining R stock cards
// - stockVarPop: population variance of remaining R stock cards (sum (v_i - mean)^2 / R)
// - R: number of remaining stock cards
// Returns win probability in [0, 1] (0.5 on exact tie).
export function mortoRaoBlackwellWinProb(baseDiff, W, R, stockSum, stockVarPop) {
	if (R <= 0) return baseDiff > 0 ? 1 : baseDiff < 0 ? 0 : 0.5;
	if (W === 0) {
		const d = baseDiff - stockSum;
		return d > 0 ? 1 : d < 0 ? 0 : 0.5;
	}
	if (W === R) {
		const d = baseDiff + stockSum;
		return d > 0 ? 1 : d < 0 ? 0 : 0.5;
	}
	const mean = baseDiff + (2 * W - R) * (stockSum / R);
	// Hypergeometric variance of 2*sum(W draws) - stockSum = 4 * Var(sum of W without replacement)
	// Var(sum of W) = W * (R - W) / (R - 1) * stockVarPop
	const variance = R > 1 ? 4 * W * (R - W) * stockVarPop / (R - 1) : 0;
	if (variance <= 1e-9) return mean > 0 ? 1 : mean < 0 ? 0 : 0.5;
	return normCdf(mean / Math.sqrt(variance));
}
