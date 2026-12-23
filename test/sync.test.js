const assert = require('assert/strict');
const path = require('path');
const { test } = require('node:test');
const { scan } = require('../js/library');
const { makePlan, hasChanges } = require('../js/plan');
const { Checksums } = require('../js/checksums');
const { applyPlan, cleanUp } = require('../js/sync');
const { Cancelled } = require('../js/parallel');
const { ROOT } = require('./fake-cloud');
const { FakePCloud } = require('./fake-pcloud');
const { FakeGoogleDrive } = require('./fake-google-drive');
const { FakeOneDrive } = require('./fake-onedrive');
const { TestLibrary } = require('./helpers');
const { cleanName } = require('../js/clouds/onedrive');

const CLOUDS = [FakePCloud, FakeGoogleDrive, FakeOneDrive];
const SYNCED = { '梗圖/動物/貓 & 狗#1.jpg': 'cat', '梗圖/b.png': 'bbbb' };

/** Every test runs on each cloud and starts with two images in Eagle and an empty cloud folder. */
const withBoth = (name, body, clouds = CLOUDS) => clouds.forEach((Fake) => test(`${name} (${Fake.name.slice(4)})`, async () => {
	const library = new TestLibrary();
	const fake = await Fake.start();
	const root = Fake === FakePCloud ? ROOT : String(ROOT);
	library.folders(['F1', '梗圖', ['F2', '動物']], ['F3', '空的']);
	library.add('A1', '貓 & 狗#1.jpg', 'cat', ['F2']);
	library.add('A2', 'b.png', 'bbbb', ['F1']);

	const check = async ({ signal, client = {}, ...options } = {}) => {
		fake.calls = [];
		const cloud = fake.client({ retryDelay: 1, signal, ...client });
		const checksums = new Checksums(path.join(library.directory, 'cache.json'), cloud);
		const scanned = await scan(library.path, { cleanName: Fake === FakeOneDrive ? cleanName : undefined });
		const plan = await makePlan(scanned, await cloud.listTree(root), checksums, options);
		return { cloud, checksums, scanned, plan, root };
	};
	const sync = async (options = {}) => {
		const { cloud, checksums, scanned, plan } = await check(options);
		const failures = await applyPlan(plan, scanned, root, cloud, checksums, options);
		checksums.save();
		return failures;
	};
	try {
		await body({ library, fake, check, sync });
	} finally {
		fake.stop();
		library.remove();
	}
}));

withBoth('first sync uploads and the second does nothing', async ({ fake, check, sync }) => {
	const progress = [];
	assert.deepEqual(await sync({ onProgress: (p) => progress.push(p) }), []);
	assert.deepEqual(fake.tree(), SYNCED);
	assert.deepEqual(fake.folderPaths(), ['梗圖', '梗圖/動物', '空的'].sort());
	assert.ok([...fake.files.values()].every((f) => f.mtime === 1700000000));
	assert.deepEqual(progress.at(-1), { step: '上傳', done: 2, total: 2, bytes: 7, totalBytes: 7 });

	const { plan } = await check();
	assert.equal(hasChanges(plan), false);
	assert.equal(plan.unchanged, 2);
	assert.deepEqual(fake.changes(), []);
});

withBoth('refiled and renamed files move in the cloud', async ({ fake, sync }) => {
	const ids = [fake.put('動物舊/貓 & 狗#1.jpg', 'cat'), fake.put('梗圖/b-1.png', 'bbbb')];
	assert.deepEqual(await sync(), []);
	assert.deepEqual(fake.tree(), SYNCED);
	assert.deepEqual([...fake.files.keys()].sort(), ids.sort());
	assert.ok(!fake.changes().includes('upload'));
});

withBoth('a renamed folder keeps its id', async ({ library, fake, sync }) => {
	await sync();
	const ids = [...fake.folders.keys()];
	fake.put('梗圖/動物/雲端才有.jpg', 'extra');
	library.folders(['F1', '梗圖'], ['F3', '空的'], ['F4', '新的', ['F2', '寵物']]);
	assert.deepEqual(await sync(), []);
	assert.deepEqual(fake.tree(), { '新的/寵物/貓 & 狗#1.jpg': 'cat', '新的/寵物/雲端才有.jpg': 'extra', '梗圖/b.png': 'bbbb' });
	assert.ok(ids.every((id) => fake.folders.has(id)));
	assert.deepEqual(fake.changes().sort(), ['makeFolder', 'moveFolder']);
});

withBoth('a renamed parent and child both move', async ({ library, fake, check, sync }) => {
	await sync();
	const ids = [...fake.folders.keys()].sort();
	library.folders(['F1', '圖', ['F2', '寵物']], ['F3', '空的']);
	assert.deepEqual(await sync(), []);
	assert.deepEqual(fake.tree(), { '圖/寵物/貓 & 狗#1.jpg': 'cat', '圖/b.png': 'bbbb' });
	assert.deepEqual([...fake.folders.keys()].sort(), ids);
	assert.deepEqual([...new Set(fake.changes())], ['moveFolder']);
	assert.equal(hasChanges((await check()).plan), false);
});

