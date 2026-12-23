const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test } = require('node:test');
const { PCloud, loginWithBrowser, loginWithPassword, loginWithToken } = require('../js/clouds/pcloud');
const { Cancelled } = require('../js/parallel');
const { Settings } = require('../js/settings');
const { ROOT } = require('./fake-cloud');
const { FakePCloud, TOKEN, CODE } = require('./fake-pcloud');
const { FakeGoogleDrive } = require('./fake-google-drive');
const { FakeOneDrive } = require('./fake-onedrive');
const { USER, fetchText } = require('./fake-oauth');
const { removeDirectory } = require('./helpers');
const { loginInBrowser } = require('../js/clouds/oauth');
const google = require('../js/clouds/google-drive');
const onedrive = require('../js/clouds/onedrive');

const PASSWORD = 'p&ss 密碼';

const noCode = () => assert.fail('asked for a code');

/** Types the given codes, one per time asked. */
const typing = (...codes) => {
	const askCode = async (request) => {
		askCode.asked.push(request);
		return codes.shift();
	};
	askCode.asked = [];
	return askCode;
};

/** Two regions; the account lives in the second. */
const withRegions = (name, body) => test(name, async () => {
	const us = await FakePCloud.start();
	const eu = await FakePCloud.start();
	us.elsewhere = true;
	eu.password = PASSWORD;
	try {
		await body({ us, eu, regions: { 1: us.url, 2: eu.url } });
	} finally {
		us.stop();
		eu.stop();
	}
});

withRegions('browser login waits for the region that answers', async ({ us, eu, regions }) => {
	us.pendingLogin = new Promise(() => {});
	let approve;
	eu.pendingLogin = new Promise((resolve) => {
		approve = resolve;
	});
	let page;
	const account = await loginWithBrowser('my-client', async (url) => {
		page = new URL(url);
		approve({ result: 0, access_token: TOKEN, locationid: 2 });
	}, { regions });

	assert.equal(page.origin + page.pathname, 'https://my.pcloud.com/oauth2/authorize');
	assert.equal(page.searchParams.get('client_id'), 'my-client');
	assert.equal(page.searchParams.get('response_type'), 'poll_token');
	assert.equal(page.searchParams.get('request_id').length, 40);
	assert.deepEqual(account, { endpoint: eu.url, token: TOKEN, type: 'oauth', email: 'me@example.com' });
});

withRegions('browser login can be cancelled or refused', async ({ us, eu, regions }) => {
	us.pendingLogin = eu.pendingLogin = new Promise(() => {});
	const abort = new AbortController();
	await assert.rejects(loginWithBrowser('c', async () => setTimeout(() => abort.abort(), 20), { signal: abort.signal, regions }), Cancelled);

	us.pendingLogin = eu.pendingLogin = { result: 2100, error: 'refused' };
	await assert.rejects(loginWithBrowser('c', async () => {}, { regions }), { code: 2100 });
});

withRegions('password login gives a session that works and ends', async ({ eu, regions }) => {
	const account = await loginWithPassword('me@example.com', PASSWORD, noCode, { regions });
	assert.deepEqual(account, { endpoint: eu.url, token: 'session-token', type: 'session', email: 'me@example.com' });

	const cloud = new PCloud(account);
	const file = path.join(os.tmpdir(), `pcloud-sync-upload-${process.pid}`);
	fs.writeFileSync(file, 'content');
	try {
		await cloud.upload(ROOT, 'a.txt', { file, size: 7, modified: 1 });
	} finally {
		fs.unlinkSync(file);
	}
	assert.deepEqual(eu.tree(), { 'a.txt': 'content' });

	await cloud.logout();
	await assert.rejects(cloud.listTree(ROOT), { code: 2094 });
});

withRegions('a wrong password is called that, in whichever region the account is', async ({ us, eu, regions }) => {
	const swapped = { 1: eu.url, 2: us.url };
	for (const order of [regions, swapped]) {
		await assert.rejects(loginWithPassword('me@example.com', 'wrong', noCode, { regions: order }), { code: 2000 });
	}
});

withRegions('an emailed code completes a login', async ({ eu, regions }) => {
	eu.codeBy = 'email';
	const askCode = typing('000', CODE);
	const account = await loginWithPassword('me@example.com', PASSWORD, askCode, { regions });
	assert.deepEqual(askCode.asked, [{ sentBy: 'email', wrong: false }, { sentBy: 'email', wrong: true }]);
	assert.equal(eu.loginCalls.filter((call) => call === 'user/sendemailtfamail').length, 1);
	assert.equal((await new PCloud(account).listTree(ROOT)).files.size, 0);
});

for (const sentBy of ['sms', 'app']) {
	withRegions(`a two-factor code completes a login (${sentBy})`, async ({ eu, regions }) => {
		eu.codeBy = sentBy;
		const askCode = typing('000', CODE);
		const account = await loginWithPassword('me@example.com', PASSWORD, askCode, { regions });
		assert.deepEqual(askCode.asked, [{ sentBy, wrong: false }, { sentBy, wrong: true }]);
		assert.equal(eu.codeSent, sentBy === 'sms');
		assert.equal((await new PCloud(account).listTree(ROOT)).files.size, 0);
	});
}

