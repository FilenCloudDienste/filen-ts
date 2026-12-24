import JSZip from "jszip"
import { FALLBACK_MAX_MAIN_PART_BYTES } from "@/features/preview/components/docxViewer.logic"

declare module "jszip" {
	interface JSZipObject {
		// Public API its typings leave out.
		internalStream(type: "uint8array"): JSZipStreamHelper<Uint8Array>
	}
}

// How far a package may inflate past its own size, pictures included (a stored picture adds nothing).
const MAX_GROWTH_BYTES = 128 * 1024 * 1024

const XML_BLANKS: ReadonlySet<number> = new Set([0x09, 0x0a, 0x0d, 0x20])

// The bytes an XML part can start with after its blanks. JSZip's decoder accepts overlong sequences and any
// continuation byte, so besides `<` these are the leads it can turn into `<` or a blank (c0, e0, f0) or into a byte
// order mark (ef). No picture format starts with one of them.
const XML_LEADS: ReadonlySet<number> = new Set([0x3c, 0xc0, 0xe0, 0xef, 0xf0])

// How many targets name this entry: docx-preview looks a target up again with every `/` as a backslash, and loads what
// it finds once per target as written. Finite for any name: an empty part must not make the totals NaN.
function spellings(name: string): number {
	return 2 ** Math.min(name.split("\\").length - 1, 30)
}

function startsMarkup(chunk: Uint8Array): boolean {
	const first = chunk.find(byte => !XML_BLANKS.has(byte))

	// Nothing but blanks yet: markup may follow.
	return first === undefined || XML_LEADS.has(first)
}

// Rejects when docx-preview would inflate or parse too much of this package, or `signal` aborts. It holds whole parts
// in memory whatever size they declare, and parses any part a relationship names, so every entry is inflated here
// first, a chunk at a time and never held: markup (told by its content, a name proves nothing) within the main part's
// cap in all, everything together within the growth, a part as often as docx-preview may load it. Read with JSZip, as
// docx-preview does: another reader can find a different directory in the same crafted bytes.
export async function assertDocxFallbackFits(bytes: Uint8Array, signal: AbortSignal): Promise<void> {
	const { files } = await JSZip.loadAsync(bytes)
	const maxTotal = bytes.length + MAX_GROWTH_BYTES
	let total = 0
	let markup = 0

	for (const file of Object.values(files)) {
		const times = spellings(file.name)
		let isMarkup: boolean | undefined

		await new Promise<void>((resolve, reject) => {
			const stream = file.internalStream("uint8array")

			stream
				.on("data", chunk => {
					isMarkup ??= startsMarkup(chunk)
					total += chunk.length * times
					markup += isMarkup ? chunk.length * times : 0

					if (signal.aborted || total > maxTotal || markup > FALLBACK_MAX_MAIN_PART_BYTES) {
						stream.pause()
						reject(new Error("The package inflates too far for docx-preview"))
					}
				})
				// A damaged entry costs docx-preview no more than it did here, and may be one it never reads.
				.on("error", () => {
					resolve()
				})
				.on("end", resolve)
				.resume()
		})
	}

	signal.throwIfAborted()
}
