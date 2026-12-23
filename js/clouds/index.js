/**
 * The clouds to choose from. A client offers, for ids of its own kind:
 *   listTree(folderId)        { files: Map<path, CloudFile>, folders: Map<path, id> }
 *   listFolders(folderId)     [{ id, name }]
 *   makeFolder(parentId, name)   the id, also of one that is already there
 *   upload(folderId, name, item, { onBytes, replaces })   the CloudFile; replaces is the id of an outdated one
 *   move(fileId, folderId, name), moveFolder(folderId, parentId, name)   to a free place, keeping the id
 *   deleteFile(fileId), deleteFolder(folderId)   the latter only when empty
 *   createHash(), checksum(fileId)   the cloud's kind of checksum
 *   logout()
 *
 * @typedef {{ id, size: number, stamp, checksum?: string }} CloudFile
 *   stamp changes when the content does; checksum is there when listing gives it for free
 */

const google = require('./google-drive');
const onedrive = require('./onedrive');
const pcloud = require('./pcloud');
const { loginInBrowser } = require('./oauth');

const CLOUDS = {
	pcloud: { name: 'pCloud', Client: pcloud.PCloud, rootId: 0 },
	google: {
		name: 'Google Drive',
		Client: google.GoogleDrive,
		rootId: 'root',
		service: google.SERVICE,
		// Google hides from the plugin whatever it did not make itself.
		folderNote: 'Google Drive 只讓插件看到它自己建立的資料夾，第一次使用請在下面新增一個。',
		cleanUpNote: '你手動放進這些資料夾的檔案，插件看不到，會跟著資料夾一起移到垃圾桶。30 天內可以還原。',
	},
	onedrive: {
		name: 'OneDrive', Client: onedrive.OneDrive, rootId: 'root', service: onedrive.SERVICE, cleanName: onedrive.cleanName,
	},
};

/** For the clouds with a service, which have no other login. */
async function loginTo(cloud, openPage, options) {
	return { cloud, ...await loginInBrowser(CLOUDS[cloud].service, openPage, options) };
}

const connect = (account, options) => new CLOUDS[account.cloud].Client(account, options);

module.exports = { CLOUDS, connect, loginTo };
