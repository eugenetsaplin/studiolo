// Is E[B] = 0.5 and E[margin_B] = 0 in the data? Main control games and the 2000 training control games.
import fs from 'node:fs'; import { mean, sd } from './cv.mjs';
const out = {};
for (const g of ['sedici_2','trentuno','venticinque','morto','baronetti']) {
	const D = JSON.parse(fs.readFileSync(`rows_${g}.json`, 'utf8'));
	const z = (xs, m0) => (mean(xs) - m0) / (sd(xs) / Math.sqrt(xs.length));
	const row = (rs) => ({ n: rs.length, meanB: +mean(rs.map(r => r.credit)).toFixed(4), zB: +z(rs.map(r => r.credit), 0.5).toFixed(2), meanMargin: +mean(rs.map(r => r.margin)).toFixed(3), zMargin: +z(rs.map(r => r.margin), 0).toFixed(2), ties: rs.filter(r => r.tie).length });
	const cells = {}; for (const r of D.ctrl) { const k = `dealer${r.dealer}_A${r.aSeat}`; (cells[k] ??= []).push(r.credit); }
	const train = D.train.filter(r=>!r.error); const tc = {}; for (const r of train) { const k = `dealer${r.dealer}_A${r.aSeat}`; (tc[k] ??= []).push(r.credit); }
	const dealerA = D.ctrl.filter(r => r.dealer === r.aSeat).map(r => r.credit), notA = D.ctrl.filter(r => r.dealer !== r.aSeat).map(r => r.credit);
	out[g] = { main: row(D.ctrl), train: row(train), cellMeansMain: Object.fromEntries(Object.entries(cells).map(([k, v]) => [k, +mean(v).toFixed(3)])), cellMeansTrain: Object.fromEntries(Object.entries(tc).map(([k, v]) => [k, +mean(v).toFixed(3)])), shareWhenAdeals: +mean(dealerA).toFixed(3), shareWhenOtherDeals: +mean(notA).toFixed(3) };
}
fs.writeFileSync('bcheck.json', JSON.stringify(out, null, 1)); console.log(JSON.stringify(out));
