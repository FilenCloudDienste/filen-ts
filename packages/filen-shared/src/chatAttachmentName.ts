import { fittedName } from "./driveKeepBoth"
import { extensionStart } from "./fileExtensions"

let lastStamp = 0

// The name a chat attachment uploads under, "a.png" → "a.<ms timestamp>.png", so every upload is a brand-new file: a
// repeated name (image.png from a paste) would otherwise version the earlier attachment whose link is already posted in
// a chat. The stamp only ever increases, since a multi-file pick names all its uploads within one millisecond. A leading
// or trailing dot is not an extension. NFC, the base cut to keep the name within the drive's limit (fittedName).
export function chatAttachmentName(name: string): string {
	lastStamp = Math.max(Date.now(), lastStamp + 1)

	const stamp = lastStamp
	const normalized = name.normalize("NFC")
	const dot = extensionStart(normalized)
	const extension = dot === -1 ? "" : normalized.slice(dot)

	return fittedName(normalized.slice(0, normalized.length - extension.length), extension, (base, ext) => `${base}.${stamp}${ext}`)
}
