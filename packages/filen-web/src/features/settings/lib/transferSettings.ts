import type { FilesAtOnceOverride, TransferPerformanceChoice, TransferPerformancePreset } from "@filen/shared"

// What one Transfers card shows: the speed preset, its custom count of parallel pieces (kept while a preset is chosen),
// the files-at-once override (undefined: Auto, the preset's own) and the bandwidth limits in KB/s (0: unlimited).
export interface TransferSettingsValue {
	preset: TransferPerformanceChoice
	customConcurrency: number
	filesAtOnce: FilesAtOnceOverride | undefined
	uploadKbps: number
	downloadKbps: number
}

// One change in the card. Automatic parallel pieces is the Balanced preset; a number of them is the custom preset.
export type TransferSettingsChange =
	| { kind: "preset"; preset: TransferPerformancePreset }
	| { kind: "customConcurrency"; customConcurrency: number }
	| { kind: "filesAtOnce"; filesAtOnce: FilesAtOnceOverride | undefined }
	| { kind: "uploadKbps"; kbps: number }
	| { kind: "downloadKbps"; kbps: number }
