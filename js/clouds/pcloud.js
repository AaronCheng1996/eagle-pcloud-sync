/** pCloud. https://docs.pcloud.com */

const crypto = require('crypto');
const { URLSearchParams } = require('url');
const { Cancelled } = require('../parallel');
const { CloudError, send, withRetries, pause } = require('./http');

const LOGIN_PAGE = 'https://my.pcloud.com/oauth2/authorize';
// An account lives in one of two regions and only that region's server knows it.
const REGIONS = { 1: 'https://api.pcloud.com', 2: 'https://eapi.pcloud.com' };
const EMAILED_CODE_NEEDED = 1022;
const LOGIN_REQUIRED = 1000;
const LOGIN_FAILED = 2000;
const FILE_NOT_FOUND = 2009;
const WRONG_CODE = 2012;
const INVALID_TOKEN = 2094;
const TWO_FACTOR_NEEDED = 2297;
const OTHER_REGION = 2321;
const LOGIN_MINUTES = 10;

class PCloudError extends CloudError {
	constructor(reply) {
		const { result: code, error = '' } = reply;
		super(`pCloud 錯誤 ${code}：${error}`, {
			code,
			reply,
			temporary: code >= 5000 && code < 6000, // internal errors
			loggedOut: [LOGIN_REQUIRED, LOGIN_FAILED, INVALID_TOKEN].includes(code),
		});
	}
}

class PCloud {
	/** @param {{ endpoint: string, token: string, type: 'oauth' | 'session' }} account */
	constructor(account, { signal, retryDelay } = {}) {
		Object.assign(this, { account, signal, retryDelay });
	}

	createHash() {
		return crypto.createHash('sha1');
	}

	async listTree(folderId) {
		const files = new Map();
		const folders = new Map();
		const walk = (node, prefix) => {
			for (const child of node.contents || []) {
				const childPath = prefix + child.name;
				if (child.isfolder) {
					folders.set(childPath, child.folderid);
					walk(child, `${childPath}/`);
				} else {
					files.set(childPath, cloudFile(child));
				}
			}
		};
		walk((await this.call('listfolder', { folderid: folderId, recursive: 1 })).metadata, '');
		return { files, folders };
	}

	async listFolders(folderId) {
		const { metadata } = await this.call('listfolder', { folderid: folderId, nofiles: 1 });
		return (metadata.contents || []).map((folder) => ({ id: folder.folderid, name: folder.name }));
	}

	async checksum(fileId) {
		return (await this.call('checksumfile', { fileid: fileId })).sha1;
	}

	async makeFolder(parentId, name) {
		return (await this.call('createfolderifnotexists', { folderid: parentId, name })).metadata.folderid;
	}

	/** Replaces a file of the same name (pCloud keeps the old revision). */
	async upload(folderId, name, item, { onBytes } = {}) {
		const params = { folderid: folderId, filename: name, mtime: item.modified, nopartial: 1 };
		const file = { path: item.file, start: 0, size: item.size };
		return cloudFile((await this.call('uploadfile', params, { file, onBytes })).metadata[0]);
	}

	/** Replaces a file already at the destination, so callers must pick a free one. */
	async move(fileId, folderId, name) {
		await this.call('renamefile', { fileid: fileId, tofolderid: folderId, toname: name });
	}

	async moveFolder(folderId, parentId, name) {
		await this.call('renamefolder', { folderid: folderId, tofolderid: parentId, toname: name });
	}

	async deleteFile(fileId) {
		try {
			await this.call('deletefile', { fileid: fileId });
		} catch (error) {
			// A retry after a lost reply finds the file gone.
			if (error.code !== FILE_NOT_FOUND) throw error;
		}
	}

	/** Only deletes an empty folder; pCloud refuses otherwise. */
	async deleteFolder(folderId) {
		await this.call('deletefolder', { folderid: folderId });
	}

	async logout() {
		// An OAuth token belongs to the app and may be in use elsewhere, so it stays valid.
		if (this.account.type === 'session') await this.call('logout', {});
	}

	call(method, params, { file, onBytes } = {}) {
		const { account, signal, retryDelay } = this;
		return withRetries((count) => request(`${account.endpoint}/${method}`, { params, file, onBytes: count, account, signal }),
			{ signal, retryDelay, onBytes });
	}
}

const cloudFile = (meta) => ({ id: meta.fileid, size: meta.size, stamp: meta.hash });

// --- login -----------------------------------------------------------------------

/**
 * The user logs in on pCloud's own page; this only waits for the outcome.
 * @returns {Promise<Account>}
 */
async function loginWithBrowser(clientId, openPage, { signal, regions = REGIONS } = {}) {
	const requestId = crypto.randomBytes(20).toString('hex');
	const page = new URLSearchParams({ client_id: clientId, response_type: 'poll_token', request_id: requestId });
	const others = new AbortController();
	const stop = () => others.abort();
	signal?.addEventListener('abort', stop);
	try {
		await openPage(`${LOGIN_PAGE}?${page}`);
		// Which region the account is in shows only when its server answers.
		const params = { client_id: clientId, request_id: requestId };
		const answer = await Promise.any(Object.values(regions).map(async (endpoint) => ({
			endpoint, reply: await waitForLogin(endpoint, params, others.signal),
		})));
		const endpoint = regions[answer.reply.locationid] || answer.endpoint;
		return await identify({ endpoint, token: answer.reply.access_token, type: 'oauth' });
	} catch (error) {
		if (signal?.aborted) throw new Cancelled();
		throw error instanceof AggregateError ? error.errors[0] : error;
	} finally {
		signal?.removeEventListener('abort', stop);
		stop();
	}
}

