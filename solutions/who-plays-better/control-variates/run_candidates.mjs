#!/usr/bin/env node
// Extension: library levels as candidates on the same deals. Reuses the control games and the model of the first run.
//   node run_candidates.mjs [--games ...] [--levels easy,random] [--threads 12]
// Level candidates go through the lab's playHand with a: <level name>: the level is called by bots/index.js chooseAction with the
// UNHASHED decision seed (no solver path). 'random' is the lab's random robot: levelOf('random') = parseLevel({id:'random'}), which picks a
// random legal action (tools/botlab/play.mjs viewForLevel only hides a premature claim_fuora from it).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from './pool.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const games = arg('--games', 'sedici_2,trentuno,venticinque,morto,baronetti').split(',');
const levels = arg('--levels', 'easy,random').split(',');
const threads = Math.min(12, Number(arg('--threads', 12)));
const lab = path.resolve(arg('--lab', path.join(HERE, '../../..')));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const pool = new Pool(threads, lab);
try {
	for (const g of games) for (const lv of levels) {
		const file = path.join(HERE, `rows_${g}__${lv}.json`);
		if (fs.existsSync(file) && !argv.includes('--force')) { log(g, lv, 'exists, skipped'); continue; }
		const t0 = Date.now();
		const r = await pool.run({ game: g, kind: 'lvl', level: lv, seed: 'cv-2026-12', from: 0, to: 1000 }, 10);
		fs.writeFileSync(file, JSON.stringify({ meta: { game: g, candidate: lv, how: 'playHand a=' + lv + ' b=normal, unhashed seed, library chooseAction', seed: 'cv-2026-12', deals: 1000, wallSec: (Date.now() - t0) / 1000, cpuSec: r.cpuMs / 1000, threads }, cand: r.recs }));
		log(g, lv, 'written wall', ((Date.now() - t0) / 1000).toFixed(0), 's cpu', (r.cpuMs / 1000).toFixed(0), 's errors', r.recs.filter((x) => x.error).length);
	}
} finally { await pool.close(); }
