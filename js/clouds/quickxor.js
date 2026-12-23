/**
 * QuickXorHash, the only checksum OneDrive has for every account.
 * https://learn.microsoft.com/onedrive/developer/code-snippets/quickxorhash
 *
 * Byte i is XORed into a 160-bit ring at bit 11 * i. After 160 bytes the positions repeat,
 * so bytes 160 apart can be combined first and shifted into place once, at the end.
 */

const BITS = 160;
const SHIFT = 11;

class QuickXorHash {
	constructor() {
		this.sums = new Uint8Array(BITS);
		this.length = 0;
	}

	update(chunk) {
		const { sums } = this;
		let at = this.length % BITS;
		for (let i = 0; i < chunk.length; i++) {
			sums[at] ^= chunk[i];
			if (++at === BITS) at = 0;
		}
		this.length += chunk.length;
		return this;
	}

	/** In base64, as OneDrive gives it. */
	digest() {
		const ring = Buffer.alloc(BITS / 8);
		this.sums.forEach((byte, i) => {
			const bit = (i * SHIFT) % BITS;
			const shifted = byte << (bit % 8);
			ring[bit >> 3] ^= shifted & 0xff;
			ring[((bit >> 3) + 1) % ring.length] ^= shifted >> 8;
		});
		const length = Buffer.alloc(8);
		length.writeBigUInt64LE(BigInt(this.length));
		length.forEach((byte, i) => {
			ring[ring.length - 8 + i] ^= byte;
		});
		return ring.toString('base64');
	}
}

module.exports = { QuickXorHash };
