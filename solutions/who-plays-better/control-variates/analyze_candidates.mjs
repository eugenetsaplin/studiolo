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


const LEVELS = arg('--levels', 'easy,random').split(',');
const out = { made: new Date().toISOString(), bootstrap: NBOOT, note: 'same code as analyze.mjs; B from the control games of the first run; model f and mu_f refitted from the same training games (deterministic, identical)', games: {} };
for (const g of GAMES) {
	const D = JSON.parse(fs.readFileSync(path.join(HERE, 'rows_' + g + '.json'), 'utf8'));
	const ctrlBy = new Map(D.ctrl.filter((r) => !r.error).map((r) => [r.h, r]));
	const featBy = new Map(D.cand.filter((r) => !r.error).map((r) => [r.h, r.f]));
	const train = D.train.filter((r) => !r.error);
	const mdlY = ols(train.map((r) => r.f), train.map((r) => r.credit)), mdlM = ols(train.map((r) => r.f), train.map((r) => r.margin));
	const unlF = D.unlabeled.map((x) => mdlY.predict(x)), unlM = D.unlabeled.map((x) => mdlM.predict(x)); const N = unlF.length;
	out.games[g] = {};
	for (const lv of LEVELS) {
		const file = path.join(HERE, 'rows_' + g + '__' + lv + '.json');
		if (!fs.existsSync(file)) { out.games[g][lv] = { missing: true }; continue; }
		const C = JSON.parse(fs.readFileSync(file, 'utf8'));
		const rng = mulberry32(20261213);
		const errs = C.cand.filter((r) => r.error).length;
		const rows = C.cand.filter((r) => !r.error && ctrlBy.has(r.h) && featBy.has(r.h)).map((r) => ({ h: r.h, aSeat: r.aSeat, Y: r.credit, mY: r.margin, B: ctrlBy.get(r.h).credit, mB: ctrlBy.get(r.h).margin, f: featBy.get(r.h) }));
		const n = rows.length; const Ff = rows.map((r) => mdlY.predict(r.f)), Fm = rows.map((r) => mdlM.predict(r.f));
		const share = analyseOutcome(rows.map((r) => r.Y), rows.map((r) => r.B), Ff, 0.5, mean(unlF), variance(unlF), N, rng);
		const margin = analyseOutcome(rows.map((r) => r.mY), rows.map((r) => r.mB), Fm, 0, mean(unlM), variance(unlM), N, rng);
		const seat = [0, 0]; rows.forEach((r) => seat[r.aSeat]++);
		out.games[g][lv] = { deals: n, errors: errs, aSeatCounts: seat, ties: rows.filter((r) => r.Y === 0.5).length, share, margin, cpuSec: C.meta.cpuSec, wallSec: C.meta.wallSec };
	}
}
fs.writeFileSync(path.join(HERE, 'RESULT_candidates.json'), JSON.stringify(out, null, 1));
const f = (x) => (x === null || x === undefined ? '-' : x.toFixed(2));
for (const [g, lvs] of Object.entries(out.games)) for (const [lv, r] of Object.entries(lvs)) {
	if (r.missing) { console.log(g, lv, 'MISSING'); continue; }
	for (const o of ['share', 'margin']) { const s = r[o]; console.log(g, lv, o, 'plain', s.plain.mean.toFixed(3), '+-', (1.96 * s.plain.se).toFixed(3), 'corrB', f(s.corrYB), 'corrF', f(s.corrYF), 'k', ['coef1','crossB','model','both'].map((k) => k + ' ' + f(s[k].k) + ' [' + f(s[k].kLo) + '..' + f(s[k].kHi) + ']').join(' | ')); }
}