withBoth('a folder Eagle still has stays when its files leave', async ({ library, fake, sync }) => {
	await sync();
	library.folders(['F1', '梗圖', ['F2', '動物'], ['F5', '新']], ['F3', '空的']);
	library.add('A1', '貓 & 狗#1.jpg', 'cat', ['F5']);
	assert.deepEqual(await sync(), []);
	assert.deepEqual(Object.keys(fake.tree()).sort(), ['梗圖/新/貓 & 狗#1.jpg', '梗圖/b.png'].sort());
	assert.ok(fake.folderPaths().includes('梗圖/動物'));
});

withBoth('a converted GIF is left alone', async ({ library, fake, check, sync }) => {
	library.add('A3', '跳舞.gif', 'gif', ['F1']);
	library.add('A4', 'both.gif', 'gif2', ['F1']);
	library.add('A5', 'both.webp', 'its own item', ['F1']);
	fake.put('梗圖/跳舞.webp', 'smaller');
	assert.deepEqual(await sync(), []);
	assert.deepEqual(fake.tree(), { ...SYNCED, '梗圖/跳舞.webp': 'smaller', '梗圖/both.gif': 'gif2', '梗圖/both.webp': 'its own item' });
	const { plan } = await check();
	assert.deepEqual([plan.extraFiles, [...plan.converted.keys()]], [[], ['梗圖/跳舞.gif']]);
});

withBoth('equal size alone does not move a file', async ({ fake, sync }) => {
	fake.put('梗圖/other.png', 'BBBB');
	assert.deepEqual(await sync(), []);
	assert.deepEqual(fake.tree(), { ...SYNCED, '梗圖/other.png': 'BBBB' });
});

withBoth('changed content is replaced', async ({ library, fake, sync }) => {
	await sync();
	library.add('A2', 'b.png', 'edited in Eagle', ['F1']);
	assert.deepEqual(await sync(), []);
	assert.deepEqual(fake.tree(), { ...SYNCED, '梗圖/b.png': 'edited in Eagle' });
	assert.deepEqual([...new Set(fake.changes())], ['upload']);
	assert.equal(fake.files.size, 2);
});

withBoth('verifying finds a difference of equal size', async ({ fake, sync }) => {
	fake.put('梗圖/b.png', 'BAD!');
	await sync();
	assert.equal(fake.tree()['梗圖/b.png'], 'BAD!');
	await sync({ verify: true });
	assert.deepEqual(fake.tree(), SYNCED);
});

withBoth('deleted items stay until cleaned up', async ({ library, fake, check, sync }) => {
	fake.put('舊/子/old.jpg', 'old');
	await sync();
	library.add('A2', 'b.png', 'bbbb', ['F1'], { deleted: true });
	assert.deepEqual(await sync(), []);
	assert.deepEqual(Object.keys(fake.tree()).sort(), [...Object.keys(SYNCED), '舊/子/old.jpg'].sort());

	const { plan, cloud } = await check();
	assert.deepEqual(await cleanUp(plan, cloud), []);
	assert.deepEqual(Object.keys(fake.tree()), ['梗圖/動物/貓 & 狗#1.jpg']);
	assert.deepEqual(fake.folderPaths(), ['梗圖', '梗圖/動物', '空的'].sort());
});

withBoth('a damaged upload is reported and repaired by the next sync', async ({ fake, sync }) => {
	fake.corruptUploads = true;
	assert.equal((await sync()).length, 2);
	fake.corruptUploads = false;
	assert.deepEqual(await sync(), []); // the damaged copies have the right size, but are known to be bad
	assert.deepEqual(fake.tree(), SYNCED);
});

withBoth('internal errors are retried and others are not', async ({ fake, check, sync }) => {
	fake.failNext('internal', 'internal');
	assert.deepEqual(await sync(), []);
	assert.deepEqual(fake.tree(), SYNCED);
	fake.failNext('refused');
	await assert.rejects(check(), /simulated/);
	assert.deepEqual(fake.calls, ['list']);
});

withBoth('cancelling stops an upload halfway', async ({ library, fake, check }) => {
	library.add('A9', 'big.mp4', Buffer.alloc(20e6, 'x'), ['F1']);
	const abort = new AbortController();
	const { cloud, checksums, scanned, plan, root } = await check({ signal: abort.signal });
	const onProgress = ({ bytes }) => bytes > 1e6 && abort.abort();
	await assert.rejects(applyPlan(plan, scanned, root, cloud, checksums, { signal: abort.signal, onProgress }), Cancelled);
	assert.ok(!('梗圖/big.mp4' in fake.tree()));
});

withBoth('a busy cloud is given time', async ({ fake, sync }) => {
	fake.failNext(...Array(6).fill('busy'));
	assert.deepEqual(await sync(), []);
	assert.deepEqual(fake.tree(), SYNCED);
}, [FakeGoogleDrive, FakeOneDrive]);

