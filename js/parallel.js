class Cancelled extends Error {
	constructor() {
		super('已取消');
	}
}

/**
 * Runs { name, run } jobs, a few at a time. One failing does not stop the others.
 * @returns {Promise<string[]>} "name：error" for each failed job
 */
async function runParallel(jobs, workers, { signal, onDone = () => {} } = {}) {
	const failures = [];
	let next = 0;
	let done = 0;
	const work = async () => {
		while (next < jobs.length) {
			if (signal?.aborted) throw new Cancelled();
			const job = jobs[next++];
			try {
				await job.run();
			} catch (error) {
				if (error instanceof Cancelled) throw error;
				failures.push(`${job.name}：${error.message}`);
			}
			onDone(++done, jobs.length);
		}
	};
	await Promise.all(Array.from({ length: workers }, work));
	return failures;
}

module.exports = { Cancelled, runParallel };
