import type { TFunction } from "i18next"
import { describe, expect, it } from "vitest"
import { slideRef } from "@filen/office/core/presentation"
import type { OpenInfo } from "@filen/office/dom/presentation"
import { slideMasterGroups } from "@/features/presentation/components/ribbon/slideMaster"
import { layoutNames, levelLabel, levelName, masterLevels, openingLevel } from "@/features/presentation/lib/masterView"

// The Slide Master view's list: masters in the deck's order, each followed by its layouts, named as the menus name them.

const t = ((key: string, values?: Record<string, unknown>) =>
	`${key}${values === undefined ? "" : JSON.stringify(values)}`) as unknown as TFunction<"preview">

type Ref = ReturnType<typeof slideRef>

const [M1, M2, L1, L2, L3] = [1, 2, 3, 4, 5].map(slideRef) as [Ref, Ref, Ref, Ref, Ref]

function info(): OpenInfo {
	return {
		format: "pptx",
		variant: "pptx",
		slides: [],
		layouts: [
			{ ref: L1, master: M1, type: "title", name: "Title Slide" },
			{ ref: L2, master: M2, type: "blank" },
			{ ref: L3, master: M1, name: "Quote" }
		],
		design: {
			themes: [
				{ master: M1, key: "a", name: "Office Theme" },
				{ master: M2, key: "b" }
			]
		},
		size: { cx: 1, cy: 1 },
		notesSize: { cx: 1, cy: 1 },
		sections: [],
		customShows: [],
		protection: { writeProtected: false, encrypted: false },
		gate: [],
		editable: true,
		locks: 0,
		packageBytes: 1,
		source: "bytes"
	}
}

describe("the Slide Master view's list", () => {
	it("lists each master, then its layouts, numbered within it", () => {
		const levels = masterLevels(info())

		expect(levels.map(level => [level.ref, level.kind, level.number])).toEqual([
			[M1, "master", 1],
			[L1, "layout", 1],
			[L3, "layout", 2],
			[M2, "master", 2],
			[L2, "layout", 1]
		])
		expect(masterLevels(undefined)).toEqual([])
	})

	it("opens on the slide's layout, else the first master", () => {
		const levels = masterLevels(info())

		expect(openingLevel(levels, L3)).toBe(L3)
		expect(openingLevel(levels, undefined)).toBe(M1)
	})

	it("names masters and layouts, by number or type where the file gives no name", () => {
		const levels = masterLevels(info())

		expect(levelName(t, levels[0] as never)).toBe("Office Theme")
		expect(levelName(t, levels[3] as never)).toBe('previewPptxMasterNumberName{"number":2}')
		expect(levelName(t, levels[4] as never)).toBe("previewPptxRibbonLayoutBlank")
		expect(levelLabel(t, levels[1] as never)).toBe('previewPptxMasterLayoutLabel{"name":"Title Slide"}')
		expect(layoutNames(levels, M1)).toEqual(["Title Slide", "Quote"])
	})
})

describe("the Slide Master tab's Master Layout group", () => {
	it("is as wide as the controls of the level shown: a layout has no Text toggle", () => {
		const width = (masterLevel: "master" | "layout") =>
			slideMasterGroups({ editable: true, phone: false, selection: new Set(), t: t as never, masterView: true, masterLevel }).find(
				group => group.id === "masterLayout"
			)?.width ?? 0

		expect(width("master") - width("layout")).toBe(30)
	})
})
