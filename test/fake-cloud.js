/** What the fake clouds share: folders and files in memory, behind an HTTP server. */

const crypto = require('crypto');
const http = require('http');

const ROOT = 100;
const sha1 = (content) => crypto.createHash('sha1').update(content).digest('hex');

class FakeCloud {
	folders = new Map([[ROOT, { parent: 0, name: 'backup' }]]);
	files = new Map(); // id -> { folder, name, content, mtime }
	calls = []; // what was asked, in words common to all clouds
	failures = []; // replies to give to the next calls instead
	corruptUploads = false;
	chunkDelay = 0; // ms per chunk received, for a slow connection
	nextId = 1000;

	static async start() {
		const fake = new this();
		fake.server = http.createServer(async (request, response) => {
			const chunks = [];
			try {
				for await (const chunk of request) {
					chunks.push(chunk);
					if (fake.chunkDelay) await new Promise((resolve) => setTimeout(resolve, fake.chunkDelay));
				}
			} catch {
				return; // cancelled by the client
			}
			const { status = 200, headers = {}, json } = await fake.answer({
				method: request.method, url: new URL(request.url, fake.url), headers: request.headers, body: Buffer.concat(chunks),
			});
			response.writeHead(status, headers);
			response.end(json && JSON.stringify(json));
		});
		await new Promise((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
		fake.url = `http://127.0.0.1:${fake.server.address().port}`;
		return fake;
	}

	stop() {
		this.server.closeAllConnections?.();
		this.server.close();
	}

	put(filePath, content) {
		const parts = filePath.split('/');
		const name = parts.pop();
		const folder = parts.reduce((parent, part) => this.makeFolder(parent, part), ROOT);
		return this.write(folder, name, Buffer.from(content), 0);
	}

	tree() {
		return Object.fromEntries([...this.files.values()].map((f) => [this.pathOf(f.folder) + f.name, f.content.toString()]));
	}

	folderPaths() {
		return [...this.folders.keys()].filter((id) => id !== ROOT).map((id) => this.pathOf(id).slice(0, -1)).sort();
	}

	changes() {
		return this.calls.filter((call) => !['list', 'checksum', 'other'].includes(call));
	}

	pathOf(id) {
		if (id === ROOT) return '';
		const { parent, name } = this.folders.get(id);
		return `${this.pathOf(parent)}${name}/`;
	}

	makeFolder(parent, name) {
		const found = this.folderIn(parent, name);
		if (found) return found;
		this.folders.set(this.nextId, { parent, name });
		return this.nextId++;
	}

	folderIn(parent, name) {
		return [...this.folders].find(([, f]) => f.parent === parent && f.name === name)?.[0];
	}

	fileIn(folder, name) {
		return [...this.files].find(([, f]) => f.folder === folder && f.name === name)?.[0];
	}

	write(folder, name, content, mtime, id = this.fileIn(folder, name) || this.nextId++) {
		this.files.set(id, { folder, name, content, mtime });
		return id;
	}

	/** The bytes to store of an upload: some other ones of the same size if it is to be damaged. */
	received(body) {
		return this.corruptUploads ? Buffer.concat([body.subarray(1), Buffer.from('?')]) : body;
	}

	/** Ids of the folders and files in a folder. */
	inside(id) {
		const of = (map, key) => [...map].filter(([, entry]) => entry[key] === id).map(([child]) => child);
		return { folders: of(this.folders, 'parent'), files: of(this.files, 'folder') };
	}
}

module.exports = { FakeCloud, ROOT, sha1 };
