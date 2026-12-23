/** What the clouds share: one HTTP request, and trying it again. */

const fs = require('fs');
const http = require('http');
const https = require('https');
// In a plugin window the global of this name is the browser's, which http does not take.
const { URL } = require('url');
const { Cancelled } = require('../parallel');

const ATTEMPTS = 4;
const ATTEMPTS_WHEN_BUSY = 7; // a minute in all, as Google and Microsoft ask for

const options = { keepAlive: true, maxSockets: 12 };
const agents = { 'http:': new http.Agent(options), 'https:': new https.Agent(options) };

/**
 * code        the service's own
 * temporary   trying again can help
 * busy        the service asks to slow down; retryAfter is in seconds
 * loggedOut   only a new login helps
 */
class CloudError extends Error {
	constructor(message, details = {}) {
		super(message);
		Object.assign(this, details);
	}
}

/**
 * One request, without retries. Errors never carry the URL, which can hold a token.
 * @param {{ path: string, start: number, size: number }} [file] sent as the body
 * @returns {Promise<{ status: number, headers: object, text: string, json: object | null }>} whatever the status
 */
function send(service, method, address, { headers = {}, body = '', file, onBytes = () => {}, signal, timeout } = {}) {
	return new Promise((resolve, reject) => {
		const url = new URL(address);
		const { request } = url.protocol === 'http:' ? http : https;
		const length = file ? file.size : Buffer.byteLength(body);
		const req = request(url, { method, headers: { ...headers, 'Content-Length': length }, agent: agents[url.protocol] });
		const stream = file?.size && fs.createReadStream(file.path, {
			start: file.start, end: file.start + file.size - 1, highWaterMark: 1 << 18,
		});

		const cancel = () => fail(new Cancelled());
		const finish = () => signal?.removeEventListener('abort', cancel);
		const fail = (error) => {
			finish();
			reject(error);
			stream && stream.destroy();
			req.destroy();
		};
		const failTemporarily = (message) => fail(new CloudError(message, { temporary: true }));
		const broken = (what) => (error) => failTemporarily(`${what}（${error.code || error.message}）`);

		if (signal?.aborted) return cancel();
		signal?.addEventListener('abort', cancel);
		// A cloud can take a while to answer after a large upload.
		req.setTimeout(timeout || (file ? 600000 : 120000), () => failTemporarily(`${service} 沒有回應`));
		req.on('error', broken('連線失敗'));
		req.on('response', (response) => {
			const chunks = [];
			response.on('data', (chunk) => chunks.push(chunk));
			response.on('error', broken('連線中斷'));
			response.on('end', () => {
				finish();
				const text = Buffer.concat(chunks).toString();
				resolve({ status: response.statusCode, headers: response.headers, text, json: parse(text) });
			});
		});

		if (!stream) return req.end(body);
		stream.on('data', (chunk) => onBytes(chunk.length));
		stream.on('error', fail);
		stream.pipe(req);
	});
}

function parse(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** Runs attempt(onBytes) until it succeeds or trying again is pointless. */
async function withRetries(attempt, { signal, retryDelay = 1000, onBytes = () => {} } = {}) {
	for (let tries = 1; ; tries++) {
		let sent = 0;
		try {
			return await attempt((bytes) => {
				sent += bytes;
				onBytes(bytes);
			});
		} catch (error) {
			onBytes(-sent);
			if (!error.temporary || tries >= (error.busy ? ATTEMPTS_WHEN_BUSY : ATTEMPTS)) throw error;
			await pause(Math.max((error.retryAfter || 0) * 1000, retryDelay * 2 ** (tries - 1)), signal);
		}
	}
}

function pause(milliseconds, signal) {
	return new Promise((resolve, reject) => {
		const stop = () => {
			clearTimeout(timer);
			reject(new Cancelled());
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', stop);
			resolve();
		}, milliseconds);
		if (signal?.aborted) stop();
		else signal?.addEventListener('abort', stop, { once: true });
	});
}

module.exports = { CloudError, send, withRetries, pause };
