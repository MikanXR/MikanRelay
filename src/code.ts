// A lobby's code: its 40-bit id as 8 characters of Crockford base32.

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export const CODE_LENGTH = 8;

const CODE_BITS = 5n * BigInt(CODE_LENGTH);

export function encodeCode(id: bigint): string {
	let text = "";

	for (let index = CODE_LENGTH - 1; index >= 0; index--) {
		text += ALPHABET[Number((id >> (5n * BigInt(index))) & 31n)];
	}

	return text;
}

// The canonical code for what a user typed, or null when it is not a code.
export function normalizeCode(text: string): string | null {
	const canonical = text.toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1");

	if (canonical.length !== CODE_LENGTH) {
		return null;
	}

	for (const character of canonical) {
		if (!ALPHABET.includes(character)) {
			return null;
		}
	}

	return canonical;
}

// The id a canonical code spells.
export function decodeCode(code: string): bigint {
	let id = 0n;

	for (const character of code) {
		id = (id << 5n) | BigInt(ALPHABET.indexOf(character));
	}

	return id;
}

export function randomCode(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	const value = new DataView(bytes.buffer).getBigUint64(0, true);

	return encodeCode(value & ((1n << CODE_BITS) - 1n));
}
