// Worker thread: plays chunks of deals through the lab's own playHand (read-only import), or only deals and computes features.
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const LAB = workerData.lab;
const U = (p) => pathToFileURL(path.join(LAB, p)).href;
const { playHand, gameOf } = await import(U('tools/botlab/play.mjs'));
const { loadBot } = await import(U('tools/botlab/solver.mjs'));
const { newHand } = await import(U('core/index.js'));
const { valueTable } = await import(U('core/points.js'));
const { INFO } = await import(U('core/cards.js'));
const { chooseAction } = await import(U('bots/index.js'));

const bots = new Map();
const tables = new Map();
const tableOf = (id, game) => {
	if (!tables.has(id)) tables.set(id, valueTable(game.rules.cards.card_points.value));
	return tables.get(id);
};

// Features of the initial deal, as the lab sees it (all cards of both hands, before any play).
// per seat: card points (book values), number of trumps (the Fool counts as a trump), highest trump number (0 if none),
// number of kings (the four suit kings), has the Fool, has trump 1.  Then: A is the dealer.
function seatFeatures(vt, cards) {
	let pts = 0, nt = 0, hi = 0, kings = 0, fool = 0, t1 = 0;
	for (const c of cards) {
		pts += vt.v[c];
		const i = INFO[c];
		if (i.trump) { nt++; if (i.num > hi) hi = i.num; if (i.fool) fool = 1; if (c === 'T1') t1 = 1; }
		else if (i.rank === 'K') kings++;
	}
	return [pts, nt, hi, kings, fool, t1];
}
function dealFeatures(id, seed, h) {
	const game = gameOf(id, 2, []);
	const vt = tableOf(id, game);
	const dealer = h % 2;
	const aSeat = (h + Math.floor(h / 2)) % 2;
	const hand = newHand(game, { seed: `${seed}:${id}:2:${h}`, dealer });
	const hs = hand.s.hands;
	return { aSeat, dealer, f: [...seatFeatures(vt, hs[aSeat]), ...seatFeatures(vt, hs[1 - aSeat]), aSeat === dealer ? 1 : 0] };
}

parentPort.on('message', async ({ id, job }) => {
	const t0 = performance.now();
	const recs = [];
	try {
		let botFn = null;
		if (job.aBot) { if (!bots.has(job.aBot)) bots.set(job.aBot, await loadBot(job.aBot)); botFn = bots.get(job.aBot); }
		for (let h = job.from; h < job.to; h++) {
			if (job.kind === 'deal') { recs.push({ h, ...dealFeatures(job.game, job.seed, h) }); continue; }
			const r = playHand({ id: job.game, seats: 2, alts: [], seed: job.seed, h, a: job.level ?? 'normal', b: 'normal', timing: false, botFn: job.kind === 'cand' ? botFn : null });
			if (r.error) { recs.push({ h, error: r.error }); continue; }
			recs.push({ h, aSeat: r.aSeat, dealer: r.dealer, credit: r.credit, margin: r.margin, tie: r.tie, decisions: r.decisions, ...(job.features ? { f: dealFeatures(job.game, job.seed, h).f } : {}) });
		}
	} catch (e) { recs.push({ h: job.from, error: 'worker_threw: ' + String(e.message).slice(0, 300) }); }
	parentPort.postMessage({ id, recs, ms: performance.now() - t0 });
});