withBoth('an expired token is renewed once for all', async ({ fake, sync }) => {
	const renewed = [];
	const expired = { ...fake.account(), expires: 0 };
	const client = { account: expired, onRenew: () => renewed.push(expired.refreshToken) };
	assert.deepEqual(await sync({ client }), []);
	assert.deepEqual(renewed, [fake.refreshToken]);

	fake.token = 'ended early';
	assert.deepEqual(await sync({ client }), []);
	assert.equal(renewed.length, 2);
	assert.equal(expired.token, fake.token);

	Object.assign(fake, { token: 'gone', revoked: true });
	await assert.rejects(sync({ client }), { loggedOut: true });
}, [FakeGoogleDrive, FakeOneDrive]);

withBoth('an empty file is uploaded', async ({ library, fake, check, sync }) => {
	library.add('A3', 'empty.txt', '', ['F1']);
	assert.deepEqual(await sync(), []);
	assert.deepEqual(fake.tree(), { ...SYNCED, '梗圖/empty.txt': '' });
	assert.equal(hasChanges((await check()).plan), false);
});

withBoth('a lost reply does not make a second file', async ({ fake, sync }) => {
	fake.loseNextReply = true;
	assert.deepEqual(await sync(), []);
	assert.equal(fake.files.size, 2);
	assert.deepEqual(fake.tree(), SYNCED);
}, [FakeGoogleDrive]);

withBoth('files of the same name are told apart and cleaned up', async ({ fake, check, sync }) => {
	await sync();
	const folder = [...fake.files.values()].find((f) => f.name === 'b.png').folder;
	fake.write(folder, 'b.png', Buffer.from('another'), 0, 5000);
	fake.write(folder, 'a/b.png', Buffer.from('slash'), 0, 5001);
	const { plan, cloud } = await check();
	assert.equal(hasChanges(plan), false);
	assert.deepEqual(plan.extraFiles, ['梗圖/a_b.png', '梗圖/b.png (5000)']);
	assert.deepEqual(await cleanUp(plan, cloud), []);
	assert.deepEqual(fake.tree(), SYNCED);
	assert.deepEqual(fake.trash.sort(), ['a/b.png', 'b.png']);
}, [FakeGoogleDrive]);

withBoth('a deleted backup folder is not taken for an empty one', async ({ fake, sync }) => {
	await sync();
	fake.toTrash(ROOT);
	await assert.rejects(sync(), /找不到備份資料夾/);
	assert.deepEqual(fake.changes(), []);
}, [FakeGoogleDrive]);

withBoth('names OneDrive refuses are changed, once and for all', async ({ library, fake, check, sync }) => {
	library.folders(['F1', '梗圖', ['F2', '動物']], ['F3', '空的'], ['F4', 'what?.. '], ['F5', 'con'], ['F6', 'CON']);
	library.add('A3', ' a.jpg', 'space', ['F4']);
	library.add('A4', 'a.jpg', 'plain', ['F4', 'F5']);
	library.add('A5', 'x.jpg', 'x', ['F6']);
	assert.deepEqual(await sync(), []);
	assert.deepEqual(fake.tree(), {
		...SYNCED, 'what___/a.jpg': 'space', 'what___/a (A4).jpg': 'plain', '_con/a.jpg': 'plain', '_con/x.jpg': 'x',
	});
	assert.equal(hasChanges((await check()).plan), false);
}, [FakeOneDrive]);

withBoth('a large file goes in pieces', async ({ library, fake, sync }) => {
	const content = Buffer.from(Array.from({ length: 1e6 }, (_, i) => 97 + (i % 23)));
	library.add('A9', 'big.mp4', content, ['F1']);
	const progress = [];
	assert.deepEqual(await sync({ client: { chunk: 327680 }, onProgress: (p) => progress.push(p) }), []);
	assert.ok(content.equals([...fake.files.values()].find((f) => f.name === 'big.mp4').content));
	assert.equal(progress.at(-1).bytes, 1e6 + 7);
}, [FakeOneDrive]);

withBoth('a folder that is not empty is not deleted', async ({ fake, check, sync }) => {
	await sync();
	const { cloud } = await check();
	const id = fake.folderIn(ROOT, '梗圖');
	await assert.rejects(cloud.deleteFolder(typeof id === 'number' ? String(id) : id));
	assert.deepEqual(fake.tree(), SYNCED);
});

withBoth('folders can be listed and made', async ({ fake, check }) => {
	const { cloud, root } = await check();
	const id = await cloud.makeFolder(root, "it's new");
	assert.equal(await cloud.makeFolder(root, "it's new"), id);
	fake.put('file.txt', 'x');
	assert.deepEqual(await cloud.listFolders(root), [{ id, name: "it's new" }]);
	assert.deepEqual(await cloud.listFolders(id), []);
});
