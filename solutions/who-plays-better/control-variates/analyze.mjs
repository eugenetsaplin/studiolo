// Reads rows_<game>.json and writes RESULT.json (numbers of the table). Run by run.mjs, or alone: node analyze.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mean, variance, sd, corr, ols, r2, mulberry32, crossFit, coefOne } from './cv.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const GAMES = arg('--games', 'sedici_2,trentuno,venticinque,morto,baronetti').split(',');
const NBOOT = Number(arg('--boot', 2000));
const REF = { sedici_2: 0.521, trentuno: 0.572, morto: 0.584, venticinque: 0.549, baronetti: 0.693 };
const r4 = (x) => (x === null || x === undefined || Number.isNaN(x) ? null : Math.round(x * 10000) / 10000);
const pct = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))]; };
const wilson = (p, n, z = 1.96) => { const d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [(c - m) / d, (c + m) / d]; };

// One "outcome" (the share Y, or the margin) for one game. data: {Y, B, Fm, Ff...}
// estimators: each takes (Y, B, F) in row order and returns {theta, se}.
function estimators(mB, muF, varF, N) {
	return {
		coef1: (Y, B) => coefOne(Y, B, mB),
		crossB: (Y, B) => crossFit(Y, B.map((b) => [b]), [mB]),
		model: (Y, B, F) => crossFit(Y, F.map((f) => [f]), [muF], (c) => c[0] * c[0] * varF / N),
		both: (Y, B, F) => crossFit(Y, B.map((b, i) => [b, F[i]]), [mB, muF], (c) => c[1] * c[1] * varF / N),
	};
}
function analyseOutcome(Y, B, F, mB, muF, varF, N, rng) {
	const n = Y.length; const est = estimators(mB, muF, varF, N);
	const out = { plain: { mean: mean(Y), sd: sd(Y), se: sd(Y) / Math.sqrt(n) }, corrYB: corr(Y, B), corrYF: corr(Y, F), meanB: mean(B), seMeanB: sd(B) / Math.sqrt(n) };
	out.plain.lo = out.plain.mean - 1.96 * out.plain.se; out.plain.hi = out.plain.mean + 1.96 * out.plain.se;
	for (const [k, f] of Object.entries(est)) {
		const e = f(Y, B, F);
		out[k] = { theta: e.theta, se: e.se, lo: e.theta - 1.96 * e.se, hi: e.theta + 1.96 * e.se, k: out.plain.se / e.se, ...(e.c ? { c: e.c } : {}) };
	}
	// bootstrap over deals (rows resampled together; folds re-assigned in resample order; mu_F, Var(F), N and the model are held fixed)
	const ks = Object.fromEntries(Object.keys(est).map((k) => [k, []]));
	for (let b = 0; b < NBOOT; b++) {
		const idx = Array.from({ length: n }, () => Math.floor(rng() * n));
		const y = idx.map((i) => Y[i]), bb = idx.map((i) => B[i]), ff = idx.map((i) => F[i]);
		const pse = sd(y) / Math.sqrt(n);
		for (const [k, f] of Object.entries(est)) ks[k].push(pse / f(y, bb, ff).se);
	}
	for (const k of Object.keys(est)) out[k].kLo = pct(ks[k], 0.025), out[k].kHi = pct(ks[k], 0.975);
	return out;
}

