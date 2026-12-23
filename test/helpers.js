const fs = require('fs');
const os = require('os');
const path = require('path');

/** A throwaway Eagle library. Folders are given as [id, name, ...children]. */
class TestLibrary {
	constructor() {
		this.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pcloud-sync-'));
		this.path = path.join(this.directory, 'test.library');
		fs.mkdirSync(path.join(this.path, 'images'), { recursive: true });
		this.folders();
	}

	folders(...tree) {
		const build = ([id, name, ...children]) => ({ id, name, children: children.map(build) });
		fs.writeFileSync(path.join(this.path, 'metadata.json'), JSON.stringify({ folders: tree.map(build) }));
	}

	add(id, file, content, folders = [], { deleted = false } = {}) {
		const directory = this.item(id);
		fs.rmSync(directory, { recursive: true, force: true });
		fs.mkdirSync(directory);
		const { name, ext } = path.parse(file);
		fs.writeFileSync(path.join(directory, file), content);
		fs.writeFileSync(path.join(directory, `${name}_thumbnail.png`), 'thumbnail');
		const meta = { id, name, ext: ext.slice(1), mtime: 1700000000123, folders, isDeleted: deleted };
		fs.writeFileSync(path.join(directory, 'metadata.json'), JSON.stringify(meta));
		return directory;
	}

	item(id) {
		return path.join(this.path, 'images', `${id}.info`);
	}

	remove() {
		removeDirectory(this.directory);
	}
}

/** Windows can hold on to a file just closed, such as while scanning it. */
function removeDirectory(directory) {
	fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}

module.exports = { TestLibrary, removeDirectory };
