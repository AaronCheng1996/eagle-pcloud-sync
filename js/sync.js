/** Carries out a plan. */

const { runParallel } = require('./parallel');
const { folderOf, nameOf, depthOf } = require('./plan');

const WORKERS = 4;

/**
 * Creates, moves and uploads; deletes nothing.
 * @param onProgress called with { step, done, total, bytes, totalBytes }
 * @returns {Promise<string[]>} what failed
 */
async function applyPlan(plan, library, rootId, cloud, checksums, { signal, onProgress = () => {} } = {}) {
	const folderIds = new Map([['', rootId], ...plan.folders]);
	// Parents first: a moved folder can go into a new one and the other way around.
	const targets = [...plan.newFolders, ...plan.folderMoves.values()].sort((a, b) => depthOf(a) - depthOf(b));
	const folderStep = targets.map((path) => ({
		name: path,
		run: async () => {
			const parent = folderIds.get(folderOf(path));
			if (plan.folders.has(path)) await cloud.moveFolder(plan.folders.get(path), parent, nameOf(path));
			else folderIds.set(path, await cloud.makeFolder(parent, nameOf(path)));
		},
	}));
	const report = (step) => (done, total) => onProgress({ step, done, total });
	const folderFailures = await runParallel(folderStep, 1, { signal, onDone: report('整理資料夾') });
	// The files below need these folders in place.
	if (folderFailures.length) return folderFailures;

	const moves = [...plan.moves].map(([from, to]) => ({
		name: from,
		run: () => cloud.move(plan.files.get(from).id, folderIds.get(folderOf(to)), nameOf(to)),
	}));
	const failures = await runParallel(moves, WORKERS, { signal, onDone: report('搬移檔案') });

	const paths = [...plan.uploads, ...plan.replacements];
	const progress = {
		step: '上傳', done: 0, total: paths.length, bytes: 0,
		totalBytes: paths.reduce((sum, path) => sum + library.files.get(path).size, 0),
	};
	const uploads = paths.map((path) => ({
		name: path,
		run: async () => {
			const item = library.files.get(path);
			const uploaded = await cloud.upload(folderIds.get(folderOf(path)), nameOf(path), item, {
				replaces: plan.files.get(path)?.id,
				onBytes: (bytes) => {
					progress.bytes += bytes;
					onProgress({ ...progress });
				},
			});
			if ((await checksums.ofCloud(uploaded)) !== (await checksums.ofItem(item))) {
				throw new Error('上傳後的內容與本機不同，請再同步一次');
			}
		},
	}));
	failures.push(...await runParallel(uploads, WORKERS, {
		signal,
		onDone: (done) => {
			progress.done = done;
			onProgress({ ...progress });
		},
	}));
	return failures;
}

/** Deletes what the plan found in the cloud but not in Eagle. */
async function cleanUp(plan, cloud, { signal, onProgress = () => {} } = {}) {
	const files = plan.extraFiles.map((path) => ({ name: path, run: () => cloud.deleteFile(plan.files.get(path).id) }));
	const folders = plan.extraFolders.map((path) => ({ name: path, run: () => cloud.deleteFolder(plan.folders.get(path)) }));
	const report = (done, total) => onProgress({ step: '刪除', done, total });
	const failures = await runParallel(files, WORKERS, { signal, onDone: report });
	return failures.concat(await runParallel(folders, 1, { signal })); // deepest first
}

module.exports = { applyPlan, cleanUp };
