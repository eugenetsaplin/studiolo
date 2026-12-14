// Check (a): `normal` as the candidate, 200 deals of sedici_2, seed cv-2026-12.
//  (1) through the lab's solver path (--a-bot style: the module gets a clone of the view and the sha256 print of the seed);
//  (2) by a plain copy of the lab's loop that calls normal directly with the unhashed seed of the decision.
// Both are compared with the control game (normal vs normal, playHand).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const LAB = path.resolve(arg('--lab', path.join(HERE, '../../..')));
const DEALS = Number(arg('--deals', 200)); const SEED = 'cv-2026-12'; const ID = 'sedici_2';
const U = (p) => pathToFileURL(path.join(LAB, p)).href;
const { playHand, gameOf, levelOf, viewForLevel } = await import(U('tools/botlab/play.mjs'));
const { loadBot } = await import(U('tools/botlab/solver.mjs'));
const { newHand } = await import(U('core/index.js'));
const { chooseAction } = await import(U('bots/index.js'));
const wrapper = await loadBot(pathToFileURL(path.join(HERE, 'normal_bot.mjs')).href);
const game = gameOf(ID, 2, []); const level = levelOf('normal');

function playRaw(h) {
	const aSeat = (h + Math.floor(h / 2)) % 2; const dealer = h % 2; const gk = `${ID}:2`;
	const hand = newHand(game, { seed: `${SEED}:${gk}:${h}`, dealer }); const count = [0, 0]; let decisions = 0;
	for (let step = 0; step < 6000 && !hand.isOver(); step++) {
		const seat = hand.toAct()[0];
		const view = viewForLevel(level, hand.view(seat), hand, seat);
		const dseed = `${SEED}|${gk}|${h}|${seat}|${count[seat]++}`;
		const ans = seat === aSeat ? chooseAction({ game, view: structuredClone(view), level, seed: dseed }) : chooseAction({ game, view, level, seed: dseed });
		decisions++;
		if (!hand.apply(seat, ans.action).ok) throw new Error('refused');
	}
	const res = hand.result(); const sp = res.sidePoints;
	return { decisions, credit: res.winners.length === 0 ? 0.5 : res.winners.includes(aSeat) ? 1 : 0, margin: (sp[aSeat] - sp[1 - aSeat]) / 12 };
}
let eqWrap = 0, eqRaw = 0, eqCreditWrap = 0, eqCreditRaw = 0; const diffs = []; const sY = [], sB = [];
for (let h = 0; h < DEALS; h++) {
	const ctrl = playHand({ id: ID, seats: 2, alts: [], seed: SEED, h, a: 'normal', b: 'normal' });
	const wrap = playHand({ id: ID, seats: 2, alts: [], seed: SEED, h, a: 'normal', b: 'normal', botFn: wrapper });
	const raw = playRaw(h);
	if (wrap.credit === ctrl.credit && wrap.margin === ctrl.margin && wrap.decisions === ctrl.decisions) eqWrap++;
	if (wrap.credit === ctrl.credit) eqCreditWrap++;
	if (raw.credit === ctrl.credit && raw.margin === ctrl.margin && raw.decisions === ctrl.decisions) eqRaw++; else diffs.push({ h, ctrl: [ctrl.credit, ctrl.margin, ctrl.decisions], raw: [raw.credit, raw.margin, raw.decisions] });
	if (raw.credit === ctrl.credit) eqCreditRaw++;
	sY.push(wrap.credit); sB.push(ctrl.credit);
}
const out = { game: ID, deals: DEALS, seed: SEED,
	viaSolverPath: { identicalCreditMarginDecisions: eqWrap, identicalCredit: eqCreditWrap, of: DEALS },
	directUnhashedSeed: { identicalCreditMarginDecisions: eqRaw, identicalCredit: eqCreditRaw, of: DEALS, firstDifferences: diffs.slice(0, 5) },
	explanation: 'The lab hands a module bot the sha256 print of the decision seed (tools/botlab/solver.mjs solverSeed) and a cloned view. normal reads the seed for its sampling, so with the print it draws other random numbers than the control game. With the unhashed seed the two games are the same.' };
fs.writeFileSync(path.join(HERE, 'check_a.json'), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
