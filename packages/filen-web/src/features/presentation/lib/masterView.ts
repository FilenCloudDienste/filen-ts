import type { TFunction } from "i18next"
import type { SlideRef } from "@filen/office/core/presentation"
import type { OpenInfo } from "@filen/office/dom/presentation"
import { layoutLabel } from "@/features/presentation/components/deckChrome.logic"

// The Slide Master view's list: each master of the deck (in its order), then its layouts, as PowerPoint's master view
// lists them. Built from the open info (its masters by the Design tab's themes, its layouts by master).

export interface MasterLevel {
	readonly ref: SlideRef
	readonly kind: "master" | "layout"
	// The master itself, or the layout's.
	readonly master: SlideRef
	readonly name?: string | undefined
	readonly type?: string | undefined
	// A master's place among the masters, a layout's among its master's layouts (from 1).
	readonly number: number
}

export function masterLevels(info: OpenInfo | undefined): MasterLevel[] {
	if (info === undefined) return []

	const layouts = info.layouts ?? []
	const masters: { readonly ref: SlideRef; readonly name?: string | undefined }[] = []
	const seen = new Set<SlideRef>()

	for (const theme of info.design?.themes ?? []) {
		if (seen.has(theme.master)) continue

		seen.add(theme.master)
		masters.push({ ref: theme.master, name: theme.name })
	}

	for (const layout of layouts) {
		if (seen.has(layout.master)) continue

		seen.add(layout.master)
		masters.push({ ref: layout.master })
	}

	const out: MasterLevel[] = []

	for (const [index, master] of masters.entries()) {
		out.push({ ref: master.ref, kind: "master", master: master.ref, name: master.name, number: index + 1 })

		let number = 0

		for (const layout of layouts) {
			if (layout.master !== master.ref) continue

			number++
			out.push({ ref: layout.ref, kind: "layout", master: master.ref, name: layout.name, type: layout.type, number })
		}
	}

	return out
}

// The view opens on PowerPoint's choice: the layout of the slide in view, else the first master.
export function openingLevel(levels: readonly MasterLevel[], slideLayout: SlideRef | undefined): SlideRef | undefined {
	return (levels.find(level => level.ref === slideLayout) ?? levels[0])?.ref
}

// The name a level shows: its own, else (a layout) its type's or number's, else (a master) its number's.
export function levelName(t: TFunction<"preview">, level: MasterLevel): string {
	const name = level.name?.trim()

	if (level.kind === "master")
		return name === undefined || name === "" ? t("previewPptxMasterNumberName", { number: level.number }) : name

	return layoutLabel(t, { ref: level.ref, number: level.number, name: name === "" ? undefined : name, type: level.type })
}

// Its accessible name ("Slide Master: Office Theme", "Title Slide Layout").
export function levelLabel(t: TFunction<"preview">, level: MasterLevel): string {
	return level.kind === "master"
		? t("previewPptxMasterLabel", { name: levelName(t, level) })
		: t("previewPptxMasterLayoutLabel", { name: levelName(t, level) })
}

// The names the layouts of `master` have now (a new layout's or copy's name is one none of them has).
export function layoutNames(levels: readonly MasterLevel[], master: SlideRef): string[] {
	return levels.flatMap(level => (level.kind === "layout" && level.master === master && level.name !== undefined ? [level.name] : []))
}
