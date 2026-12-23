/**
 * How the plugin introduces itself to each cloud. The plugin's author registers it once and
 * these go along with the plugin; README.md tells how. Without its ID a cloud is not offered,
 * except for pCloud, which then only lacks the login in the browser.
 *
 * None of these is secret: anyone can read them from an installed plugin. Google issues a
 * "client secret" to desktop apps too and wants it sent, but does not treat it as one.
 */
module.exports = {
	PCLOUD_CLIENT_ID: '',

	GOOGLE_CLIENT_ID: '',
	GOOGLE_CLIENT_SECRET: '',

	ONEDRIVE_CLIENT_ID: '',
};
