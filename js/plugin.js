/** The window: login, choosing the cloud folder, and the sync itself. */

const path = require('path');

const LISTED = 500; // paths shown per section

const $ = (selector) => document.querySelector(selector);

let modules; // the plugin's own files
let settings;
let directory; // for the settings and what is remembered
let libraryPath; // of the library open in Eagle
let shown = false;

const state = {
	busy: null, // 'login', 'check', 'sync' or 'clean' while one runs
	abort: null, // ends what runs
	error: '',
	loginView: null, // 'clouds', 'pcloud' or 'token' when chosen, otherwise the first one
	browserLogin: null, // the cloud whose login page is open in the browser
	code: null, // while a login waits for one: { email, sentBy, wrong, checking, submit }
	progress: null,
	checked: null, // { plan, library, target } of the last check, until something changes
	failures: [], // of the last sync or cleanup
	picker: null, // while choosing a folder: { trail: [{ id, name }], folders }
};

eagle.onPluginCreate(async (plugin) => {
	const load = (file) => require(path.join(plugin.path, 'js', file));
	modules = {
		...load('config.js'), ...load('parallel.js'), ...load('library.js'), ...load('clouds/pcloud.js'),
		...load('clouds/index.js'),
		...load('plan.js'), ...load('checksums.js'), ...load('sync.js'), ...load('settings.js'),
	};
	directory = path.join(await eagle.app.getPath('appData'), 'eagle-pcloud-sync');
	settings = new modules.Settings(directory);
	libraryPath = libraryPath || eagle.library.path;
	applyTheme();
	connectButtons();
	render();
	if (shown) refresh();
});

// On Ctrl+V Eagle pastes into a plugin window itself, on top of what the browser does, so
// everything would be entered twice (seen in Eagle 4). No one pastes twice this fast.
let lastPaste = -Infinity;
window.addEventListener('paste', (event) => {
	if (event.timeStamp - lastPaste < 100) event.preventDefault();
	else lastPaste = event.timeStamp;
}, true);

// Eagle also "runs" a service plugin when Eagle itself starts, so only being shown counts.
eagle.onPluginShow(() => {
	shown = true; // possibly before onPluginCreate is through
	refresh();
});
eagle.onPluginHide(() => {
	shown = false;
});
eagle.onThemeChanged(() => applyTheme());
eagle.onLibraryChanged((newPath) => {
	libraryPath = newPath;
	if (!settings) return;
	state.picker = null;
	// A sync in progress belongs to the previous library and runs to its end.
	if (state.busy === 'check') state.abort.abort();
	else if (!state.busy) state.checked = null;
	render();
	if (shown) refresh();
});

function applyTheme() {
	const theme = (eagle.app.theme || '').toLowerCase();
	const known = ['light', 'lightgray', 'gray', 'dark', 'blue', 'purple'].includes(theme);
	document.documentElement.dataset.theme = known ? theme : eagle.app.isDarkColors() ? 'gray' : 'light';
}

const target = () => settings?.ownTargets[libraryPath];
const cloudInUse = () => modules.CLOUDS[settings.account.cloud];
const connect = (signal) => modules.connect(settings.account, { signal, onRenew: () => settings.save() });
const checksumsFor = (cloud) => new modules.Checksums(path.join(directory, `checksums-${settings.account.cloud}.json`), cloud);

/** Opens what the plugin needs next: the folder picker or a check for changes. */
function refresh() {
	if (!settings?.account || state.busy) return;
	if (!target()) {
		if (!state.picker) openPicker();
	} else if (!state.picker) {
		check();
	}
}

/** Runs one task at a time and shows how it goes. */
async function run(kind, task) {
	if (state.busy) return;
	Object.assign(state, { busy: kind, abort: new AbortController(), error: '', progress: null });
	render();
	try {
		await task(state.abort.signal);
	} catch (error) {
		if (!(error instanceof modules.Cancelled)) {
			console.error(error);
			state.error = error.message + (error.loggedOut && settings.account ? '（請登出後重新登入）' : '');
		}
	}
	Object.assign(state, { busy: null, abort: null, browserLogin: null, code: null, progress: null });
	render();
}

const onProgress = (progress) => {
	state.progress = progress;
	renderSoon();
};

// --- login -----------------------------------------------------------------------

