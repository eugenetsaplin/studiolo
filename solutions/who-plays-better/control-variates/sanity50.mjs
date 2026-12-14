// Sanity: a library level as candidate gets the unhashed seed (lab playHand with a:'normal'). 50 deals of sedici_2, compared with the
// STORED control rows of the first run (rows_sedici_2.json), and with a fresh control run.
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)); const LAB = path.resolve(HERE, '../../..');
const { playHand } = await import(pathToFileURL(path.join(LAB, 'tools/botlab/play.mjs')).href);
const D = JSON.parse(fs.readFileSync(path.join(HERE, 'rows_sedici_2.json'), 'utf8')); const ctrl = new Map(D.ctrl.map((r) => [r.h, r]));
let eq = 0, eqCredit = 0, easyEq = 0, easyBothSame = 0;
for (let h = 0; h < 50; h++) {
	const r = playHand({ id: 'sedici_2', seats: 2, alts: [], seed: 'cv-2026-12', h, a: 'normal', b: 'normal' });
	const c = ctrl.get(h); if (r.credit === c.credit) eqCredit++;
	if (r.credit === c.credit && r.margin === c.margin && r.decisions === c.decisions && r.aSeat === c.aSeat) eq++;
	const e = playHand({ id: 'sedici_2', seats: 2, alts: [], seed: 'cv-2026-12', h, a: 'easy', b: 'normal' });
	if (e.credit === c.credit) easyEq++;
	if (e.credit === c.credit && e.margin === c.margin && e.decisions === c.decisions) easyBothSame++;
}
const out = { deals: 50, normalAsLevelCandidate: { creditEqualsStoredB: eqCredit, creditMarginDecisionsAeatEqual: eq }, easyForComparison: { creditEqualsB: easyEq, creditMarginDecisionsEqual: easyBothSame } };
fs.writeFileSync(path.join(HERE, 'sanity50.json'), JSON.stringify(out, null, 1)); console.log(out);
