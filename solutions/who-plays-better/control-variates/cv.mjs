// Statistics for the control variates. Pure functions.
export const mean = (x) => x.reduce((a, b) => a + b, 0) / x.length;
export const variance = (x) => { const m = mean(x); return x.reduce((a, b) => a + (b - m) ** 2, 0) / (x.length - 1); };
export const sd = (x) => Math.sqrt(variance(x));
export const corr = (x, y) => { const mx = mean(x), my = mean(y); let sxy = 0, sxx = 0, syy = 0; for (let i = 0; i < x.length; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; syy += (y[i] - my) ** 2; } return sxy / Math.sqrt(sxx * syy); };
export function mulberry32(a) { return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// Solve A x = b by Gauss elimination with partial pivoting (A is p x p).
export function solve(A, b) {
	const p = b.length; const M = A.map((r, i) => [...r, b[i]]);
	for (let c = 0; c < p; c++) {
		let piv = c; for (let r = c + 1; r < p; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
		[M[c], M[piv]] = [M[piv], M[c]];
		for (let r = c + 1; r < p; r++) { const f = M[r][c] / M[c][c]; for (let k = c; k <= p; k++) M[r][k] -= f * M[c][k]; }
	}
	const x = new Array(p).fill(0);
	for (let r = p - 1; r >= 0; r--) { let s = M[r][p]; for (let k = r + 1; k < p; k++) s -= M[r][k] * x[k]; x[r] = s / M[r][r]; }
	return x;
}
// Ordinary least squares with intercept. X: rows of features. Returns {beta (intercept first), predict(row)}. Tiny ridge for stability.
export function ols(X, y) {
	const p = X[0].length + 1, n = y.length;
	const A = Array.from({ length: p }, () => new Array(p).fill(0)); const b = new Array(p).fill(0);
	for (let i = 0; i < n; i++) { const r = [1, ...X[i]]; for (let a = 0; a < p; a++) { b[a] += r[a] * y[i]; for (let c = 0; c < p; c++) A[a][c] += r[a] * r[c]; } }
	for (let a = 1; a < p; a++) A[a][a] += 1e-8 * (A[a][a] + 1);
	const beta = solve(A, b);
	return { beta, predict: (row) => beta[0] + row.reduce((s, v, j) => s + v * beta[j + 1], 0) };
}
export function r2(pred, y) { const m = mean(y); let sse = 0, sst = 0; for (let i = 0; i < y.length; i++) { sse += (y[i] - pred[i]) ** 2; sst += (y[i] - m) ** 2; } return 1 - sse / sst; }

// Least-squares coefficients c (no intercept) of the centred y on the centred columns Z (rows i, columns j), from the rows in `idx`.
function coefs(Y, Z, idx) {
	const p = Z[0].length; const my = mean(idx.map((i) => Y[i])); const mz = Array.from({ length: p }, (_, j) => mean(idx.map((i) => Z[i][j])));
	const A = Array.from({ length: p }, () => new Array(p).fill(0)); const b = new Array(p).fill(0);
	for (const i of idx) for (let a = 0; a < p; a++) { const za = Z[i][a] - mz[a]; b[a] += za * (Y[i] - my); for (let c = 0; c < p; c++) A[a][c] += za * (Z[i][c] - mz[c]); }
	return solve(A, b);
}
// Control-variate estimate with 5-fold cross-fitting. Y: outcomes; Z[i]: control values; mu: known means of the controls;
// extra(c): extra variance of the estimate from the uncertainty of mu (given the mean coefficients c), or 0.
// Returns {theta, se, seExtra, c (mean of fold coefficients), adj}. Fold of row i is i % 5 (in the order given).
export function crossFit(Y, Z, mu, extra = null, K = 5) {
	const n = Y.length; const adj = new Array(n); const cs = [];
	for (let k = 0; k < K; k++) {
		const train = [], test = [];
		for (let i = 0; i < n; i++) (i % K === k ? test : train).push(i);
		const c = coefs(Y, Z, train); cs.push(c);
		for (const i of test) adj[i] = Y[i] - c.reduce((s, cj, j) => s + cj * (Z[i][j] - mu[j]), 0);
	}
	const cm = cs[0].map((_, j) => mean(cs.map((c) => c[j])));
	const seExtra = extra ? extra(cm) : 0;
	return { theta: mean(adj), se: Math.sqrt(variance(adj) / n + seExtra), c: cm, adj };
}
// Coefficient 1 estimate: Y - (B - mu)
export function coefOne(Y, B, mu) { const adj = Y.map((y, i) => y - (B[i] - mu)); return { theta: mean(adj), se: Math.sqrt(variance(adj) / Y.length), adj }; }
