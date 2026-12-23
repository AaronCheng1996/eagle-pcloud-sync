/**
 * Google Drive. https://developers.google.com/workspace/drive/api/reference/rest/v3
 *
 * With the drive.file permission the plugin only sees what it put there itself, which
 * spares it Google's security assessment. Unlike the other clouds, Drive tells files apart
 * by id alone: a folder can hold several of the same name.
 */

const crypto = require('crypto');
const { URLSearchParams } = require('url');
const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = require('../config');
const { CloudError, send } = require('./http');
const { OAuthClient, unlessGone } = require('./oauth');

const FOLDER = 'application/vnd.google-apps.folder';
const FILE_FIELDS = 'id,name,mimeType,size,sha1Checksum,modifiedTime';

const SERVICE = {
	name: 'Google Drive',
	api: 'https://www.googleapis.com',
	loginUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
	tokenUrl: 'https://oauth2.googleapis.com/token',
	scope: 'openid email https://www.googleapis.com/auth/drive.file',
	needed: 'https://www.googleapis.com/auth/drive.file',
	redirectHost: '127.0.0.1',
	loginParams: { access_type: 'offline', prompt: 'consent select_account' },
	clientId: GOOGLE_CLIENT_ID,
	clientSecret: GOOGLE_CLIENT_SECRET,
};

class GoogleDrive extends OAuthClient {
	constructor(account, options) {
		super(SERVICE, account, options);
		this.freeIds = [];
	}

	createHash() {
		return crypto.createHash('sha1');
	}

	async listTree(rootId) {
		// One list of everything the plugin sees takes far fewer requests than one per folder.
		const everything = await this.list('trashed = false', `${FILE_FIELDS},parents,createdTime`);
		const children = new Map();
		for (const entry of everything) {
			const parent = entry.parents?.[0];
			children.set(parent, [...(children.get(parent) || []), entry]);
		}
		if (!everything.some((entry) => entry.id === rootId)) {
			throw new Error('在 Google Drive 找不到備份資料夾，可能已經刪除。請更換資料夾。');
		}

		const files = new Map();
		const folders = new Map();
		const walk = (parent, prefix) => {
			const entries = (children.get(parent) || []).sort((a, b) => compare(a.createdTime, b.createdTime) || compare(a.id, b.id));
			for (const entry of entries) {
				const isFolder = entry.mimeType === FOLDER;
				let path = prefix + entry.name.replace(/\//g, '_');
				// The oldest of several goes by the plain name, the others show up as not in Eagle.
				if (files.has(path) || folders.has(path)) path += ` (${entry.id})`;
				if (isFolder) folders.set(path, entry.id);
				else files.set(path, cloudFile(entry));
				if (isFolder) walk(entry.id, `${path}/`);
			}
		};
		walk(rootId, '');
		return { files, folders };
	}

	async listFolders(folderId) {
		return (await this.list(`'${folderId}' in parents and mimeType = '${FOLDER}' and trashed = false`, 'id,name'))
			.map(({ id, name }) => ({ id, name }));
	}

	async list(q, fields) {
		const found = [];
		let pageToken;
		do {
			const params = { q, fields: `nextPageToken,files(${fields})`, pageSize: 1000, ...(pageToken && { pageToken }) };
			const page = await this.call('GET', this.address('/drive/v3/files', params));
			found.push(...page.files);
			pageToken = page.nextPageToken;
		} while (pageToken);
		return found;
	}

	async checksum(fileId) {
		const { sha1Checksum } = await this.call('GET', this.address(`/drive/v3/files/${fileId}`, { fields: 'sha1Checksum' }));
		if (!sha1Checksum) throw new Error('Google Drive 沒有提供這個檔案的校驗碼');
		return sha1Checksum;
	}

	async makeFolder(parentId, name) {
		const found = (await this.listFolders(parentId)).find((folder) => folder.name === name);
		if (found) return found.id;
		const id = await this.freeId();
		await this.call('POST', this.address('/drive/v3/files', { fields: 'id' }), {
			json: { id, name, mimeType: FOLDER, parents: [parentId] },
		}).catch(unlessMade);
		return id;
	}

	/** @param replaces id of the file to put the new content in; Drive keeps the old revision for a while */
	async upload(folderId, name, item, { onBytes, replaces } = {}) {
		// With an id of its own, an upload repeated after a lost reply does not make a second file.
		const id = replaces || await this.freeId();
		const start = this.address(`/upload/drive/v3/files${replaces ? `/${id}` : ''}`, { uploadType: 'resumable', fields: FILE_FIELDS });
		const meta = { modifiedTime: new Date(item.modified * 1000).toISOString(), ...(!replaces && { id, name, parents: [folderId] }) };
		try {
			return cloudFile(await this.retry(async (count) => {
				const session = await this.attemptRaw(replaces ? 'PATCH' : 'POST', start, {
					json: meta, headers: { 'X-Upload-Content-Length': item.size },
				});
				return this.checked(await send(this.service.name, 'PUT', session.headers.location, {
					file: { path: item.file, start: 0, size: item.size }, onBytes: count, signal: this.signal,
				})).json;
			}, { onBytes }));
		} catch (error) {
			if (replaces) throw error;
			unlessMade(error);
			return cloudFile(await this.call('GET', this.address(`/drive/v3/files/${id}`, { fields: FILE_FIELDS })));
		}
	}

	async move(fileId, folderId, name) {
		const address = (params) => this.address(`/drive/v3/files/${fileId}`, params);
		const { parents = [] } = await this.call('GET', address({ fields: 'parents' }));
		const refiled = parents[0] !== folderId && { addParents: folderId, removeParents: parents.join(',') };
		await this.call('PATCH', address({ ...refiled, fields: 'id' }), { json: { name } });
	}

	async moveFolder(folderId, parentId, name) {
		await this.move(folderId, parentId, name);
	}

	async deleteFile(fileId) {
		// In the trash it can be restored for 30 days; files.delete would be final.
		await this.call('PATCH', this.address(`/drive/v3/files/${fileId}`, { fields: 'id' }), { json: { trashed: true } })
			.catch(unlessGone);
	}

	/** Refuses when the plugin still sees something in it. Files it does not see go along to the trash. */
	async deleteFolder(folderId) {
		if ((await this.list(`'${folderId}' in parents and trashed = false`, 'id')).length) throw new Error('資料夾不是空的');
		await this.deleteFile(folderId);
	}

	async freeId() {
		if (!this.freeIds.length) {
			this.freeIds = (await this.call('GET', this.address('/drive/v3/files/generateIds', { count: 100 }))).ids;
		}
		return this.freeIds.pop();
	}

	address(path, params) {
		return `${this.service.api}${path}?${new URLSearchParams(params)}`;
	}
}

const cloudFile = (meta) => ({ id: meta.id, size: Number(meta.size), stamp: meta.modifiedTime, checksum: meta.sha1Checksum });
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The id is taken by the very thing an earlier attempt made. */
const unlessMade = (error) => {
	if (!(error instanceof CloudError) || error.status !== 409) throw error;
};

module.exports = { GoogleDrive, SERVICE };