withRegions('a login can be given up when the code is asked', async ({ eu, regions }) => {
	eu.codeBy = 'email';
	const giveUp = () => Promise.reject(new Cancelled());
	await assert.rejects(loginWithPassword('me@example.com', PASSWORD, giveUp, { regions }), Cancelled);
	assert.equal(eu.session, null);
});

withRegions('a token finds its region', async ({ eu, regions }) => {
	assert.equal((await loginWithToken(TOKEN, { regions })).endpoint, eu.url);
	await assert.rejects(loginWithToken('nonsense', { regions }), { code: 2094 });
});

for (const [Fake, { SERVICE }] of [[FakeGoogleDrive, google], [FakeOneDrive, onedrive]]) {
	const withService = (name, body) => test(`${name} (${SERVICE.name})`, async () => {
		const fake = await Fake.start();
		try {
			await body({ fake, service: fake.serviceFrom(SERVICE) });
		} finally {
			fake.stop();
		}
	});

	withService('a login in the browser gives an account that works', async ({ fake, service }) => {
		let shown;
		const account = await loginInBrowser(service, async (page) => {
			const port = new URL(new URL(page).searchParams.get('redirect_uri')).port;
			assert.equal((await fetchText(`http://127.0.0.1:${port}/?state=guess&code=stolen`)).status, 404);
			shown = await fake.approve(page);
		});
		assert.match(shown.text, /登入完成/);
		assert.equal(account.email, USER);
		assert.equal(fake.pending.scope, SERVICE.scope);
		assert.match(fake.pending.redirect_uri, new RegExp(`^http://${SERVICE.redirectHost}:\\d+$`));
		assert.deepEqual((await fake.client({ account }).listTree(String(ROOT))).files, new Map());
		assert.equal(fake.renewals, 1);
	});

	withService('a login in the browser can be refused, cancelled or left', async ({ fake, service }) => {
		await assert.rejects(loginInBrowser(service, (page) => fake.approve(page, { error: 'access_denied' })), /沒有同意/);
		await assert.rejects(loginInBrowser(service, (page) => fake.approve(page, { error: 'x', error_description: 'why' })), /why/);
		await assert.rejects(loginInBrowser(service, async () => {
			throw new Error('no browser');
		}), /no browser/);
		const abort = new AbortController();
		await assert.rejects(loginInBrowser(service, async () => abort.abort(), { signal: abort.signal }), Cancelled);
		await assert.rejects(loginInBrowser(service, async () => {}, { minutes: 0.001 }), /逾時/);
	});
}

test('a login without the permission for files is refused', async () => {
	const fake = await FakeGoogleDrive.start();
	try {
		fake.grantedScope = 'openid email';
		await assert.rejects(loginInBrowser(fake.serviceFrom(google.SERVICE), (page) => fake.approve(page)), /檔案權限/);
	} finally {
		fake.stop();
	}
});

test('settings survive a restart and keep libraries and clouds apart', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pcloud-sync-'));
	try {
		const settings = new Settings(path.join(directory, 'new'));
		settings.account = { cloud: 'google', token: 't' };
		settings.setTarget('A', { id: 1, path: 'backup/a' });
		settings.save();

		const again = new Settings(path.join(directory, 'new'));
		assert.deepEqual(again.account, { cloud: 'google', token: 't' });
		assert.deepEqual(again.ownTargets, { A: { id: 1, path: 'backup/a' } });
		assert.equal(again.conflictingLibrary('B', { path: 'backup' }), 'A');
		assert.equal(again.conflictingLibrary('B', { path: 'backup/a/b' }), 'A');
		assert.equal(again.conflictingLibrary('B', { path: 'backup/ab' }), undefined);
		assert.equal(again.conflictingLibrary('A', { path: 'backup' }), undefined);

		again.account = { cloud: 'onedrive' };
		assert.deepEqual(again.ownTargets, {});
		assert.equal(again.conflictingLibrary('B', { path: 'backup' }), undefined);
	} finally {
		removeDirectory(directory);
	}
});

test('settings of version 1.0 are taken over', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pcloud-sync-'));
	try {
		const old = { account: { endpoint: 'e', token: 't', type: 'oauth', email: 'm' }, targets: { A: { id: 1, path: 'a' } } };
		fs.writeFileSync(path.join(directory, 'settings.json'), JSON.stringify(old));
		for (let i = 0; i < 2; i++) {
			const settings = new Settings(directory);
			assert.deepEqual(settings.account, { cloud: 'pcloud', ...old.account });
			assert.deepEqual(settings.ownTargets, old.targets);
			settings.save();
		}
	} finally {
		removeDirectory(directory);
	}
});
