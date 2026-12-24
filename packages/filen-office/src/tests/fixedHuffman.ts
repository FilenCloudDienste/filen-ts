// One final fixed-Huffman deflate block (RFC 1951 §3.2.6) of literals only, as encoders without a stored-block
// fallback write incompressible data: about 1/16 larger than `data`.
export function fixedHuffman(data: Uint8Array): Uint8Array {
	const out = new Uint8Array(Math.ceil((data.length * 9) / 8) + 4)
	let length = 0
	let bits = 0
	let count = 0
	const put = (value: number, width: number): void => {
		bits |= value << count
		count += width

		while (count >= 8) {
			out[length++] = bits & 0xff
			bits >>>= 8
			count -= 8
		}
	}
	// Huffman codes go most significant bit first.
	const code = (value: number, width: number): void => {
		for (let bit = width - 1; bit >= 0; bit--) put((value >>> bit) & 1, 1)
	}

	put(1, 1)
	put(1, 2)

	for (const byte of data) {
		if (byte < 144) code(0x30 + byte, 8)
		else code(0x190 + byte - 144, 9)
	}

	code(0, 7)

	if (count > 0) out[length++] = bits & 0xff

	return out.subarray(0, length)
}
