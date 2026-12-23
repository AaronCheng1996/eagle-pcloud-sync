/** Reads an Eagle library from disk. Never writes to it. */

const fs = require('fs/promises');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const { runParallel } = require('./parallel');

const READERS = 32;

/**
 * @param cleanName turns a file or folder name into one the cloud accepts
 *
 * @typedef {{ id: string, file: string, size: number, mtimeMs: number, modified: number }} Item
 *   mtimeMs is that of the file on disk and tells whether a remembered checksum still holds;
 *   modified (unix seconds) is the date the cloud copy gets.
 * @returns {Promise<{ files: Map<string, Item>, folders: Set<string>, unfiled: number,
 *   trashed: number, problems: string[] }>} files are keyed by "folder/sub/name.jpg"
 */
async function scan(libraryPath, { cleanName = (name) => name } = {}) {
	const folderPaths = new Map();
	collectFolders((await readJson(path.join(libraryPath, 'metadata.json'))).folders, '', folderPaths, cleanName);
	const library = {
		files: new Map(),
		folders: new Set(folderPaths.values()),
		unfiled: 0,
		trashed: 0,
		problems: [],
	};

	const images = path.join(libraryPath, 'images');
	const directories = (await fs.readdir(images)).filter((name) => name.endsWith('.info')).sort();
	const entries = new Array(directories.length);
	const failures = await runParallel(
		directories.map((name, i) => ({
			name,
			run: async () => {
				entries[i] = await readItem(path.join(images, name));
			},
		})),
		READERS,
	);
	library.problems.push(...failures);

	const sameName = new Map(); // folder and name, ignoring case -> { folder, items }
	for (const entry of entries) {
		if (!entry) continue;
		if (entry.meta.isDeleted) {
			library.trashed++;
			continue;
		}
		// A folder deleted in Eagle can linger on an item; it files the item nowhere.
		const folders = new Set((entry.meta.folders || []).map((id) => folderPaths.get(id)).filter(Boolean));
		if (!folders.size) {
			library.unfiled++;
			continue;
		}
		if (!entry.item) {
			library.problems.push(`${entry.meta.name}.${entry.meta.ext}：找不到檔案`);
			continue;
		}
		for (const folder of folders) {
			const key = `${folder}/${cleanName(fileName(entry.meta)).toLowerCase()}`;
			if (!sameName.has(key)) sameName.set(key, { folder, entries: [] });
			sameName.get(key).entries.push(entry);
		}
	}

	for (const { folder, entries: group } of sameName.values()) {
		// Eagle allows equal names in a folder, a cloud may overwrite one with the other.
		// Ids start with a timestamp, so the oldest item keeps the plain name and the
		// outcome is the same on every run. The directories were read in order of id.
		group.forEach(({ meta, item }, i) => {
			const name = i === 0 ? fileName(meta) : `${meta.name} (${item.id}).${meta.ext}`;
			library.files.set(`${folder}/${cleanName(name)}`, item);
		});
	}
	return library;
}

const fileName = (meta) => `${meta.name}.${meta.ext}`;

function collectFolders(folders, parent, result, cleanName) {
	const siblings = new Map(); // ignoring case, as clouds may do
	for (const folder of folders) {
		// Eagle takes any text as a folder name; a slash would nest it in the cloud.
		const name = cleanName(folder.name.replace(/[/\\\0]/g, '_').trim() || '_');
		if (!siblings.has(name.toLowerCase())) siblings.set(name.toLowerCase(), name);
		const folderPath = parent + siblings.get(name.toLowerCase());
		result.set(folder.id, folderPath);
		collectFolders(folder.children || [], `${folderPath}/`, result, cleanName);
	}
}

/** Returns { meta, item }, or null for the empty directories Eagle leaves behind. */
async function readItem(directory) {
	let meta;
	try {
		meta = await readJson(path.join(directory, 'metadata.json'));
	} catch (error) {
		if (error.code === 'ENOENT' && !(await fs.readdir(directory)).length) return null;
		throw error;
	}
	const file = path.join(directory, fileName(meta));
	const stat = await fs.stat(file).catch(() => null);
	const item = stat && {
		id: path.basename(directory, '.info'),
		file,
		size: stat.size,
		mtimeMs: stat.mtimeMs,
		modified: Math.floor((meta.mtime || stat.mtimeMs) / 1000),
	};
	return { meta, item };
}

/** Reads JSON that Eagle may be rewriting at this very moment. */
async function readJson(file) {
	for (let attempt = 1; ; attempt++) {
		const text = await fs.readFile(file, 'utf8');
		try {
			return JSON.parse(text);
		} catch (error) {
			if (attempt === 3) throw error;
			await sleep(300);
		}
	}
}

module.exports = { scan };
