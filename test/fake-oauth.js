/** The login and token server of Google and Microsoft, as documented, in front of a fake cloud. */

const crypto = require('crypto');
const { FakeCloud } = require('./fake-cloud');

const USER = 'me@example.com';

class FakeOAuthCloud extends FakeCloud {
	token = 'token-0';
	refreshToken = 'refresh-0';
	renewals = 0;
	pending = null; // the login page that was opened
	grantedScope = null; // when the user leaves something out
	revoked = false;

	account() {
		return { cloud: this.cloud, token: this.token, refreshToken: this.refreshToken, expires: Date.now() + 3600000, email: USER };
	}

	/** The service as the plugin knows it, but at this server. */
	serviceFrom(service) {
		return { ...service, api: this.url, loginUrl: `${this.url}/login`, tokenUrl: `${this.url}/token`, clientId: 'my-client' };
	}

	client(options) {
		const client = new this.Client(options?.account || this.account(), options);
		client.service = this.serviceFrom(client.service);
		return client;
	}

	/** Does what a browser does once the user has logged in there. */
	async approve(page, answer = { code: 'the-code' }) {
		this.pending = Object.fromEntries(new URL(page).searchParams);
		const back = new URL(this.pending.redirect_uri.replace('localhost', '127.0.0.1'));
		back.search = new URLSearchParams({ state: this.pending.state, ...answer });
		return fetchText(back);
	}

	async answer(request) {
		const { url, headers, body } = request;
		if (url.pathname === '/token') return this.giveToken(Object.fromEntries(new URLSearchParams(body.toString())));
		const reply = await this.route(request, headers.authorization === `Bearer ${this.token}`);
		if (!reply) throw new Error(`the fake does not know ${request.method} ${url.pathname}`);
		return reply;
	}

	giveToken(params) {
		const refuse = (error) => ({ status: 400, json: { error, error_description: `simulated ${error}` } });
		if (params.client_id !== 'my-client') return refuse('invalid_client');
		if (params.grant_type === 'authorization_code') {
			const challenge = crypto.createHash('sha256').update(params.code_verifier).digest('base64url');
			if (params.code !== 'the-code' || params.redirect_uri !== this.pending.redirect_uri
				|| challenge !== this.pending.code_challenge) return refuse('invalid_grant');
		} else if (this.revoked || params.refresh_token !== this.refreshToken) return refuse('invalid_grant');
		this.renewals++;
		this.token = `token-${this.renewals}`;
		const rotates = params.grant_type === 'authorization_code' || this.rotatesRefreshToken;
		if (rotates) this.refreshToken = `refresh-${this.renewals}`;
		return {
			json: {
				access_token: this.token, expires_in: 3600, scope: this.grantedScope || this.pending?.scope,
				...(rotates && { refresh_token: this.refreshToken }),
				...(params.code && { id_token: `x.${Buffer.from(JSON.stringify({ email: USER })).toString('base64url')}.x` }),
			},
		};
	}
}

const fetchText = (url) => new Promise((resolve, reject) => {
	require('http').get(url, (response) => {
		let text = '';
		response.on('data', (chunk) => {
			text += chunk;
		});
		response.on('end', () => resolve({ status: response.statusCode, text }));
	}).on('error', reject);
});

module.exports = { FakeOAuthCloud, USER, fetchText };