/** Only pCloud can be used without a Client ID. */
const offered = (cloud) => !modules.CLOUDS[cloud].service || Boolean(modules.CLOUDS[cloud].service.clientId);
const firstLoginView = () => (Object.keys(modules.CLOUDS).filter(offered).length > 1 ? 'clouds' : 'pcloud');

const showLogin = (loginView) => {
	Object.assign(state, { loginView, error: '' });
	render();
	$(`#login [data-view="${loginView}"] input`)?.focus();
};

async function login(method) {
	await run('login', async (signal) => {
		settings.account = await method(signal);
		settings.save();
		state.loginView = null;
		resetSecrets();
	});
	refresh();
}

function loginInBrowser(cloud, method) {
	return login((signal) => {
		state.browserLogin = cloud;
		render();
		return method((page) => eagle.shell.openExternal(page), signal);
	});
}

function chooseCloud(cloud) {
	if (cloud === 'pcloud') return showLogin('pcloud');
	return loginInBrowser(cloud, (openPage, signal) => modules.loginTo(cloud, openPage, { signal }));
}

function resetSecrets() {
	document.querySelectorAll('#login form').forEach((form) => form.reset());
	document.querySelectorAll('.secret').forEach((field) => reveal(field, false));
}

function reveal(field, shown) {
	field.querySelector('input').type = shown ? 'text' : 'password';
	field.querySelector('button').textContent = shown ? '隱藏' : '顯示';
}

/** Shows the code form; cancelling there ends the login. */
function askCode(email, { sentBy, wrong }, signal) {
	return new Promise((resolve, reject) => {
		signal.addEventListener('abort', () => reject(new modules.Cancelled()), { once: true });
		state.code = { email, sentBy, wrong, checking: false, submit: resolve };
		render();
		$('#code-form').reset();
		$('#code-form input').focus();
	});
}

function submitCode(code) {
	state.code.checking = true;
	render();
	state.code.submit(code);
}

async function logout() {
	const cloud = connect();
	settings.account = null;
	settings.save();
	Object.assign(state, { checked: null, picker: null, failures: [], error: '' });
	render();
	await cloud.logout().catch(() => {}); // the token is forgotten here either way
}

// --- choosing the cloud folder ---------------------------------------------------

function openPicker() {
	const { rootId, name } = cloudInUse();
	state.picker = { trail: [{ id: rootId, name }], folders: [] };
	return listFolders();
}

function listFolders() {
	return run('list', async (signal) => {
		const { picker } = state;
		const folders = await connect(signal).listFolders(picker.trail.at(-1).id);
		picker.folders = folders.sort((a, b) => a.name.localeCompare(b.name));
	});
}

async function createFolder(name) {
	await run('list', async (signal) => {
		const id = await connect(signal).makeFolder(state.picker.trail.at(-1).id, name);
		state.picker.trail.push({ id, name });
		state.picker.folders = [];
	});
	if (!state.error) await listFolders();
}

function useFolder() {
	const { trail } = state.picker;
	const chosen = { id: trail.at(-1).id, path: trail.slice(1).map((folder) => folder.name).join('/') };
	const other = settings.conflictingLibrary(libraryPath, chosen);
	if (other) {
		state.error = `這個資料夾和「${libraryName(other)}」的備份位置重疊，清理時會互相刪除，請選別的資料夾。`;
		return render();
	}
	settings.setTarget(libraryPath, chosen);
	settings.save();
	Object.assign(state, { picker: null, checked: null, failures: [], error: '' });
	render();
	refresh();
}

// --- syncing ---------------------------------------------------------------------

async function check({ verify = false } = {}) {
	const checking = libraryPath;
	await run('check', async (signal) => {
		state.checked = null;
		const { id, path: targetPath } = target();
		const cloud = connect(signal);
		const checksums = checksumsFor(cloud);
		const { cleanName } = cloudInUse();
		const [library, tree] = await Promise.all([modules.scan(checking, { cleanName }), cloud.listTree(id)]);
		if (!library.files.size) throw new Error('Eagle 裡沒有讀到任何已分類的圖片，所以不同步。');
		try {
			const plan = await modules.makePlan(library, tree, checksums, {
				verify, signal, onProgress: (done, total) => onProgress({ step: '比對內容', done, total }),
			});
			state.checked = { plan, library, target: { id, path: targetPath } };
		} finally {
			checksums.save();
		}
	});
	// The library was switched meanwhile.
	if (checking !== libraryPath) {
		state.checked = null;
		refresh();
	}
}

