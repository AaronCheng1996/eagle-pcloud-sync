/** Works out what has to change in the cloud. Changes nothing itself. */

const { runParallel } = require('./parallel');

const CHECK_WORKERS = 12;
// GIFs get converted in the cloud to save space; these stand in for the original.
const CONVERTED_GIF = ['.webp', '.mp4'];

const folderOf = (path) => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const nameOf = (path) => path.slice(path.lastIndexOf('/') + 1);
const depthOf = (path) => path.split('/').length;

/**
 * @returns the plan:
 *   files, folders   the cloud as it is once folderMoves are done; every path below refers to it
 *   folderMoves      original path -> new path
 *   unchanged        number of files
 *   converted        GIF in Eagle -> its cloud version
 *   newFolders       paths
 *   moves            path -> new path
 *   uploads          paths
 *   replacements     paths of uploads over an outdated file
 *   extraFiles, extraFolders   in the cloud, not in Eagle; folders deepest first
 */
async function makePlan(library, cloud, checksums, { verify = false, signal, onProgress } = {}) {
	const originalPath = new Map([...cloud.folders].map(([path, id]) => [id, path]));
	const folderMoves = new Map();
	let { files, folders } = cloud;
	for (;;) {
		const plan = await planFiles(library, files, folders, checksums, { verify, signal, onProgress });
		plan.folderMoves = folderMoves;
		const move = findFolderMove(plan);
		if (!move) return plan;
		folderMoves.set(originalPath.get(folders.get(move.source)), move.target);
		const rebase = ([path, value]) => [
			path === move.source || path.startsWith(`${move.source}/`) ? move.target + path.slice(move.source.length) : path,
			value,
		];
		files = new Map([...files].map(rebase));
		folders = new Map([...folders].map(rebase));
	}
}

/**
 * Finds a folder that was renamed or moved in Eagle, going by where its files went.
 * Moving the folder itself keeps its id, which is how share links and other programs
 * recognise it.
 */
function findFolderMove(plan) {
	const sizes = countBy([...plan.files.keys()], folderOf);
	const gone = new Set(plan.extraFolders);
	const created = new Set(plan.newFolders);
	const pairs = countBy([...plan.moves], ([from, to]) => JSON.stringify([folderOf(from), folderOf(to)]));
	for (const [pair, count] of [...pairs].sort((a, b) => b[1] - a[1])) {
		const [source, target] = JSON.parse(pair);
		if (gone.has(source) && created.has(target) && count * 2 >= sizes.get(source)) return { source, target };
	}
	return null;
}

async function planFiles(library, files, folders, checksums, { verify, signal, onProgress }) {
	const wanted = library.files;
	const converted = new Map();
	for (const path of wanted.keys()) {
		if (!path.toLowerCase().endsWith('.gif') || files.has(path)) continue;
		const version = CONVERTED_GIF.map((extension) => path.slice(0, -4) + extension)
			.find((candidate) => files.has(candidate) && !wanted.has(candidate));
		if (version) converted.set(path, version);
	}

	const versions = new Set(converted.values());
	const paths = [...wanted.keys()];
	const missing = paths.filter((path) => !files.has(path) && !converted.has(path));
	const spare = [...files.keys()].filter((path) => !wanted.has(path) && !versions.has(path));
	const sameSize = paths.filter((path) => files.get(path)?.size === wanted.get(path).size);

	// A missing file may be a spare one that was renamed or refiled in Eagle. Only those
	// of equal size are worth a checksum.
	const spareSizes = new Set(spare.map((path) => files.get(path).size));
	const candidates = missing.filter((path) => spareSizes.has(wanted.get(path).size));
	const candidateSizes = new Set(candidates.map((path) => wanted.get(path).size));
	const spareCandidates = spare.filter((path) => candidateSizes.has(files.get(path).size));
	const both = verify ? sameSize : [];

	const items = new Map([...candidates, ...both].map((path) => [wanted.get(path).id, wanted.get(path)]));
	const jobs = [
		...[...items.values()].filter((item) => !checksums.knowsItem(item))
			.map((item) => ({ name: nameOf(item.file), run: () => checksums.ofItem(item) })),
		...[...spareCandidates, ...both].filter((path) => !checksums.knowsCloud(files.get(path)))
			.map((path) => ({ name: path, run: () => checksums.ofCloud(files.get(path)) })),
	];
	const failures = await runParallel(jobs, CHECK_WORKERS, { signal, onDone: onProgress });
	if (failures.length) throw new Error(`比對內容時有 ${failures.length} 個檔案失敗，例如 ${failures[0]}`);

	const unchanged = new Set(sameSize.filter((path) => !checksums.knownToDiffer(wanted.get(path), files.get(path))));

	const available = new Map(); // checksum -> spare paths
	for (const path of spareCandidates) {
		const checksum = await checksums.ofCloud(files.get(path));
		available.set(checksum, [...(available.get(checksum) || []), path]);
	}
	const moves = new Map();
	const uploads = [];
	for (const path of missing) {
		const matches = spareSizes.has(wanted.get(path).size) && available.get(await checksums.ofItem(wanted.get(path)));
		if (matches?.length) {
			const same = matches.findIndex((match) => nameOf(match) === nameOf(path));
			moves.set(matches.splice(Math.max(same, 0), 1)[0], path);
		} else {
			uploads.push(path);
		}
	}

	return {
		files,
		folders,
		unchanged: unchanged.size,
		converted,
		newFolders: [...library.folders].filter((path) => !folders.has(path)).sort(),
		moves,
		uploads,
		replacements: paths.filter((path) => files.has(path) && !unchanged.has(path)),
		extraFiles: spare.filter((path) => !moves.has(path)).sort(),
		extraFolders: [...folders.keys()].filter((path) => !library.folders.has(path))
			.sort((a, b) => depthOf(b) - depthOf(a)),
	};
}

/** Whether syncing would change anything, leaving aside what only a cleanup removes. */
function hasChanges(plan) {
	return plan.folderMoves.size + plan.newFolders.length + plan.moves.size
		+ plan.uploads.length + plan.replacements.length > 0;
}

function countBy(values, key) {
	const counts = new Map();
	for (const value of values) counts.set(key(value), (counts.get(key(value)) || 0) + 1);
	return counts;
}

module.exports = { makePlan, hasChanges, folderOf, nameOf, depthOf };
