import { describe, expect, it } from "vitest"
import { NO_VALUES, type DocxTabStop } from "@filen/office/core/docx/edit"
import {
	clearAllTabs,
	clearTab,
	pickTab,
	setTab,
	tabsCommand,
	tabsForm,
	typedTabPosition,
	type DocxTabsForm
} from "@/features/preview/components/docxTabs.logic"

const RIGHT: DocxTabStop = { position: 2880, alignment: "right", leader: "dot" }
const LEFT: DocxTabStop = { position: 1440, alignment: "left", leader: "none" }

function opened(stops: readonly DocxTabStop[] | "mixed"): DocxTabsForm {
	return tabsForm({ ...NO_VALUES, tabs: stops })
}

describe("Tabs dialog", () => {
	it("opens on the paragraphs' stops, none where they differ", () => {
		expect(opened([LEFT]).stops).toEqual([LEFT])
		expect(opened("mixed").stops).toEqual([])
	})

	it("sets a stop at the typed position, replacing the one there, and sends only what changed", () => {
		const form = setTab({ ...opened([LEFT]), position: "2", alignment: "right", leader: "dot" }, "in")

		expect(form?.stops).toEqual([LEFT, RIGHT])
		expect(form === null ? null : tabsCommand([LEFT], { ...form, position: "" }, "in")).toEqual({
			type: "paragraph.tabs",
			set: [RIGHT]
		})

		const changed = setTab({ ...opened([LEFT]), position: "1", alignment: "center", leader: "none" }, "in")

		expect(changed?.stops).toEqual([{ position: 1440, alignment: "center", leader: "none" }])
	})

	it("sets a position typed but not set yet on OK, and refuses one Word does not take", () => {
		expect(tabsCommand([], { ...opened([]), position: "1" }, "in")).toEqual({ type: "paragraph.tabs", set: [LEFT] })
		expect(tabsCommand([], { ...opened([]), position: "23" }, "in")).toBeNull()
		expect(tabsCommand([], { ...opened([]), position: "x" }, "in")).toBeNull()
		expect(setTab({ ...opened([]), position: "" }, "in")).toBeNull()
	})

	it("clears the typed position and clears all", () => {
		const picked = pickTab(opened([LEFT, RIGHT]), LEFT, "1")
		const cleared = clearTab(picked, "in")

		expect(cleared?.stops).toEqual([RIGHT])
		expect(cleared === null ? null : tabsCommand([LEFT, RIGHT], cleared, "in")).toEqual({ type: "paragraph.tabs", clear: [1440] })
		expect(tabsCommand([LEFT], clearAllTabs(opened([LEFT])), "in")).toEqual({ type: "paragraph.tabs", clearAll: true })

		const again = setTab({ ...clearAllTabs(opened([LEFT])), position: "2", alignment: "right", leader: "dot" }, "in")

		expect(again === null ? null : tabsCommand([LEFT], again, "in")).toEqual({ type: "paragraph.tabs", set: [RIGHT], clearAll: true })
	})

	it("clears and changes a picked stop whose position is off the unit's hundredths", () => {
		// 2.5 cm, shown as 0.98 in (1411 twips when read back).
		const CM: DocxTabStop = { position: 1417, alignment: "left", leader: "none" }
		const picked = pickTab(opened([CM, RIGHT]), CM, "0.98")

		expect(typedTabPosition(picked, "in")).toBe(1417)

		const cleared = clearTab(picked, "in")

		expect(cleared?.stops).toEqual([RIGHT])
		expect(cleared === null ? null : tabsCommand([CM, RIGHT], cleared, "in")).toEqual({ type: "paragraph.tabs", clear: [1417] })

		const changed = setTab({ ...picked, alignment: "center" }, "in")

		expect(changed?.stops).toEqual([{ position: 1417, alignment: "center", leader: "none" }, RIGHT])

		// Typing over the shown text reads the typed position.
		expect(typedTabPosition({ ...picked, position: "0.99" }, "in")).toBe(1426)
	})

	it("sends nothing when nothing changed", () => {
		expect(tabsCommand([LEFT], opened([LEFT]), "in")).toBeNull()
	})
})