async function sync() {
	const { plan, library, target: { id } } = state.checked;
	const syncing = libraryPath;
	let finished = false;
	await run('sync', async (signal) => {
		state.failures = [];
		const cloud = connect(signal);
		const checksums = checksumsFor(cloud);
		try {
			state.failures = await modules.applyPlan(plan, library, id, cloud, checksums, { signal, onProgress });
			finished = true;
		} finally {
			state.checked = null; // the cloud is no longer what the plan was made for
			checksums.save();
		}
	});
	if (finished) {
		const { length } = state.failures;
		notify(length ? `同步完成，但有 ${length} 個項目失敗` : '同步完成', libraryName(syncing));
	}
	await recheck();
}

async function clean() {
	const { plan, target: { path: targetPath } } = state.checked;
	const { name, cleanUpNote } = cloudInUse();
	const { response } = await eagle.dialog.showMessageBox({
		type: 'warning',
		title: '清理雲端',
		message: `從 ${name} 刪除 ${describeExtras(plan)}？`,
		detail: `這些在「${targetPath}」裡，但 Eagle 已經沒有。你可以先取消，展開清單確認。${
			cleanUpNote && plan.extraFolders.length ? `\n\n${cleanUpNote}` : ''}`,
		buttons: ['取消', '刪除'], // Esc answers with the first one
	});
	if (response !== 1 || state.busy || state.checked?.plan !== plan) return;
	await run('clean', async (signal) => {
		state.failures = [];
		try {
			state.failures = await modules.cleanUp(plan, connect(signal), { signal, onProgress });
		} finally {
			state.checked = null;
		}
	});
	await recheck();
}

/** Shows where things stand after a change, keeping an error it ended with. */
async function recheck() {
	const { error } = state;
	if (!settings.account || !target()) return refresh();
	await check();
	state.error = error || state.error;
	render();
}

const notify = (title, body) => eagle.notification.show({ title, body, mute: true, duration: 5000 });

// --- drawing ---------------------------------------------------------------------

function connectButtons() {
	const { loginWithBrowser, loginWithPassword, loginWithToken, PCLOUD_CLIENT_ID } = modules;
	const onSubmit = (selector, action) => $(selector).addEventListener('submit', (event) => {
		event.preventDefault();
		action(Object.fromEntries(new FormData(event.target)), event.target);
	});
	const onClick = (selector, action) => document.querySelectorAll(selector)
		.forEach((button) => button.addEventListener('click', () => action(button)));

	document.querySelectorAll('[data-cloud]').forEach((button) => {
		button.hidden = !offered(button.dataset.cloud);
	});
	onClick('[data-cloud]', (button) => chooseCloud(button.dataset.cloud));
	onClick('#login-back', () => showLogin(state.loginView === 'token' ? 'pcloud' : firstLoginView()));
	onClick('#use-token', () => showLogin('token'));
	onClick('.reveal', (button) => reveal(button.parentNode, button.textContent === '顯示'));
	onClick('.login-cancel, #cancel', () => state.abort?.abort());

	const pcloud = async (account) => ({ cloud: 'pcloud', ...await account });
	$('#browser-login').hidden = !PCLOUD_CLIENT_ID;
	onClick('#browser-login', () => loginInBrowser('pcloud', (openPage, signal) => pcloud(
		loginWithBrowser(PCLOUD_CLIENT_ID, openPage, { signal }),
	)));
	onSubmit('#password-login', ({ email, password }) => login((signal) => pcloud(loginWithPassword(
		email.trim(), password, (request) => askCode(email.trim(), request, signal), { signal },
	))));
	onSubmit('#token-login', ({ token }) => login(() => pcloud(loginWithToken(token.trim()))));
	onSubmit('#code-form', ({ code }) => submitCode(code.replace(/\s/g, '')));

	onSubmit('#folder-new', ({ name }, form) => {
		form.reset();
		createFolder(name.trim());
	});
	onClick('#folder-use', useFolder);
	onClick('#folder-cancel', () => {
		state.picker = null;
		state.error = '';
		render();
		refresh();
	});
	onClick('#folder-change', openPicker);
	onClick('.logout', logout);

	onClick('#start', sync);
	onClick('#check', () => check());
	onClick('#verify', () => check({ verify: true }));
	onClick('#clean', clean);
}