async function waitForLogin(endpoint, params, signal) {
	const deadline = Date.now() + LOGIN_MINUTES * 60000;
	for (;;) {
		try {
			return await request(`${endpoint}/oauth2_token`, { params, signal, timeout: LOGIN_MINUTES * 60000 });
		} catch (error) {
			if (error instanceof PCloudError || error instanceof Cancelled) throw error;
			if (Date.now() > deadline) throw new Error('等待登入逾時，請再試一次');
			await pause(1000, signal); // the connection dropped while the user was still typing
		}
	}
}

/**
 * Logs in the way pCloud's website does, because the documented `userinfo` login has no
 * way on once pCloud asks for a code. The password is not kept.
 * @param {(request: { sentBy: 'email' | 'sms' | 'app', wrong: boolean }) => Promise<string>} askCode
 */
async function loginWithPassword(email, password, askCode, { signal, regions = REGIONS } = {}) {
	const website = { os: 4, language: 'en' };
	const session = { getauth: 1, logout: 1, device: 'Eagle pCloud Sync', deviceid: crypto.randomBytes(16).toString('hex'),
		authexpire: 63072000, authinactiveexpire: 5356800 }; // the longest pCloud allows
	const credentials = { ...website, ...session, osversion: '0.0.0', username: email, password };

	return inEitherRegion(regions, async (endpoint) => {
		const send = (method, params) => request(`${endpoint}/${method}`, { params, signal });

		const emailedCode = async () => {
			// 2360 also means it was sent.
			await send('user/sendemailtfamail', { ...website, email }).catch(unless(2360));
			return untilRight('email', askCode, async (code) => {
				// Tells a wrong code from a right one; the other answers leave that to the login.
				await send('user/checkemailtfacode', { email, code }).catch(unless(1000, EMAILED_CODE_NEEDED));
				return send('login', { ...credentials, emailtfacode: code, code }).catch((error) => {
					if (error.code !== EMAILED_CODE_NEEDED) throw error;
					throw new Error('pCloud 收到驗證碼後仍然拒絕登入，請改用 access token。');
				});
			});
		};
		const twoFactor = async ({ token, tfatype }) => {
			const bySms = tfatype === 1;
			if (bySms) await send('tfa_sendcodeviasms', { token });
			return untilRight(bySms ? 'sms' : 'app', askCode,
				(code) => send('tfa_login', { ...session, token, code, trustdevice: 0 }));
		};

		// Only this says that the account is in the other region: there, a login may ask for a
		// code that never comes. Whatever else is wrong, the login itself says better.
		await send('user/preparelogin', { ...website, email }).catch((error) => {
			if (!(error instanceof PCloudError) || error.code === OTHER_REGION) throw error;
		});
		const reply = await send('login', credentials).catch((error) => {
			if (error.code === EMAILED_CODE_NEEDED) return emailedCode();
			if (error.code === TWO_FACTOR_NEEDED) return twoFactor(error.reply);
			throw error;
		});
		return { endpoint, token: reply.auth, type: 'session', email };
	});
}

async function untilRight(sentBy, askCode, submit) {
	for (let wrong = false; ; wrong = true) {
		const code = await askCode({ sentBy, wrong });
		try {
			return await submit(code);
		} catch (error) {
			if (error.code !== WRONG_CODE) throw error;
		}
	}
}

const unless = (...codes) => (error) => {
	if (!codes.includes(error.code)) throw error;
};

async function loginWithToken(token, { regions = REGIONS } = {}) {
	return inEitherRegion(regions, (endpoint) => identify({ endpoint, token, type: 'oauth' }));
}

async function identify(account) {
	return { ...account, email: (await request(`${account.endpoint}/userinfo`, { params: {}, account })).email };
}

async function inEitherRegion(regions, login) {
	// The region without the account says no more than that, so another answer counts for more.
	const weight = ({ code }) => ({ [OTHER_REGION]: 0, [LOGIN_FAILED]: 1 }[code] ?? 2);
	let refusal;
	for (const endpoint of Object.values(regions)) {
		try {
			return await login(endpoint);
		} catch (error) {
			if (!(error instanceof PCloudError)) throw error;
			if (!refusal || weight(error) > weight(refusal)) refusal = error;
		}
	}
	throw refusal;
}

/** One request, without retries. */
async function request(address, { params, account, file, onBytes, signal, timeout }) {
	const form = new URLSearchParams(params);
	const headers = {};
	if (account?.type === 'oauth') headers.Authorization = `Bearer ${account.token}`;
	if (account?.type === 'session') form.set('auth', account.token);
	const { status, json } = file
		// The body is the file, so the parameters have to go into the address.
		? await send('pCloud', 'PUT', `${address}?${form}`, { headers, file, onBytes, signal, timeout })
		: await send('pCloud', 'POST', address, {
			headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString(), signal, timeout,
		});
	if (!json) throw new CloudError(`pCloud 回應異常（HTTP ${status}）`, { temporary: true });
	if (json.result !== 0) throw new PCloudError(json);
	return json;
}

module.exports = { PCloud, PCloudError, REGIONS, loginWithBrowser, loginWithPassword, loginWithToken };
