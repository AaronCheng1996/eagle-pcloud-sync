/**
 * Kept outside the plugin's folder, so that packing the plugin never takes the login along:
 *   account   how to reach the cloud, see clouds/; account.cloud tells which one
 *   targets   cloud -> library path -> { id, path } of the cloud folder it is synced to
 */

const fs = require('fs');
const path = require('path');

class Settings {
	constructor(directory) {
		this.directory = directory;
		this.file = path.join(directory, 'settings.json');
		fs.mkdirSync(directory, { recursive: true });
		const saved = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
		// Version 1.0 only knew pCloud and did not name it.
		const old = !saved.version;
		this.account = saved.account ? { ...(old && { cloud: 'pcloud' }), ...saved.account } : null;
		this.targets = (old ? saved.targets && { pcloud: saved.targets } : saved.targets) || {};
	}

	/** Those of the cloud in use. */
	get ownTargets() {
		return this.targets[this.account?.cloud] || {};
	}

	setTarget(library, target) {
		this.targets[this.account.cloud] = { ...this.ownTargets, [library]: target };
	}

	/** The library whose cloud folder contains, is, or lies in the given one. */
	conflictingLibrary(library, target) {
		const within = (a, b) => `${a}/`.startsWith(`${b}/`);
		return Object.keys(this.ownTargets).find((other) => other !== library
			&& (within(this.ownTargets[other].path, target.path) || within(target.path, this.ownTargets[other].path)));
	}

	save() {
		const { account, targets } = this;
		fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ version: 2, account, targets }, null, '\t'), { mode: 0o600 });
		fs.renameSync(`${this.file}.tmp`, this.file);
	}
}

module.exports = { Settings };
