const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { test } = require('node:test');
const { scan } = require('../js/library');
const { TestLibrary } = require('./helpers');

const withLibrary = (name, body) => test(name, async () => {
	const library = new TestLibrary();
	try {
		await body(library);
	} finally {
		library.remove();
	}
});

withLibrary('files follow the folder tree', async (library) => {
	library.folders(['F1', '梗圖', ['F2', '動物']], ['F3', '照片']);
	library.add('A1', '貓.jpg', 'cat', ['F2']);
	library.add('A2', 'both.png', 'both', ['F1', 'F3']);
	library.add('A3', 'unfiled.jpg', 'x');
	library.add('A4', 'trash.jpg', 'x', ['F1'], { deleted: true });
	library.add('A5', 'orphan.jpg', 'x', ['GONE']);

	const { files, folders, unfiled, trashed, problems } = await scan(library.path);

	assert.deepEqual([...files.keys()].sort(), ['梗圖/both.png', '梗圖/動物/貓.jpg', '照片/both.png'].sort());
	assert.deepEqual([...folders].sort(), ['梗圖', '梗圖/動物', '照片'].sort());
	assert.deepEqual([unfiled, trashed, problems], [2, 1, []]);
	assert.equal(files.get('梗圖/動物/貓.jpg').modified, 1700000000);
});

withLibrary('equal names in a folder stay apart', async (library) => {
	library.folders(['F1', 'a'], ['F2', 'b']);
	library.add('A2', 'Cat.jpg', 'newer', ['F1']);
	library.add('A1', 'cat.jpg', 'older', ['F1']);
	library.add('A3', 'cat.jpg', 'elsewhere', ['F2']);

	const { files } = await scan(library.path);

	assert.deepEqual(Object.fromEntries([...files].map(([p, item]) => [p, item.id])),
		{ 'a/cat.jpg': 'A1', 'a/Cat (A2).jpg': 'A2', 'b/cat.jpg': 'A3' });
});

withLibrary('slashes in a folder name do not nest', async (library) => {
	library.folders(['F1', '2024/05']);
	library.add('A1', 'x.jpg', 'x', ['F1']);
	assert.deepEqual([...(await scan(library.path)).files.keys()], ['2024_05/x.jpg']);
});

withLibrary('unreadable items are reported', async (library) => {
	library.folders(['F1', 'a']);
	fs.mkdirSync(library.item('EMPTY'));
	fs.unlinkSync(path.join(library.add('A1', 'x.jpg', 'x', ['F1']), 'x.jpg'));
	fs.writeFileSync(path.join(library.add('A2', 'y.jpg', 'y', ['F1']), 'metadata.json'), '{');
	fs.unlinkSync(path.join(library.add('A3', 'z.jpg', 'z', ['F1']), 'metadata.json'));

	const { files, problems } = await scan(library.path);

	assert.equal(files.size, 0);
	assert.deepEqual(problems.map((p) => p.split('：')[0]).sort(), ['A2.info', 'A3.info', 'x.jpg']);
});
