/** OneDrive, personal or for work or school. https://learn.microsoft.com/graph/api/resources/onedrive */

const { ONEDRIVE_CLIENT_ID } = require('../config');
const { send } = require('./http');
const { OAuthClient, unlessGone } = require('./oauth');
const { QuickXorHash } = require('./quickxor');

const CHUNK = 160 * 327680; // 50 MiB: has to be a multiple of 320 KiB and below 60 MiB

const SERVICE = {
	name: 'OneDrive',
	api: 'https://graph.microsoft.com/v1.0',
	loginUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
	tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
	scope: 'openid email profile offline_access Files.ReadWrite',
	redirectHost: 'localhost', // Microsoft ignores the port for this name only
	loginParams: { prompt: 'select_account' },
	clientId: ONEDRIVE_CLIENT_ID,
};

class OneDrive extends OAuthClient {
	constructor(account, { chunk = CHUNK, ...options } = {}) {
		super(SERVICE, account, options);
		this.chunk = chunk;
	}

	createHash() {
		return new QuickXorHash();
	}

	async listTree(rootId) {
		const files = new Map();
		const folders = new Map();
		const walk = async (id, prefix) => {
			const children = await this.children(id, 'id,name,size,cTag,file,folder');
			await Promise.all(children.map((child) => {
				const path = prefix + child.name;
				if (child.file) files.set(path, cloudFile(child));
				if (!child.folder) return null;
				folders.set(path, child.id);
				return walk(child.id, `${path}/`);
			}));
		};
		await walk(rootId, '');
		return { files, folders };
	}

	async listFolders(folderId) {
		return (await this.children(folderId, 'id,name,folder')).filter((child) => child.folder)
			.map(({ id, name }) => ({ id, name }));
	}

	async children(folderId, fields) {
		const found = [];
		let next = `${this.item(folderId)}/children?$top=1000&$select=${fields}`;
		while (next) {
			const page = await this.call('GET', next);
			found.push(...page.value);
			next = page['@odata.nextLink'];
		}
		return found;
	}

	async checksum(fileId) {
		const { file } = await this.call('GET', this.item(fileId));
		if (!file?.hashes?.quickXorHash) throw new Error('OneDrive 沒有提供這個檔案的校驗碼');
		return file.hashes.quickXorHash;
	}

	async makeFolder(parentId, name) {
		try {
			return (await this.call('POST', `${this.item(parentId)}/children`, {
				json: { name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' },
			})).id;
		} catch (error) {
			if (error.status !== 409) throw error;
			const existing = await this.call('GET', this.itemIn(parentId, name));
			if (!existing.folder) throw error;
			return existing.id;
		}
	}

	/** Replaces a file of the same name (OneDrive keeps the old version). */
	async upload(folderId, name, item, { onBytes } = {}) {
		const address = `${this.itemIn(folderId, name)}:`;
		// An upload session cannot be empty.
		if (!item.size) return cloudFile(await this.call('PUT', `${address}/content`));
		return cloudFile(await this.retry(async (count) => {
			const { uploadUrl } = await this.attempt('POST', `${address}/createUploadSession`, {
				json: {
					item: {
						'@microsoft.graph.conflictBehavior': 'replace',
						fileSystemInfo: { lastModifiedDateTime: new Date(item.modified * 1000).toISOString() },
					},
				},
			});
			let reply;
			for (let start = 0; start < item.size; start += this.chunk) {
				const size = Math.min(this.chunk, item.size - start);
				// The address is the authorization; OneDrive may refuse a token beside it.
				reply = this.checked(await send(this.service.name, 'PUT', uploadUrl, {
					headers: { 'Content-Range': `bytes ${start}-${start + size - 1}/${item.size}` },
					file: { path: item.file, start, size }, onBytes: count, signal: this.signal,
				}));
			}
			return reply.json;
		}, { onBytes }));
	}

	async move(itemId, folderId, name) {
		await this.call('PATCH', this.item(itemId), { json: { parentReference: { id: folderId }, name } });
	}

	async moveFolder(folderId, parentId, name) {
		await this.move(folderId, parentId, name);
	}

	/** Goes to the recycle bin. */
	async deleteFile(itemId) {
		await this.call('DELETE', this.item(itemId)).catch(unlessGone);
	}

	/** OneDrive itself would delete a folder with everything in it. */
	async deleteFolder(folderId) {
		if ((await this.children(folderId, 'id')).length) throw new Error('資料夾不是空的');
		await this.deleteFile(folderId);
	}

	item(id) {
		return `${this.service.api}/me/drive/${id === 'root' ? 'root' : `items/${id}`}`;
	}

	itemIn(folderId, name) {
		return `${this.item(folderId)}:/${encodeURIComponent(name)}`;
	}
}

const cloudFile = (meta) => ({ id: meta.id, size: meta.size, stamp: meta.cTag, checksum: meta.file?.hashes?.quickXorHash });

/** https://support.microsoft.com/office/64883a5d-228e-48f5-b3d2-eb39e07630fa */
function cleanName(name) {
	const clean = name.replace(/["*:<>?/\\|\u0000-\u001f]/g, '_').replace(/_vti_/gi, '-vti-')
		.trim().replace(/^~/, '_').replace(/\.+$/, (dots) => '_'.repeat(dots.length));
	return /^(|\.lock|con|prn|aux|nul|com\d|lpt\d|desktop\.ini)$/i.test(clean) ? `_${clean}` : clean;
}

module.exports = { OneDrive, SERVICE, cleanName };
