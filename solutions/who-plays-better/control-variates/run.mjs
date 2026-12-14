#!/usr/bin/env node
// Plays everything and saves the per-deal rows, then calls the analysis.
//   node run.mjs [--games sedici_2,trentuno,venticinque,morto,baronetti] [--deals 1000] [--train 2000] [--unlabeled 20000]
//                [--threads 12] [--force] [--lab <path of the repository root>] [--skip-play] [--boot 2000]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Pool } from './pool.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
export const opts = {
	games: arg('--games', 'sedici_2,trentuno,venticinque,morto,baronetti').split(','),
	deals: Number(arg('--deals', 1000)), train: Number(arg('--train', 2000)), unlabeled: Number(arg('--unlabeled', 20000)),
	threads: Math.min(12, Number(arg('--threads', 12))), lab: path.resolve(arg('--lab', path.join(HERE, '../../..'))),
	seed: 'cv-2026-12', trainSeed: 'cv-train-2026-12', unlabSeed: 'cv-unlabeled-2026-12',
	boot: Number(arg('--boot', 2000)), force: argv.includes('--force'), skipPlay: argv.includes('--skip-play'),
};
const CAND = pathToFileURL(path.join(opts.lab, 'solutions/001-stronger-opponent/outside-check/bot.mjs')).href;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

if (!opts.skipPlay) {
	const pool = new Pool(opts.threads, opts.lab);
	const T0 = Date.now();
	try {
		for (const g of opts.games) {
			const file = path.join(HERE, `rows_${g}.json`);
			if (fs.existsSync(file) && !opts.force) { log(g, 'rows exist, skipped (use --force)'); continue; }
			const t0 = Date.now();
			const base = { game: g };
			// all four jobs go into the queue together; the pool keeps 12 threads busy
			const jobs = {
				cand: pool.run({ ...base, kind: 'cand', seed: opts.seed, from: 0, to: opts.deals, aBot: CAND, features: true }, 10),
				ctrl: pool.run({ ...base, kind: 'ctrl', seed: opts.seed, from: 0, to: opts.deals, features: true }, 10),
				train: pool.run({ ...base, kind: 'ctrl', seed: opts.trainSeed, from: 0, to: opts.train, features: true }, 10),
				unl: pool.run({ ...base, kind: 'deal', seed: opts.unlabSeed, from: 0, to: opts.unlabeled }, 500),
			};
			const r = {};
			for (const k of Object.keys(jobs)) jobs[k].then((x) => log(g, k, 'done, cpu', (x.cpuMs / 1000).toFixed(0), 's'));
			for (const k of Object.keys(jobs)) r[k] = await jobs[k];
			const wall = (Date.now() - t0) / 1000;
			fs.writeFileSync(file, JSON.stringify({
				meta: { game: g, seats: 2, lab: path.relative(HERE, opts.lab).split(path.sep).join('/'), candidate: 'solutions/001-stronger-opponent/outside-check/bot.mjs', level: 'normal', seed: opts.seed, trainSeed: opts.trainSeed, unlabSeed: opts.unlabSeed, deals: opts.deals, train: opts.train, unlabeled: opts.unlabeled, threads: opts.threads, wallSec: wall, cpuSec: { cand: r.cand.cpuMs / 1000, ctrl: r.ctrl.cpuMs / 1000, train: r.train.cpuMs / 1000, unlabeled: r.unl.cpuMs / 1000 }, at: new Date().toISOString(),
					featureNames: ['ptsA', 'trumpsA', 'highTrumpA', 'kingsA', 'foolA', 'T1A', 'ptsO', 'trumpsO', 'highTrumpO', 'kingsO', 'foolO', 'T1O', 'AisDealer'] },
				cand: r.cand.recs, ctrl: r.ctrl.recs, train: r.train.recs, unlabeled: r.unl.recs.map((x) => x.f),
			}));
			log(g, 'written', file, 'wall', wall.toFixed(0), 's');
		}
	} finally { await pool.close(); }
	log('play total wall', ((Date.now() - T0) / 1000).toFixed(0), 's');
}
await import('./analyze.mjs');
