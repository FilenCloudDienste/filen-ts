import type { Paint, Stroke } from "../../drawingml/displayList"
import type { RenderEffect, RenderEffects } from "../../presentation/output"
import type { ResolvedTextEffects, ResolvedTextFill } from "../props/types"
import { points } from "./units"

// A run's w14 text effects (Word's Text Effects and WordArt styles) as the fields a DocxTextStyle draws them with,
// into tables of the kind a presentation's text pages carry (DocxTextStyle.paint → paints, .outline → strokes,
// .effects → textEffects; a stroke's `paint` indexes paints too). Lengths in px.

export interface TextEffectFields {
	readonly paint?: number
	readonly alpha?: number
	readonly outline?: number
	readonly effects?: number
}

const NONE: TextEffectFields = {}

export class TextEffectTables {
	readonly paints: Paint[] = []
	readonly strokes: Stroke[] = []
	readonly textEffects: RenderEffects[] = []
	private readonly known = new WeakMap<ResolvedTextEffects, TextEffectFields>()
	// Runs of one look resolve to distinct objects (their sizes or fonts differ): one entry per look.
	private readonly byKey = new Map<string, TextEffectFields>()

	fields(effects: ResolvedTextEffects | undefined): TextEffectFields {
		if (effects === undefined) return NONE

		let fields = this.known.get(effects)

		if (fields !== undefined) return fields

		const key = JSON.stringify(effects)

		fields = this.byKey.get(key)

		if (fields === undefined) {
			fields = this.make(effects)
			this.byKey.set(key, fields)
		}

		this.known.set(effects, fields)

		return fields
	}

	private paint(fill: ResolvedTextFill): number {
		this.paints.push(paintOf(fill))

		return this.paints.length - 1
	}

	private make(effects: ResolvedTextEffects): TextEffectFields {
		const out: { -readonly [K in keyof TextEffectFields]: TextEffectFields[K] } = {}
		const fill = effects.fill

		// No fill: only the outline (and the effects) drawn.
		if (fill?.kind === "none") out.alpha = 0
		else if (fill !== undefined) out.paint = this.paint(fill)

		if (effects.outline !== undefined) {
			this.strokes.push({
				width: points(effects.outline.width),
				paint: this.paint(effects.outline.fill),
				dash: "solid",
				customDash: null,
				cap: "round",
				join: "round",
				miterLimit: 8,
				compound: "sng",
				inset: false
			})
			out.outline = this.strokes.length - 1
		}

		const list: RenderEffect[] = []
		const { shadow, glow, reflection } = effects

		if (shadow !== undefined)
			list.push({
				kind: "outerShadow",
				color: shadow.color,
				blur: points(shadow.blur),
				dx: points(shadow.dx),
				dy: points(shadow.dy),
				sx: shadow.sx,
				sy: shadow.sy
			})
		if (glow !== undefined) list.push({ kind: "glow", color: glow.color, radius: points(glow.radius) })
		if (reflection !== undefined)
			list.push({
				kind: "reflection",
				blur: points(reflection.blur),
				startAlpha: reflection.startAlpha,
				endAlpha: reflection.endAlpha,
				endPos: reflection.endPos,
				distance: points(reflection.distance),
				direction: reflection.direction
			})

		if (list.length > 0) {
			this.textEffects.push(list)
			out.effects = this.textEffects.length - 1
		}

		return out
	}
}

function paintOf(fill: ResolvedTextFill): Paint {
	if (fill.kind === "none") return { kind: "solid", color: 0 }
	if (fill.kind === "solid") return { kind: "solid", color: fill.color }

	const stops = {
		offsets: Float32Array.from(fill.stops, stop => stop[0]),
		colors: Uint32Array.from(fill.stops, stop => stop[1])
	}

	if (fill.path === undefined) return { kind: "linear", stops, angle: fill.angle, scaled: false }

	const [left, top, right, bottom] = fill.focus ?? [0.5, 0.5, 0.5, 0.5]

	return { kind: "path", shape: fill.path, stops, focus: { left, top, right, bottom } }
}
