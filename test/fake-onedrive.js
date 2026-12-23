/** An in-memory OneDrive that speaks the calls clouds/onedrive.js makes, as documented. */

const { OneDrive } = require('../js/clouds/onedrive');
const { QuickXorHash } = require('../js/clouds/quickxor');
const { FakeOAuthCloud } = require('./fake-oauth');

const PAGE = 2;
const UNIT = 327680;

class FakeOneDrive extends FakeOAuthCloud {
	cloud = 'onedrive';
	Client = OneDrive;
	rotatesRefreshToken = true;
	sessions = new Map();

	failNext(...kinds) {
		const error = (status, code, headers) => ({ status, headers, json: { error: { code, message: 'simulated' } } });
		const replies = { internal: error(500, 'generalException'), refused: error(403, 'accessDenied'), busy: error(429, 'activityLimitReached', { 'Retry-After': '0' }) };
		this.failures = kinds.map((kind) => replies[kind]);
	}

	refuse(status, code) {
		return { status, json: { error: { code, message: code } } };
	}

	// Names are the same to OneDrive whatever their case.
	folderIn(parent, name) {
		return [...this.folders].find(([, f]) => f.parent === parent && f.name.toLowerCase() === name.toLowerCase())?.[0];
	}

	fileIn(folder, name) {
		return [...this.files].find(([, f]) => f.folder === folder && f.name.toLowerCase() === name.toLowerCase())?.[0];
	}

	entry(id) {
		const folder = this.folders.get(id);
		if (folder) return { id: String(id), name: folder.name, folder: { childCount: 0 } };
		const { name, content } = this.files.get(id);
		return { id: String(id), name, size: content.length, cTag: `c${id}`, file: { hashes: { quickXorHash: new QuickXorHash().update(content).digest() } } };
	}

	route({ method, url, headers, body }, authorized) {
		if (url.pathname === '/session') {
			return headers.authorization ? this.refuse(401, 'unauthenticated') : this.receive(url.searchParams.get('id'), headers, body);
		}
		if (!authorized) return this.refuse(401, 'InvalidAuthenticationToken');

		const [, item, , name, action] = url.pathname.match(/^\/me\/drive\/(root|items\/\d+)(:\/([^:]+):?)?(?:\/(\w+))?$/);
		const target = item === 'root' ? 0 : +item.slice(6);
		const childName = name && decodeURIComponent(name);
		const isFolder = this.folders.has(target);
		const kind = action === 'createUploadSession' || action === 'content' ? 'upload'
			: method === 'GET' ? 'list'
				: method === 'POST' ? 'makeFolder'
					: method === 'DELETE' ? 'delete' : isFolder ? 'moveFolder' : 'move';
		this.calls.push(kind);
		if (this.failures.length) return this.failures.shift();
		if (target && !isFolder && !this.files.has(target)) return this.refuse(404, 'itemNotFound');

		const json = headers['content-type'] === 'application/json' ? JSON.parse(body) : {};
		const newName = childName || json.name;
		if (newName && (/["*:<>?/\\|]/.test(newName) || newName !== newName.trim() || newName.endsWith('.'))) return this.refuse(400, 'invalidRequest');

		switch (kind) {
			case 'list': {
				if (action !== 'children') {
					const id = childName ? this.folderIn(target, childName) || this.fileIn(target, childName) : target;
					return id ? { json: this.entry(id) } : this.refuse(404, 'itemNotFound');
				}
				const { folders, files } = this.inside(target);
				const start = +(url.searchParams.get('skip') || 0);
				const all = [...folders, ...files];
				const next = new URL(url);
				next.searchParams.set('skip', start + PAGE);
				return { json: { value: all.slice(start, start + PAGE).map((id) => this.entry(id)), ...(start + PAGE < all.length && { '@odata.nextLink': next.href }) } };
			}
			case 'makeFolder': {
				if (this.folderIn(target, json.name) || this.fileIn(target, json.name)) return this.refuse(409, 'nameAlreadyExists');
				return { status: 201, json: this.entry(this.makeFolder(target, json.name)) };
			}
			case 'upload': {
				if (action === 'content') return { status: 201, json: this.entry(this.write(target, childName, body, 0)) };
				if (json.item['@microsoft.graph.conflictBehavior'] !== 'replace') return this.refuse(409, 'nameAlreadyExists');
				const session = String(this.sessions.size + 1);
				this.sessions.set(session, { folder: target, name: childName, mtime: Date.parse(json.item.fileSystemInfo.lastModifiedDateTime) / 1000, content: Buffer.alloc(0) });
				return { json: { uploadUrl: `${this.url}/session?id=${session}` } };
			}
			case 'delete': {
				this.remove(target);
				return { status: 204 };
			}
			default: {
				const entry = this.folders.get(target) || this.files.get(target);
				const parent = +json.parentReference.id;
				const taken = this.folderIn(parent, json.name) || this.fileIn(parent, json.name);
				if (taken && taken !== target) return this.refuse(409, 'nameAlreadyExists');
				Object.assign(entry, { name: json.name, [isFolder ? 'parent' : 'folder']: parent });
				return { json: this.entry(target) };
			}
		}
	}

	receive(id, headers, body) {
		const session = this.sessions.get(id);
		const [, start, end, total] = headers['content-range'].match(/^bytes (\d+)-(\d+)\/(\d+)$/).map(Number);
		if (start !== session.content.length || end - start + 1 !== body.length) return this.refuse(416, 'invalidRange');
		if (body.length >= 60 * 1024 * 1024 || (end + 1 < total && body.length % UNIT)) return this.refuse(400, 'invalidRequest');
		session.content = Buffer.concat([session.content, body]);
		if (end + 1 < total) return { status: 202, json: { nextExpectedRanges: [`${end + 1}-`] } };
		return { status: 201, json: this.entry(this.write(session.folder, session.name, this.received(session.content), session.mtime)) };
	}

	/** OneDrive deletes a folder with everything in it. */
	remove(id) {
		const { folders, files } = this.inside(id);
		[...folders, ...files].forEach((child) => this.remove(child));
		this.folders.delete(id);
		this.files.delete(id);
	}
}

module.exports = { FakeOneDrive };
