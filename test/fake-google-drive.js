/** An in-memory Google Drive that speaks the calls clouds/google-drive.js makes, as documented. */

const { GoogleDrive } = require('../js/clouds/google-drive');
const { ROOT, sha1 } = require('./fake-cloud');
const { FakeOAuthCloud } = require('./fake-oauth');

const FOLDER = 'application/vnd.google-apps.folder';
const PAGE = 3; // Drive may give fewer than asked for

class FakeGoogleDrive extends FakeOAuthCloud {
	cloud = 'google';
	Client = GoogleDrive;
	rotatesRefreshToken = false;
	hidden = new Set(); // ids of what the plugin did not make
	trash = [];
	sessions = new Map();
	loseNextReply = false;

	failNext(...kinds) {
		const error = (status, reason) => ({ status, json: { error: { code: status, message: 'simulated', errors: [{ reason }] } } });
		const replies = { internal: error(500, 'backendError'), refused: error(403, 'insufficientFilePermissions'), busy: error(403, 'userRateLimitExceeded') };
		this.failures = kinds.map((kind) => replies[kind]);
	}

	entry(id) {
		const folder = this.folders.get(id);
		const file = this.files.get(id);
		const about = { id: String(id), name: (folder || file).name, parents: [String(folder ? folder.parent : file.folder)], createdTime: String(id).padStart(9, '0') };
		if (folder) return { ...about, mimeType: FOLDER };
		return { ...about, mimeType: 'image/png', size: String(file.content.length), sha1Checksum: sha1(file.content), modifiedTime: String(file.mtime) };
	}

	refuse(status, reason) {
		return { status, json: { error: { code: status, message: reason, errors: [{ reason }] } } };
	}

	route({ method, url, headers, body }, authorized) {
		const { pathname, searchParams: query } = url;
		if (pathname === '/session') return this.receive(query.get('id'), body);
		if (!authorized) return this.refuse(401, 'authError');

		const id = +(pathname.match(/files\/(\d+)$/)?.[1] || 0);
		const known = this.folders.has(id) || this.files.has(id);
		const json = headers['content-type'] === 'application/json' ? JSON.parse(body) : {};
		const kind = pathname.startsWith('/upload') ? 'upload'
			: pathname.endsWith('generateIds') ? 'other'
				: method === 'GET' ? 'list'
					: method === 'POST' ? 'makeFolder'
						: json.trashed ? 'delete' : this.folders.has(id) ? 'moveFolder' : 'move';
		this.calls.push(kind);
		if (this.failures.length) return this.failures.shift();
		if (id && !known) return this.refuse(404, 'notFound');

		if (pathname.endsWith('generateIds')) return { json: { ids: Array.from({ length: +query.get('count') }, () => String(this.nextId++)) } };
		if (kind === 'upload') return this.startUpload(id, json, headers);
		if (kind === 'list') return id ? { json: this.entry(id) } : this.list(query);
		if (kind === 'makeFolder') {
			if (this.folders.has(+json.id)) return this.refuse(409, 'fileIdInUse');
			this.folders.set(+json.id, { parent: +json.parents[0], name: json.name });
			return { json: { id: json.id } };
		}
		if (kind === 'delete') this.toTrash(id);
		else {
			const entry = this.folders.get(id) || this.files.get(id);
			const key = this.folders.has(id) ? 'parent' : 'folder';
			if (query.has('addParents')) {
				// A file has a single parent, so the old one has to be named.
				if (+query.get('removeParents') !== entry[key]) return this.refuse(403, 'cannotAddParent');
				entry[key] = +query.get('addParents');
			}
			entry.name = json.name;
		}
		return { json: { id: String(id) } };
	}

	list(query) {
		const q = query.get('q');
		const parent = q.match(/'(\w+)' in parents/)?.[1];
		const found = [...this.folders.keys(), ...this.files.keys()].filter((id) => !this.hidden.has(id)).map((id) => this.entry(id))
			.filter((entry) => (!parent || entry.parents[0] === (parent === 'root' ? '0' : parent)) && (!q.includes('mimeType') || entry.mimeType === FOLDER));
		const start = +(query.get('pageToken') || 0);
		const next = start + PAGE < found.length && { nextPageToken: String(start + PAGE) };
		return { json: { files: found.slice(start, start + PAGE), ...next } };
	}

	startUpload(id, json, headers) {
		if (!id && this.files.has(+json.id)) return this.refuse(409, 'fileIdInUse');
		const session = String(this.sessions.size + 1);
		const old = this.files.get(id);
		this.sessions.set(session, {
			id: id || +json.id, folder: old ? old.folder : +json.parents[0], name: old ? old.name : json.name,
			mtime: Date.parse(json.modifiedTime) / 1000, size: +headers['x-upload-content-length'],
		});
		return { headers: { Location: `${this.url}/session?id=${session}` } };
	}

	receive(session, body) {
		const { id, folder, name, mtime, size } = this.sessions.get(session);
		if (body.length !== size) return this.refuse(400, 'badRequest');
		this.write(folder, name, this.received(body), mtime, id);
		if (this.loseNextReply) {
			this.loseNextReply = false;
			return { status: 502 };
		}
		return { json: this.entry(id) };
	}

	/** A folder takes along what is in it, seen or not. */
	toTrash(id) {
		const { folders, files } = this.inside(id);
		[...folders, ...files].forEach((child) => this.toTrash(child));
		this.trash.push((this.folders.get(id) || this.files.get(id)).name);
		this.folders.delete(id);
		this.files.delete(id);
	}
}

module.exports = { FakeGoogleDrive, ROOT };
