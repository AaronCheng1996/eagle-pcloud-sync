const fs = require('fs');

/** Checksums of both sides, of the kind the cloud uses, remembered until the file changes. */
class Checksums {
	/** @param cacheFile one per cloud, can be deleted safely */
	constructor(cacheFile, cloud) {
		this.cacheFile = cacheFile;
		this.cloud = cloud;
		try {
			this.known = new Map(Object.entries(JSON.parse(fs.readFileSync(cacheFile, 'utf8'))));
		} catch {
			this.known = new Map();
		}
	}

	ofItem(item) {
		return this.remember(itemKey(item), () => this.read(item.file));
	}

	async ofCloud(file) {
		return file.checksum || this.remember(cloudKey(file), () => this.cloud.checksum(file.id));
	}

	knowsItem(item) {
		return Boolean(this.recall(itemKey(item)));
	}

	knowsCloud(file) {
		return Boolean(file.checksum || this.recall(cloudKey(file)));
	}

	/** Answers from memory only: false also when a checksum was never taken. */
	knownToDiffer(item, file) {
		const ours = this.recall(itemKey(item));
		const theirs = file.checksum || this.recall(cloudKey(file));
		return Boolean(ours && theirs && ours !== theirs);
	}

	recall({ key, stamp }) {
		const [knownStamp, value] = this.known.get(key) || [];
		return knownStamp === stamp ? value : null;
	}

	async remember(id, compute) {
		const known = this.recall(id);
		if (known) return known;
		const value = await compute();
		this.known.set(id.key, [id.stamp, value]);
		return value;
	}

	async read(file) {
		const hash = this.cloud.createHash();
		for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 18 })) hash.update(chunk);
		return hash.digest('hex');
	}

	save() {
		fs.writeFileSync(`${this.cacheFile}.tmp`, JSON.stringify(Object.fromEntries(this.known)));
		fs.renameSync(`${this.cacheFile}.tmp`, this.cacheFile);
	}
}

const itemKey = (item) => ({ key: `eagle:${item.id}`, stamp: `${item.size}-${item.mtimeMs}` });
const cloudKey = (file) => ({ key: `cloud:${file.id}`, stamp: String(file.stamp) });

module.exports = { Checksums };
