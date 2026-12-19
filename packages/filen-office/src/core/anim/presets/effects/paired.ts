import type { AnimTarget, TimeNode } from "../../model"
import { anim, filter, hide, show } from "./build"
import type { EffectPreset, PresetGroup } from "./types"

// Entrance and exit presets made from one description: the entrance runs each track from its first value to its
// second, easing in to rest; the exit runs them backwards, easing away, and hides the shape at its end. A track with
// a formula (§19.5.79) runs $ from 0 to 1 (the exit from 1 to 0), so the formula at 1 is the shape at rest.

interface Track {
	readonly attribute: string
	readonly from: string
	readonly to: string
	readonly fmla?: string
}

interface PairSpec {
	readonly id: number
	readonly entrance: string
	readonly exit: string
	readonly group: PresetGroup
	readonly durationMs: number
	readonly tracks: readonly Track[]
	// The exit's own tracks, played forwards, where it leaves another way than the entrance came.
	readonly exitTracks?: readonly Track[]
	readonly fade?: true
	// No easing (the motion carries its own).
	readonly linear?: true
}

function track(attribute: string, from: string, to: string): Track {
	return { attribute, from, to }
}

// A track whose value is `fmla` of $ (0 → 1).
function formula(attribute: string, fmla: string): Track {
	return { attribute, from: "0", to: "1", fmla }
}

function grow(from: string): Track[] {
	return [track("ppt_w", `#ppt_w*${from}`, "#ppt_w"), track("ppt_h", `#ppt_h*${from}`, "#ppt_h")]
}

function played(target: AnimTarget, tracks: readonly Track[], durationMs: number, backwards: boolean, ease: "accel" | "decel" | undefined) {
	return tracks.map(each =>
		anim(
			target,
			each.attribute,
			[
				[0, backwards ? each.to : each.from],
				[100000, backwards ? each.from : each.to]
			],
			durationMs,
			{
				...(each.fmla === undefined ? {} : { fmla: each.fmla }),
				...(ease === undefined ? {} : { [ease]: 100000 })
			}
		)
	)
}

