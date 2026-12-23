import { AUDIO_FORMATS } from "@filen/shared"
import { fileTypeExtension } from "@/lib/previewType"
import type { DriveItemFileExtracted } from "@/types"

// Audio neither AVPlayer nor ExoPlayer has a decoder for: Windows Media, and what a synthesizer renders (MIDI, tracker
// modules). Only formats known to fail: EXPO_AUDIO_SUPPORTED_EXTENSIONS leaves out others that do play.
const UNDECODABLE_EXTENSIONS: ReadonlySet<string> = new Set([
	"wma",
	...[...AUDIO_FORMATS].filter(([, format]) => format.synth !== undefined).map(([extension]) => extension)
])

// Whether playing the file is bound to fail, so its download can be spared.
export function isUndecodable(item: DriveItemFileExtracted): boolean {
	const meta = item.data.decryptedMeta

	return meta !== null && UNDECODABLE_EXTENSIONS.has(fileTypeExtension(meta.name, meta.mime))
}