let renderQueued = false;
function renderSoon() {
	if (renderQueued) return;
	renderQueued = true;
	requestAnimationFrame(() => {
		renderQueued = false;
		renderProgress();
	});
}

function render() {
	const { busy, error, picker } = state;
	const view = !settings.account ? 'login' : picker || !target() ? 'folder' : 'sync';
	for (const id of ['login', 'folder', 'sync']) $(`#${id}`).hidden = id !== view;
	document.querySelectorAll('.error').forEach((node) => {
		node.hidden = !error;
		node.textContent = error;
	});
	document.querySelectorAll('.library-name').forEach((node) => {
		node.textContent = libraryName(libraryPath);
	});
	document.querySelectorAll('.logout, #folder-change').forEach((button) => {
		button.disabled = Boolean(busy);
	});
	if (view === 'login') renderLogin();
	if (view === 'folder' && picker) renderPicker();
	if (view === 'sync') renderSync();
}

function renderLogin() {
	const { busy, code, browserLogin } = state;
	const loginView = state.loginView || firstLoginView();
	const view = code ? 'code' : browserLogin ? 'waiting' : loginView;
	document.querySelectorAll('#login [data-view]').forEach((section) => {
		section.hidden = section.dataset.view !== view;
	});
	$('#login-back').hidden = !['pcloud', 'token'].includes(view) || view === firstLoginView() || Boolean(busy);
	const [cloud, title, text] = {
		clouds: ['backup', '備份 Eagle 圖庫', '選擇要備份到哪個雲端'],
		pcloud: ['pcloud', '登入 pCloud', ''],
		token: ['pcloud', '使用 access token', '貼上 pCloud 的 OAuth access token'],
		code: ['pcloud', '輸入驗證碼', code && codeText(code)],
		waiting: [browserLogin, '在瀏覽器登入', `請在剛才開啟的網頁登入 ${modules.CLOUDS[browserLogin]?.name} 並同意授權，完成後這裡會自動繼續。`],
	}[view];
	$('#login-logo').src = `img/${cloud}.svg`;
	$('#login-title').textContent = title;
	$('#login-text').textContent = text;

	document.querySelectorAll('#login section:not([data-view="code"]):not([data-view="waiting"]) button').forEach((button) => {
		button.disabled = Boolean(busy);
	});
	const working = busy === 'login' && (!code || code.checking);
	document.querySelectorAll('#login form .primary').forEach((button) => button.setAttribute('aria-busy', working));
	$('#code-form .primary').disabled = working;
	$('#code-wrong').hidden = !code?.wrong || code.checking;
	$('#code-missing').hidden = code?.sentBy !== 'email';
}

const codeText = ({ email, sentBy }) => ({
	email: `pCloud 寄了一封驗證信到 ${email}，請輸入信裡的驗證碼。`,
	sms: 'pCloud 用簡訊把驗證碼傳到你的手機了。',
	app: '這個帳號開啟了兩步驟驗證，請輸入驗證器 app 上的驗證碼。',
}[sentBy]);

function renderPicker() {
	const { trail, folders } = state.picker;
	const busy = Boolean(state.busy);
	const goTo = (depth) => () => {
		state.picker.trail = trail.slice(0, depth);
		listFolders();
	};
	$('#folder-path').replaceChildren(...trail.flatMap((folder, i) => [
		i ? ' / ' : '',
		i === trail.length - 1 ? element('strong', {}, folder.name)
			: element('button', { className: 'link', disabled: busy, onclick: goTo(i + 1) }, folder.name),
	]));
	const rows = folders.map((folder) => element('li', {}, element('button', {
		disabled: busy,
		onclick: () => {
			trail.push(folder);
			listFolders();
		},
	}, folder.name)));
	const { folderNote = '' } = cloudInUse();
	$('#folder-note').hidden = !folderNote;
	$('#folder-note').textContent = folderNote;
	const hint = busy ? '讀取中…' : '這裡沒有子資料夾';
	$('#folder-list').replaceChildren(...(rows.length && !busy ? rows : [element('p', { className: 'hint' }, hint)]));
	$('#folder-new button').disabled = busy;
	$('#folder-use').disabled = busy || trail.length === 1;
	$('#folder-cancel').hidden = !target();
}