const PAIRS: readonly PairSpec[] = [
	{
		id: 25,
		entrance: "Boomerang",
		exit: "Boomerang",
		group: "exciting",
		durationMs: 2000,
		tracks: [
			track("ppt_x", "#ppt_x+0.25", "#ppt_x"),
			formula("ppt_y", "#ppt_y-sin(pi*$)*0.15"),
			track("style.rotation", "-360", "0"),
			...grow("0.2")
		],
		fade: true
	},
	{
		id: 28,
		entrance: "Credits",
		exit: "Credits",
		group: "exciting",
		durationMs: 2000,
		tracks: [track("ppt_y", "1+#ppt_h/2", "#ppt_y")],
		exitTracks: [track("ppt_y", "#ppt_y", "0-#ppt_h/2")],
		linear: true
	},
	{
		id: 29,
		entrance: "EaseIn",
		exit: "EaseOut",
		group: "moderate",
		durationMs: 1000,
		tracks: [track("ppt_y", "#ppt_y+0.1", "#ppt_y"), ...grow("1.25")],
		fade: true
	},
	{
		id: 31,
		entrance: "GrowTurn",
		exit: "ShrinkTurn",
		group: "moderate",
		durationMs: 1000,
		tracks: [...grow("0"), track("style.rotation", "-90", "0")],
		fade: true
	},
	{
		id: 35,
		entrance: "Pinwheel",
		exit: "Pinwheel",
		group: "exciting",
		durationMs: 2000,
		tracks: [...grow("0"), track("style.rotation", "-720", "0")],
		fade: true
	},
	{
		id: 40,
		entrance: "Unfold",
		exit: "Unfold",
		group: "moderate",
		durationMs: 1000,
		tracks: [track("ppt_w", "0", "#ppt_w"), track("ppt_x", "#ppt_x-#ppt_w/2", "#ppt_x")],
		fade: true
	},
	{
		id: 41,
		entrance: "Whip",
		exit: "Whip",
		group: "exciting",
		durationMs: 1000,
		tracks: [track("ppt_x", "0-#ppt_w/2", "#ppt_x"), track("ppt_h", "#ppt_h*0.1", "#ppt_h")]
	},
	{
		id: 43,
		entrance: "CenterRevolve",
		exit: "CenterRevolve",
		group: "moderate",
		durationMs: 1000,
		tracks: [formula("ppt_x", "#ppt_x+sin(pi*$)*0.2"), track("ppt_y", "#ppt_y+0.2", "#ppt_y")],
		fade: true,
		linear: true
	},
	{
		id: 45,
		entrance: "FadedSwivel",
		exit: "FadedSwivel",
		group: "subtle",
		durationMs: 500,
		tracks: [formula("ppt_w", "#ppt_w*abs(sin(1.5*pi*$))")],
		fade: true,
		linear: true
	},
	{
		id: 48,
		entrance: "Sling",
		exit: "Sling",
		group: "exciting",
		durationMs: 1000,
		tracks: [track("ppt_h", "0", "#ppt_h"), track("ppt_y", "#ppt_y+#ppt_h/2", "#ppt_y"), track("ppt_x", "#ppt_x-0.1", "#ppt_x")]
	},
	{
		id: 49,
		entrance: "Spinner",
		exit: "Spinner",
		group: "moderate",
		durationMs: 1000,
		tracks: [track("style.rotation", "-360", "0"), ...grow("0.3")],
		fade: true
	},
	{
		id: 51,
		entrance: "Magnify",
		exit: "Magnify",
		group: "subtle",
		durationMs: 1000,
		tracks: grow("2"),
		fade: true
	},
	{
		id: 52,
		entrance: "CurveUp",
		exit: "CurveDown",
		group: "exciting",
		durationMs: 1000,
		tracks: [track("ppt_x", "#ppt_x-0.25", "#ppt_x"), formula("ppt_y", "#ppt_y+(1-$)*(1-$)*0.25"), ...grow("0.5")],
		fade: true,
		linear: true
	},
	{
		id: 54,
		entrance: "Glide",
		exit: "Glide",
		group: "subtle",
		durationMs: 1000,
		tracks: [track("ppt_x", "#ppt_x-0.1", "#ppt_x"), ...grow("0.8")],
		fade: true
	},
	{
		id: 56,
		entrance: "Flip",
		exit: "Flip",
		group: "exciting",
		durationMs: 1000,
		tracks: [formula("ppt_w", "#ppt_w*abs(cos(pi*(1-$)))"), track("ppt_y", "#ppt_y-0.1", "#ppt_y")],
		fade: true,
		linear: true
	},
	{
		id: 58,
		entrance: "Fold",
		exit: "Fold",
		group: "moderate",
		durationMs: 1000,
		tracks: [track("ppt_h", "0", "#ppt_h"), track("ppt_y", "#ppt_y-#ppt_h/2", "#ppt_y")],
		fade: true
	}
]

export const PAIRED_ENTRANCES: readonly EffectPreset[] = PAIRS.map((spec): EffectPreset => ({
	presetClass: "entr",
	id: spec.id,
	name: spec.entrance,
	group: spec.group,
	subtypes: [],
	durationMs: spec.durationMs,
	build: ({ target, durationMs }): TimeNode[] => [
		show(target),
		...played(target, spec.tracks, durationMs, false, spec.linear ? undefined : "decel"),
		...(spec.fade ? [filter(target, "in", "fade", durationMs)] : [])
	]
}))

export const PAIRED_EXITS: readonly EffectPreset[] = PAIRS.map((spec): EffectPreset => ({
	presetClass: "exit",
	id: spec.id,
	name: spec.exit,
	group: spec.group,
	subtypes: [],
	durationMs: spec.durationMs,
	build: ({ target, durationMs }): TimeNode[] => [
		...(spec.exitTracks === undefined
			? played(target, spec.tracks, durationMs, true, spec.linear ? undefined : "accel")
			: played(target, spec.exitTracks, durationMs, false, spec.linear ? undefined : "accel")),
		...(spec.fade ? [filter(target, "out", "fade", durationMs)] : []),
		hide(target, durationMs)
	]
}))
