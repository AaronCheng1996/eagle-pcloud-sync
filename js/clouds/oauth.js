/** What Google Drive and OneDrive share: the login in the browser, and calls with its token. */

const crypto = require('crypto');
const http = require('http');
const { URL, URLSearchParams } = require('url');
const { Cancelled } = require('../parallel');
const { CloudError, send, withRetries } = require('./http');

const LOGIN_MINUTES = 10;
const EARLY = 60000; // a token this close to its end counts as expired

/**
 * @typedef {{ name: string, loginUrl: string, tokenUrl: string, scope: string, needed: string,
 *   redirectHost: string, clientId: string, clientSecret?: string }} Service
 *   needed: the scope without which nothing works, as users may leave it out
 */

/**
 * The user logs in on the service's own page, which then hands a code to this computer
 * (RFC 8252). The code is worthless without the verifier (RFC 7636).
 * @param {Service} service
 */
async function loginInBrowser(service, openPage, { signal, minutes = LOGIN_MINUTES } = {}) {
	const verifier = random();
	const state = random();
	const server = http.createServer();
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	const redirect = `http://${service.redirectHost}:${server.address().port}`;
	const ended = new AbortController();
	const end = () => ended.abort();
	signal?.addEventListener('abort', end);
	if (signal?.aborted) end();
	try {
		const code = waitForCode(server, state, service, { signal: ended.signal, minutes });
		code.catch(() => {}); // handled below, also when opening the page fails first
		await openPage(`${service.loginUrl}?${new URLSearchParams({
			client_id: service.clientId, redirect_uri: redirect, response_type: 'code', scope: service.scope, state,
			code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
			...service.loginParams,
		})}`);
		const reply = await requestToken(service, {
			grant_type: 'authorization_code', code: await code, code_verifier: verifier, redirect_uri: redirect,
		}, { signal: ended.signal });
		if (service.needed && !reply.scope.split(' ').includes(service.needed)) {
			throw new Error(`沒有取得 ${service.name} 的檔案權限。請再登入一次，並勾選存取檔案的項目。`);
		}
		return { ...tokens(reply), email: emailOf(reply.id_token) };
	} finally {
		signal?.removeEventListener('abort', end);
		end();
		server.close();
	}
}

const random = () => crypto.randomBytes(32).toString('base64url');

function waitForCode(server, state, service, { signal, minutes }) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => settle(reject, new Error('等待登入逾時，請再試一次')), minutes * 60000);
		const cancel = () => settle(reject, new Cancelled());
		const settle = (how, value) => {
			clearTimeout(timer);
			signal.removeEventListener('abort', cancel);
			how(value);
		};
		if (signal.aborted) return cancel();
		signal.addEventListener('abort', cancel);

		server.on('request', (request, response) => {
			const answer = new URL(request.url, 'http://localhost').searchParams;
			// The browser also asks for an icon, and any program here could call.
			if (answer.get('state') !== state) return response.writeHead(404).end();
			const code = answer.get('code');
			response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
			response.end(page(code ? '登入完成' : '沒有登入', '可以關閉這個分頁，回到 Eagle。'));
			if (code) return settle(resolve, code);
			const refused = answer.get('error') === 'access_denied';
			settle(reject, new Error(refused ? `你沒有同意讓插件使用 ${service.name}。`
				: `${service.name} 拒絕登入：${answer.get('error_description') || answer.get('error')}`));
		});
	});
}

const page = (title, text) => `<!DOCTYPE html><html lang="zh-Hant"><meta charset="utf-8"><title>${title}</title>
<style>:root{color-scheme:light dark}body{display:grid;place-content:center;height:90vh;text-align:center;font:16px/1.6 system-ui,"Microsoft JhengHei",sans-serif}</style>
<h1>${title}</h1><p>${text}</p></html>`;

