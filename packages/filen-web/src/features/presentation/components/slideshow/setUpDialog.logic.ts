import type { ColorModel, ShowSettings } from "@filen/office/core/presentation"
import { INK_LASER_COLOR, INK_PEN_COLOR, showOptionsOf, type ShowOptions } from "@filen/office/react/presentation"

// Set Up Slide Show's form and the show options it gives.

// PowerPoint restarts a kiosk show after five minutes without input.
export const KIOSK_RESTART_MS = 5 * 60 * 1000

// The laser pointer colours PowerPoint's Set Up Show offers: red, green, blue.
export const LASER_COLORS: readonly string[] = [INK_LASER_COLOR, "00B050", "0070C0"]

export interface SetUpForm {
	readonly kiosk: boolean
	// Browsed by an individual (a window, not full screen); never with kiosk.
	readonly browse: boolean
	readonly loop: boolean
	readonly slides: "all" | "range" | "custom"
	// Slide numbers as typed.
	readonly from: string
	readonly to: string
	readonly custom: number | undefined
	readonly timings: boolean
	readonly withoutNarration: boolean
	readonly withoutAnimation: boolean
	// Six hex digits.
	readonly penColor: string
	readonly laserColor: string
}

export function setUpForm(options: ShowOptions, slideCount: number): SetUpForm {
	return {
		kiosk: options.kiosk,
		browse: !options.kiosk && options.browse === true,
		loop: options.loop,
		slides: options.customShow !== undefined ? "custom" : options.range !== undefined ? "range" : "all",
		from: String(options.range?.start ?? 1),
		// A file's range may end past the last slide: offered up to it.
		to: String(Math.min(options.range?.end ?? slideCount, Math.max(1, slideCount))),
		custom: options.customShow,
		timings: options.useTimings,
		withoutNarration: options.withoutNarration === true,
		withoutAnimation: options.withoutAnimation === true,
		penColor: options.penColor ?? INK_PEN_COLOR,
		laserColor: options.laserColor ?? INK_LASER_COLOR
	}
}

// A colour as the options keep it: absent while it is the default and the options it came from had none.
function chosenColor(color: string, fallback: string, opened: string | undefined): string | undefined {
	return opened === undefined && color.toUpperCase() === fallback ? undefined : color.toUpperCase()
}

function slideNumber(text: string): number | undefined {
	const trimmed = text.trim()

	return /^\d+$/u.test(trimmed) ? Number(trimmed) : undefined
}

export function setUpRangeValid(form: SetUpForm, slideCount: number): boolean {
	const from = slideNumber(form.from)
	const to = slideNumber(form.to)

	return from !== undefined && to !== undefined && from >= 1 && to <= slideCount && from <= to
}

// `opened`: the options the dialog opened with; a pen or laser colour they did not have is added only once it is changed.
export function setUpOptions(form: SetUpForm, opened?: ShowOptions): ShowOptions {
	const from = slideNumber(form.from)
	const to = slideNumber(form.to)
	const pen = chosenColor(form.penColor, INK_PEN_COLOR, opened?.penColor)
	const laser = chosenColor(form.laserColor, INK_LASER_COLOR, opened?.laserColor)

	return {
		...(form.withoutAnimation ? { withoutAnimation: true } : {}),
		...(form.withoutNarration ? { withoutNarration: true } : {}),
		...(pen === undefined ? {} : { penColor: pen }),
		...(laser === undefined ? {} : { laserColor: laser }),
		kiosk: form.kiosk,
		...(form.browse && !form.kiosk ? { browse: true } : {}),
		loop: form.loop || form.kiosk,
		useTimings: form.timings || form.kiosk,
		...(form.slides === "range" && from !== undefined && to !== undefined ? { range: { start: from, end: to } } : {}),
		...(form.slides === "custom" && form.custom !== undefined ? { customShow: form.custom } : {}),
		...(form.kiosk ? { restartMs: KIOSK_RESTART_MS } : {})
	}
}

// A colour of the settings: `previous`'s own model while it is the same colour (a scheme or preset colour stays as the
// file names it, one with no RGB outside a slide as long as none is chosen), else `hex` as sRGB.
function settingsColor(hex: string | undefined, previousHex: string | undefined, previous: ColorModel | undefined): ColorModel | undefined {
	if (hex === undefined) return previousHex === undefined ? previous : undefined

	return previous !== undefined && previousHex === hex ? previous : { kind: "srgb", rgb: hex }
}

// The deck's show settings (saved in the file) after Set Up Slide Show: what the form sets, and a kiosk's own restart
// time kept from `previous`.
export function showSettingsOf(options: ShowOptions, previous: ShowSettings | undefined): ShowSettings {
	const kind = options.kiosk ? "kiosk" : options.browse === true ? "browse" : "present"
	const restartMs = options.kiosk ? ((previous?.kind === "kiosk" ? previous.restartMs : undefined) ?? options.restartMs) : undefined
	const before = showOptionsOf(previous)
	// Kept absent when the file leaves it out and narration plays: writing it would add showNarration to a part that
	// never had it.
	const showNarration = options.withoutNarration === true ? false : previous?.showNarration === undefined ? undefined : true
	const penColor = settingsColor(options.penColor, before.penColor, previous?.penColor)
	const laserColor = settingsColor(options.laserColor, before.laserColor, previous?.laserColor)

	return {
		kind,
		loop: options.loop,
		...(showNarration === undefined ? {} : { showNarration }),
		showAnimation: options.withoutAnimation !== true,
		useTimings: options.useTimings,
		range:
			options.customShow !== undefined
				? { kind: "customShow", id: options.customShow }
				: options.range !== undefined
					? { kind: "range", start: options.range.start, end: options.range.end }
					: { kind: "all" },
		...(penColor === undefined ? {} : { penColor }),
		...(laserColor === undefined ? {} : { laserColor }),
		...(restartMs === undefined ? {} : { restartMs })
	}
}
