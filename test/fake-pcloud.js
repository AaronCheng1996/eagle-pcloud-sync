/** An in-memory pCloud that speaks the HTTP calls clouds/pcloud.js makes, as documented. */

const { PCloud } = require('../js/clouds/pcloud');
const { FakeCloud, ROOT, sha1 } = require('./fake-cloud');

const TOKEN = 'test-token';
const CODE = '12345678';
const IN_WORDS = {
	listfolder: 'list', checksumfile: 'checksum', createfolderifnotexists: 'makeFolder', uploadfile: 'upload',
	renamefile: 'move', renamefolder: 'moveFolder', deletefile: 'delete', deletefolder: 'deleteFolder',
};

class FakePCloud extends FakeCloud {
	password = null;
	elsewhere = false; // the account is in the other region
	codeBy = null; // 'email', 'sms' or 'app' when a login needs a code
	codeSent = false;
	session = null;
	pendingLogin = null;
	loginCalls = [];

	client(options) {
		return new PCloud({ endpoint: this.url, token: TOKEN, type: 'oauth' }, options);
	}

	failNext(...kinds) {
		const replies = { internal: { result: 5000, error: 'simulated' }, refused: { result: 2003, error: 'simulated' } };
		this.failures = kinds.map((kind) => replies[kind]);
	}

	async answer({ method: verb, url, headers, body }) {
		const method = url.pathname.slice(1);
		const params = Object.fromEntries(verb === 'POST' ? new URLSearchParams(body.toString()) : url.searchParams);
		return { json: await this.reply(method, params, body, headers.authorization) };
	}

	async reply(method, params, body, authorization) {
		if (method === 'oauth2_token') return this.pendingLogin;
		const loggingIn = this.login(method, params);
		if (loggingIn) {
			this.loginCalls.push(method);
			return loggingIn;
		}
		this.calls.push(IN_WORDS[method] || 'other');
		const authorized = (authorization === `Bearer ${TOKEN}` && !this.elsewhere) || (this.session && params.auth === this.session);
		if (!authorized) return { result: 2094, error: "Invalid 'access_token' provided." };
		if (this.failures.length) return this.failures.shift();
		return { result: 0, ...this[method](params, body) };
	}

	/** As pCloud's website logs in. */
	login(method, params) {
		const codeNeeded = { result: 1022, error: "Please provide 'code'." };
		const rightCode = params.code === CODE;
		const start = () => {
			this.session = 'session-token';
			return { result: 0, auth: this.session };
		};
		switch (method) {
			case 'user/preparelogin':
				return this.elsewhere ? { result: 2321, error: 'This user is on another location.' } : { result: 0 };
			case 'login':
				if (this.elsewhere) return codeNeeded;
				if (params.password !== this.password) return { result: 2000, error: 'Log in failed.' };
				if (!this.codeBy || (this.codeBy === 'email' && params.emailtfacode === CODE)) return start();
				if (this.codeBy === 'email') return codeNeeded;
				return { result: 2297, error: 'Two factor', token: 'challenge', tfatype: this.codeBy === 'sms' ? 1 : 2 };
			case 'user/sendemailtfamail':
			case 'tfa_sendcodeviasms':
				this.codeSent = true;
				return { result: 0 };
			case 'user/checkemailtfacode':
				return rightCode && this.codeSent ? { result: 0 } : { result: 2012, error: "Invalid 'code' provided." };
			case 'tfa_login':
				if (params.token !== 'challenge') return { result: 5000, error: 'Internal error.' };
				return rightCode && (this.codeSent || this.codeBy === 'app') ? start() : { result: 2012, error: "Invalid 'code' provided." };
		}
	}

	meta(id) {
		const { name, content } = this.files.get(id);
		return { isfolder: false, fileid: id, name, size: content.length, hash: parseInt(sha1(content).slice(0, 12), 16) };
	}

	folderMeta(id) {
		const { folders, files } = this.inside(id);
		return {
			isfolder: true, folderid: id, name: this.folders.get(id)?.name,
			contents: [...folders.map((folder) => this.folderMeta(folder)), ...files.map((file) => this.meta(file))],
		};
	}

	userinfo() {
		return { email: 'me@example.com' };
	}

	logout() {
		this.session = null;
	}

	listfolder({ folderid, nofiles }) {
		const metadata = this.folderMeta(+folderid);
		if (nofiles) metadata.contents = metadata.contents.filter((child) => child.isfolder);
		return { metadata };
	}

	checksumfile({ fileid }) {
		return { sha1: sha1(this.files.get(+fileid).content) };
	}

	createfolderifnotexists({ folderid, name }) {
		return { metadata: this.folderMeta(this.makeFolder(+folderid, name)) };
	}

	uploadfile({ folderid, filename, mtime }, body) {
		return { metadata: [this.meta(this.write(+folderid, filename, this.received(body), +mtime))] };
	}

	renamefile({ fileid, tofolderid, toname }) {
		for (const [id, f] of this.files) {
			if (f.folder === +tofolderid && f.name === toname && id !== +fileid) this.files.delete(id);
		}
		Object.assign(this.files.get(+fileid), { folder: +tofolderid, name: toname });
	}

	renamefolder({ folderid, tofolderid, toname }) {
		const taken = [...this.folders.values()].some((f) => f.parent === +tofolderid && f.name === toname);
		if (taken) return { result: 2004, error: 'File or folder alredy exists.' };
		this.folders.set(+folderid, { parent: +tofolderid, name: toname });
	}

	deletefile({ fileid }) {
		return this.files.delete(+fileid) ? {} : { result: 2009, error: 'File not found.' };
	}

	deletefolder({ folderid }) {
		if (this.folderMeta(+folderid).contents.length) return { result: 2006, error: 'Folder is not empty.' };
		this.folders.delete(+folderid);
	}
}

module.exports = { FakePCloud, TOKEN, CODE };
