import { Worker } from 'node:worker_threads';
export class Pool {
	constructor(size, lab) {
		this.idle = []; this.queue = []; this.pending = new Map(); this.nextId = 1; this.workers = [];
		for (let i = 0; i < size; i++) {
			const w = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { lab } });
			w.on('message', ({ id, recs, ms }) => { const p = this.pending.get(id); this.pending.delete(id); p.resolve({ recs, ms }); this.idle.push(w); this.pump(); });
			w.on('error', (e) => { for (const p of this.pending.values()) p.reject(e); });
			this.workers.push(w); this.idle.push(w);
		}
	}
	pump() {
		while (this.idle.length && this.queue.length) {
			const w = this.idle.pop(); const { job, resolve, reject } = this.queue.shift();
			const id = this.nextId++; this.pending.set(id, { resolve, reject }); w.postMessage({ id, job });
		}
	}
	chunk(job) { return new Promise((resolve, reject) => { this.queue.push({ job, resolve, reject }); this.pump(); }); }
	// plays deals from..to of one job spec in chunks; resolves with {recs sorted by h, cpuMs: summed busy time of the workers}
	async run(job, size) {
		const parts = [];
		for (let f = job.from; f < job.to; f += size) parts.push(this.chunk({ ...job, from: f, to: Math.min(job.to, f + size) }));
		const out = await Promise.all(parts);
		return { recs: out.flatMap((o) => o.recs).sort((a, b) => a.h - b.h), cpuMs: out.reduce((s, o) => s + o.ms, 0) };
	}
	async close() { await Promise.all(this.workers.map((w) => w.terminate())); }
}
