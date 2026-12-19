// An sRGB (IEC 61966-2.1) display profile in ICC.1:2001-04 (version 2.1) form, as a PDF/A output intent's
// DestOutputProfile needs (ISO 19005-2): matrix/TRC with the Bradford-adapted D50 primaries, the D65
// media white point and the sRGB transfer curve sampled at 1024 points. Built once, about 2.6 KB.

const CURVE_POINTS = 1024
const DESCRIPTION = "sRGB IEC61966-2.1"
const COPYRIGHT = "No copyright, use freely"

let cached: Uint8Array | undefined

function s15Fixed16(value: number): number {
	return Math.round(value * 65536) | 0
}

// sRGB's electro-optical transfer function.
function srgbToLinear(value: number): number {
	return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

function ascii(view: DataView, at: number, text: string): void {
	for (let k = 0; k < text.length; k++) view.setUint8(at + k, text.charCodeAt(k) & 0x7f)
}

function align4(size: number): number {
	return (size + 3) & ~3
}

interface Tag {
	readonly signature: string
	readonly size: number
	readonly write: (view: DataView, at: number) => void
}

function xyzTag(signature: string, x: number, y: number, z: number): Tag {
	return {
		signature,
		size: 20,
		write: (view, at) => {
			ascii(view, at, "XYZ ")
			view.setInt32(at + 8, s15Fixed16(x))
			view.setInt32(at + 12, s15Fixed16(y))
			view.setInt32(at + 16, s15Fixed16(z))
		}
	}
}

// textDescriptionType: the ASCII description with empty Unicode and ScriptCode parts.
function descriptionTag(text: string): Tag {
	return {
		signature: "desc",
		size: 12 + text.length + 1 + 4 + 4 + 2 + 1 + 67,
		write: (view, at) => {
			ascii(view, at, "desc")
			view.setUint32(at + 8, text.length + 1)
			ascii(view, at + 12, text)
		}
	}
}

function textTag(signature: string, text: string): Tag {
	return {
		signature,
		size: 8 + text.length + 1,
		write: (view, at) => {
			ascii(view, at, "text")
			ascii(view, at + 8, text)
		}
	}
}

export function srgbProfile(): Uint8Array {
	if (cached !== undefined) return cached

	const curve: Tag = {
		signature: "rTRC",
		size: 12 + CURVE_POINTS * 2,
		write: (view, at) => {
			ascii(view, at, "curv")
			view.setUint32(at + 8, CURVE_POINTS)

			for (let k = 0; k < CURVE_POINTS; k++) view.setUint16(at + 12 + k * 2, Math.round(srgbToLinear(k / (CURVE_POINTS - 1)) * 65535))
		}
	}
	const tags: Tag[] = [
		descriptionTag(DESCRIPTION),
		textTag("cprt", COPYRIGHT),
		xyzTag("wtpt", 0.9505, 1, 1.089),
		xyzTag("rXYZ", 0.4360747, 0.2225045, 0.0139322),
		xyzTag("gXYZ", 0.3850649, 0.7168786, 0.0971045),
		xyzTag("bXYZ", 0.1430804, 0.0606169, 0.7141733),
		curve
	]
	// The three channels share one curve (ICC allows tags to share data).
	const shared = ["gTRC", "bTRC"]
	const entries = tags.length + shared.length
	const offsets: number[] = []
	let size = 128 + 4 + entries * 12

	for (const tag of tags) {
		offsets.push(size)
		size = align4(size + tag.size)
	}

	const bytes = new Uint8Array(size)
	const view = new DataView(bytes.buffer)

	view.setUint32(0, size)
	view.setUint32(8, 0x02100000)
	ascii(view, 12, "mntr")
	ascii(view, 16, "RGB ")
	ascii(view, 20, "XYZ ")
	// 1998-02-09, the date of the reference profile.
	view.setUint16(24, 1998)
	view.setUint16(26, 2)
	view.setUint16(28, 9)
	ascii(view, 36, "acsp")
	// The PCS illuminant, D50.
	view.setInt32(68, s15Fixed16(0.9642))
	view.setInt32(72, s15Fixed16(1))
	view.setInt32(76, s15Fixed16(0.8249))
	view.setUint32(128, entries)

	let entry = 132
	const curveOffset = offsets[tags.length - 1] ?? 0

	tags.forEach((tag, k) => {
		const offset = offsets[k] ?? 0

		ascii(view, entry, tag.signature)
		view.setUint32(entry + 4, offset)
		view.setUint32(entry + 8, tag.size)
		tag.write(view, offset)
		entry += 12
	})

	for (const signature of shared) {
		ascii(view, entry, signature)
		view.setUint32(entry + 4, curveOffset)
		view.setUint32(entry + 8, curve.size)
		entry += 12
	}

	cached = bytes

	return bytes
}
