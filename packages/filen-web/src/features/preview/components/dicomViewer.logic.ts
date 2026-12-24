import type { DicomInfo } from "@/features/preview/lib/dicom/protocol"

// The DICOM viewer's pure parts: its window presets and the frame requests it sends the worker.

export type CtPreset = "softTissue" | "lung" | "bone" | "brain" | "liver" | "mediastinum"

// The usual CT windows, in Hounsfield units.
export const CT_PRESETS: readonly { readonly id: CtPreset; readonly center: number; readonly width: number }[] = [
	{ id: "softTissue", center: 40, width: 400 },
	{ id: "lung", center: -600, width: 1500 },
	{ id: "bone", center: 400, width: 1800 },
	{ id: "brain", center: 40, width: 80 },
	{ id: "liver", center: 30, width: 150 },
	{ id: "mediastinum", center: 50, width: 350 }
]

export type WindowPresetEntry =
	| { readonly kind: "default" }
	// The file's own windows past its first (the default), by place in the file.
	| {
			readonly kind: "file"
			readonly index: number
			readonly explanation: string | null
			readonly center: number
			readonly width: number
	  }
	| { readonly kind: "ct"; readonly id: CtPreset; readonly center: number; readonly width: number }

export function windowPresets(info: Pick<DicomInfo, "windows" | "hounsfield">): readonly WindowPresetEntry[] {
	return [
		{ kind: "default" },
		...info.windows.slice(1).map((window, i) => ({ kind: "file" as const, index: i + 2, ...window })),
		...(info.hounsfield ? CT_PRESETS.map(preset => ({ kind: "ct" as const, ...preset })) : [])
	]
}

// The preset `window` is, if any: the default while nothing has changed it, else the first with its numbers.
export function presetOf(
	presets: readonly WindowPresetEntry[],
	window: { readonly center: number; readonly width: number } | null,
	atDefault: boolean
): WindowPresetEntry | null {
	if (window === null || atDefault) {
		return presets[0] ?? null
	}

	return presets.find(preset => preset.kind !== "default" && preset.center === window.center && preset.width === window.width) ?? null
}

// A window figure as shown: whole above 100, two significant decimals below (a PET's SUV window, say). In a window
// that covers less than 1 (its width, or one less for LINEAR's just above 1) it goes to the second digit of that.
export function windowFigure(value: number, width = Number.POSITIVE_INFINITY): string {
	const magnitude = Math.abs(value)
	const covered = width > 1 ? width - 1 : width

	if (covered > 0 && covered < 1) {
		// toFixed takes 100 decimals at most.
		return String(Number(value.toFixed(Math.min(100, 1 - Math.floor(Math.log10(covered))))))
	}

	return magnitude >= 100 ? String(Math.round(value)) : String(Number(value.toPrecision(magnitude >= 10 ? 3 : 2)))
}

// Frame requests to the worker, one in flight: a newer request replaces one still waiting, so a dragged slider or a
// held key decodes only the frames it settles on. Null drops the one waiting. `onFailed` hears of a request the worker
// never answered, unless a newer one is waiting.
export function frameRequester(show: (frame: number) => Promise<unknown>, onFailed: () => void): (frame: number | null) => void {
	let waiting: number | null = null
	let busy = false

	const pump = (): void => {
		if (busy || waiting === null) return

		const frame = waiting

		waiting = null
		busy = true
		show(frame).then(
			() => {
				busy = false
				pump()
			},
			() => {
				busy = false

				if (waiting === null) onFailed()
				else pump()
			}
		)
	}

	return frame => {
		waiting = frame
		pump()
	}
}

export interface FrameStepper {
	// The frame a step counts from: the one asked for until the worker shows it, else the one shown.
	readonly at: () => number
	readonly show: (frame: number) => void
	// A status arrived with `frame` shown (or failed).
	readonly shown: (frame: number) => void
	// Playback starts from the frame shown: a request still waiting would pause it.
	readonly play: () => void
}

// The frame asked for, kept until its status arrives: show() resolves a few animation frames before that.
// `onWanted` hears it change, null once nothing is asked for.
export function frameStepper(show: (frame: number) => Promise<unknown>, onWanted: (frame: number | null) => void): FrameStepper {
	let wanted: number | null = null
	let current = 0

	const want = (frame: number | null): void => {
		wanted = frame
		onWanted(frame)
	}

	const request = frameRequester(show, () => {
		want(null)
	})

	return {
		at: () => wanted ?? current,
		show: frame => {
			want(frame)
			request(frame)
		},
		shown: frame => {
			current = frame

			if (wanted === frame) want(null)
		},
		play: () => {
			want(null)
			request(null)
		}
	}
}