function renderSync() {
	const { busy, checked, failures } = state;
	const plan = checked?.plan;
	const problems = checked?.library.problems || [];
	const changes = plan && modules.hasChanges(plan);
	const extras = plan ? plan.extraFiles.length + plan.extraFolders.length : 0;

	$('#target-logo').src = `img/${settings.account.cloud}.svg`;
	$('#target').textContent = `${cloudInUse().name}/${target().path}`;
	$('#account').textContent = settings.account.email;
	$('#status').textContent = statusText(busy, plan, changes);
	renderProgress();
	$('#problems').replaceChildren(
		...section('上次執行失敗的項目', failures),
		...section('Eagle 讀取失敗的項目（讀到之前不能清理雲端）', problems),
	);
	$('#plan').replaceChildren(...(plan ? planSections(plan, checked.library) : []));

	$('#start').hidden = $('#check').hidden = $('#verify').hidden = Boolean(busy);
	$('#start').disabled = !changes;
	$('#cancel').hidden = !busy;
	$('#clean').hidden = Boolean(busy) || !extras;
	if (plan) $('#clean').textContent = `清理雲端 ${extras} 個項目…`;
	// Cleaning up needs a complete picture: an item that could not be read looks deleted.
	$('#clean').disabled = changes || problems.length > 0;
	$('#clean').title = changes ? '同步完成後才能清理' : '';
}

function statusText(busy, plan, changes) {
	if (busy === 'check') return '檢查變更中…';
	if (busy === 'sync') return '同步中…';
	if (busy === 'clean') return '清理雲端中…';
	if (!plan) return '尚未檢查';
	if (!changes) return `已是最新，共 ${(plan.unchanged + plan.converted.size).toLocaleString()} 個檔案`;
	return '有變更可以同步';
}

function renderProgress() {
	const { busy, progress } = state;
	$('#progress').hidden = !busy;
	if (!busy) return;
	const bar = $('#progress progress');
	const text = $('#progress p');
	if (!progress) {
		bar.removeAttribute('value');
		text.textContent = '';
		return;
	}
	const { step, done, total, bytes, totalBytes } = progress;
	bar.max = totalBytes || total;
	bar.value = totalBytes ? bytes : done;
	text.textContent = `${step} ${done.toLocaleString()} / ${total.toLocaleString()}`
		+ (totalBytes ? `（${size(bytes)} / ${size(totalBytes)}）` : '');
}

function planSections(plan, library) {
	const bytes = (paths) => paths.reduce((sum, file) => sum + library.files.get(file).size, 0);
	const arrows = (moves) => [...moves].map(([from, to]) => `${from} → ${to}`);
	return [
		...section('上傳', plan.uploads, size(bytes(plan.uploads))),
		...section('更新內容', plan.replacements, size(bytes(plan.replacements))),
		...section('搬移資料夾', arrows(plan.folderMoves)),
		...section('搬移或改名', arrows(plan.moves)),
		...section('新增資料夾', plan.newFolders),
		...section('Eagle 沒有的檔案', plan.extraFiles, '同步時保留'),
		...section('Eagle 沒有的資料夾', plan.extraFolders, '同步時保留'),
		...section('GIF 在雲端是 WebP 或 MP4', [...plan.converted.values()], '保留不動'),
	];
}

function section(title, lines, note = '') {
	if (!lines.length) return [];
	const more = lines.length > LISTED ? [element('li', {}, `…另外 ${lines.length - LISTED} 個`)] : [];
	return [element('details', {},
		element('summary', {}, element('span', {}, title), element('span', { className: 'hint' }, note),
			element('span', { className: 'count' }, lines.length.toLocaleString())),
		element('ul', {}, ...lines.slice(0, LISTED).map((line) => element('li', {}, line)), ...more))];
}

function element(tag, properties, ...children) {
	const node = Object.assign(document.createElement(tag), properties);
	node.append(...children);
	return node;
}

function describeExtras({ extraFiles, extraFolders }) {
	return [extraFiles.length && `${extraFiles.length} 個檔案`, extraFolders.length && `${extraFolders.length} 個資料夾`]
		.filter(Boolean).join('、');
}

const libraryName = (directory) => path.basename(directory, '.library');
const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`);