async function requestToken(service, params, { signal } = {}) {
	const form = new URLSearchParams({ client_id: service.clientId, ...params });
	if (service.clientSecret) form.set('client_secret', service.clientSecret);
	const { status, json } = await send(service.name, 'POST', service.tokenUrl, {
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString(), signal,
	});
	if (status === 200 && json?.access_token) return json;
	const expired = params.grant_type === 'refresh_token' && json?.error === 'invalid_grant';
	const reason = json?.error_description || json?.error || `HTTP ${status}`;
	throw new CloudError(expired ? `${service.name} 的登入已經失效` : `${service.name} 登入失敗：${reason}`, {
		code: json?.error, loggedOut: expired, temporary: status >= 500 || status === 429,
	});
}

const tokens = (reply) => ({
	token: reply.access_token,
	expires: Date.now() + reply.expires_in * 1000,
	// Microsoft gives a new one each time, Google only at the login.
	...(reply.refresh_token && { refreshToken: reply.refresh_token }),
});

/** Straight from the token server, so its signature needs no check. */
function emailOf(idToken) {
	const claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString());
	return claims.email || claims.preferred_username || '';
}

/** Calls a JSON API with an account from loginInBrowser, renewing its token when needed. */
class OAuthClient {
	/** @param onRenew called after account, which this keeps up to date, has changed */
	constructor(service, account, { signal, retryDelay, onRenew = () => {} } = {}) {
		Object.assign(this, { service, account, signal, retryDelay, onRenew, renewing: null });
	}

	/** @returns {Promise<object>} the reply's JSON */
	async call(method, address, options) {
		return this.retry(() => this.attempt(method, address, options), options);
	}

	retry(attempt, { onBytes } = {}) {
		return withRetries(attempt, { signal: this.signal, retryDelay: this.retryDelay, onBytes });
	}

	/** One authorized request. @returns the reply, once it is a success */
	async attemptRaw(method, address, { json, headers, ...options } = {}) {
		const request = async () => send(this.service.name, method, address, {
			signal: this.signal,
			...options,
			headers: {
				Authorization: `Bearer ${await this.token()}`, ...(json && { 'Content-Type': 'application/json' }), ...headers,
			},
			body: json && JSON.stringify(json),
		});
		let reply = await request();
		if (reply.status === 401) {
			// The token can end early, such as when the clock here is off.
			this.account.expires = 0;
			reply = await request();
		}
		return this.checked(reply);
	}

	async attempt(...request) {
		return (await this.attemptRaw(...request)).json;
	}

	checked(reply) {
		if (reply.status < 300) return reply;
		const { status, headers, json } = reply;
		const { code, message, errors } = json?.error || {};
		const reason = errors?.[0]?.reason || code || status; // Google's reason, Microsoft's code
		const busy = status === 429 || status === 503 || /^(user)?rateLimitExceeded$/i.test(reason);
		throw new CloudError(`${this.service.name} 錯誤 ${reason}：${message || `HTTP ${status}`}`, {
			status, code: reason, busy, temporary: busy || status >= 500 || status === 408,
			retryAfter: Number(headers['retry-after']) || 0, loggedOut: status === 401,
		});
	}

	async token() {
		if (Date.now() > this.account.expires - EARLY) {
			this.renewing = this.renewing || this.renew().finally(() => {
				this.renewing = null;
			});
			await this.renewing;
		}
		return this.account.token;
	}

	async renew() {
		const reply = await requestToken(this.service, { grant_type: 'refresh_token', refresh_token: this.account.refreshToken },
			{ signal: this.signal });
		Object.assign(this.account, tokens(reply));
		this.onRenew();
	}

	/** Only forgets the login here. Taking it back would end it on the user's other computers too. */
	async logout() {}
}

/** Lets a deletion that was already carried out count as done. */
const unlessGone = (error) => {
	if (error.status !== 404) throw error;
};

module.exports = { OAuthClient, loginInBrowser, unlessGone };
