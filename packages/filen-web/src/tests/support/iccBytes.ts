// A minimal profile: 128-byte header with "acsp" at 36, a one-entry tag table, and an rXYZ XYZType.
export function iccProfile(redX: number): Uint8Array {
	const bytes = new Uint8Array(132 + 12 + 20)
	const view = new DataView(bytes.buffer)

	bytes.set([0x61, 0x63, 0x73, 0x70], 36)
	view.setUint32(128, 1)
	bytes.set([0x72, 0x58, 0x59, 0x5a], 132)
	view.setUint32(136, 144)
	view.setUint32(140, 20)
	bytes.set([0x58, 0x59, 0x5a, 0x20], 144)
	view.setInt32(152, Math.round(redX * 65536))

	return bytes
}