const result = { made: new Date().toISOString(), bootstrap: NBOOT, games: {} };
for (const g of GAMES) {
	const file = path.join(HERE, `rows_${g}.json`);
	if (!fs.existsSync(file)) { result.games[g] = { missing: true }; continue; }
	const D = JSON.parse(fs.readFileSync(file, 'utf8'));
	const rng = mulberry32(20261213);
	const errs = { cand: D.cand.filter((r) => r.error), ctrl: D.ctrl.filter((r) => r.error), train: D.train.filter((r) => r.error) };
	// keep deals where both games finished
	const okH = new Set(D.cand.filter((r) => !r.error).map((r) => r.h));
	const ctrlBy = new Map(D.ctrl.filter((r) => !r.error).map((r) => [r.h, r]));
	const rows = D.cand.filter((r) => !r.error && ctrlBy.has(r.h)).map((r) => ({ h: r.h, aSeat: r.aSeat, dealer: r.dealer, Y: r.credit, mY: r.margin, tieY: r.tie, B: ctrlBy.get(r.h).credit, mB: ctrlBy.get(r.h).margin, tieB: ctrlBy.get(r.h).tie, aSeatCtrl: ctrlBy.get(r.h).aSeat, f: r.f }));
	const n = rows.length;
	const train = D.train.filter((r) => !r.error);
	// models: B on features, margin_B on features (training controls only)
	const mdlY = ols(train.map((r) => r.f), train.map((r) => r.credit));
	const mdlM = ols(train.map((r) => r.f), train.map((r) => r.margin));
	const Ff = rows.map((r) => mdlY.predict(r.f)), Fm = rows.map((r) => mdlM.predict(r.f));
	const unlF = D.unlabeled.map((x) => mdlY.predict(x)), unlM = D.unlabeled.map((x) => mdlM.predict(x));
	const N = unlF.length;
	const trainR2 = { share: r2(train.map((r) => mdlY.predict(r.f)), train.map((r) => r.credit)), margin: r2(train.map((r) => mdlM.predict(r.f)), train.map((r) => r.margin)) };
	const heldB = rows.map((r) => r.B), heldM = rows.map((r) => r.mB);
	const heldR2 = { share: r2(Ff, heldB), margin: r2(Fm, heldM) };
	// seats
	const seatCount = [0, 0]; rows.forEach((r) => seatCount[r.aSeat]++);
	const dealerSeat = [[0, 0], [0, 0]]; rows.forEach((r) => dealerSeat[r.dealer][r.aSeat]++);
	const Y = rows.map((r) => r.Y), B = rows.map((r) => r.B), mY = rows.map((r) => r.mY), mB = rows.map((r) => r.mB);
	const share = analyseOutcome(Y, B, Ff, 0.5, mean(unlF), variance(unlF), N, rng);
	const margin = analyseOutcome(mY, mB, Fm, 0, mean(unlM), variance(unlM), N, rng);
	const p = mean(Y), w = wilson(p, n);
	result.games[g] = {
		deals: n, errors: { cand: errs.cand.length, ctrl: errs.ctrl.length, train: errs.train.length, firstError: errs.cand[0] ?? errs.ctrl[0] ?? errs.train[0] ?? null },
		seats: { aSeatCounts: seatCount, dealerByASeat: dealerSeat, aSeatSameInBothGames: rows.every((r) => r.aSeat === r.aSeatCtrl) },
		scoring: { winTieNone: 'credit 1 for a win, 0.5 for a tie or a hand with no winner, 0 for a loss (lab creditOf)', ties: { cand: mean(rows.map((r) => r.tieY)) * n, ctrl: mean(rows.map((r) => r.tieB)) * n } },
		sharePlain: { share: r4(p), wilson: [r4(w[0]), r4(w[1])], normal: [r4(share.plain.lo), r4(share.plain.hi)], ref001: REF[g] },
		model: { trainDeals: train.length, R2train: trainR2, R2heldOutControl: heldR2, mu_f: r4(mean(unlF)), sd_f_unlabeled: r4(Math.sqrt(variance(unlF))), N },
		share, margin,
		cost: { candidateCpuSec: D.meta.cpuSec.cand, controlMainCpuSec: D.meta.cpuSec.ctrl, controlTrainCpuSec: D.meta.cpuSec.train, dealOnlyCpuSec: D.meta.cpuSec.unlabeled, controlGamesBaseline: n, controlGamesTraining: train.length, wallSecAllJobs: D.meta.wallSec, threads: D.meta.threads },
	};
	// per-deal rows for the mathematician, one file per game
	fs.writeFileSync(path.join(HERE, `perdeal_${g}.json`), JSON.stringify({ meta: { game: g, columns: 'h=deal, aSeat=seat of A, dealer, Y=A share credit vs normal, marginY=A minus opponent in book points (twelfths/12), B/marginB = same for control game normal vs normal at the same deal and seat, tieY/tieB=no winner, f=12 features + AisDealer, fShare/fMargin=model predictions', seed: D.meta.seed }, rows: rows.map((r, i) => ({ h: r.h, aSeat: r.aSeat, dealer: r.dealer, Y: r.Y, marginY: r.mY, B: r.B, marginB: r.mB, tieY: r.tieY, tieB: r.tieB, features: r.f, fShare: Ff[i], fMargin: Fm[i] })) }));
}
fs.writeFileSync(path.join(HERE, 'RESULT.json'), JSON.stringify(result, null, 1));
const f = (x) => (x === null || x === undefined ? '-' : x.toFixed(3));
for (const [g, r] of Object.entries(result.games)) {
	if (r.missing) { console.log(g, 'MISSING'); continue; }
	const line = (name, o) => `   ${name.padEnd(8)} k ${o.k.toFixed(2)} [${o.kLo.toFixed(2)}..${o.kHi.toFixed(2)}]`;
	console.log(`${g}: n ${r.deals} share ${f(r.sharePlain.share)} wilson [${f(r.sharePlain.wilson[0])}..${f(r.sharePlain.wilson[1])}] (card 001: ${r.sharePlain.ref001}) seats ${r.seats.aSeatCounts} errors ${JSON.stringify(r.errors.cand + r.errors.ctrl + r.errors.train)}`);
	console.log(`  share: corr(Y,B) ${f(r.share.corrYB)} corr(Y,f) ${f(r.share.corrYF)} meanB ${f(r.share.meanB)}  R2 held-out ${f(r.model.R2heldOutControl.share)}`);
	for (const k of ['coef1', 'crossB', 'model', 'both']) console.log(line(k, r.share[k]));
	console.log(`  margin: corr ${f(r.margin.corrYB)} corr(Y,f) ${f(r.margin.corrYF)} meanB ${f(r.margin.meanB)} R2 ${f(r.model.R2heldOutControl.margin)}`);
	for (const k of ['coef1', 'crossB', 'model', 'both']) console.log(line(k, r.margin[k]));
}
