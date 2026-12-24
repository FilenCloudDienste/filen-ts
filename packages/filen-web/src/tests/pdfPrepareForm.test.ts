import { describe, expect, it, vi } from "vitest"
import type { PdfCommandResult, PdfWidgetSummary } from "@filen/office/core/pdfedit"
import { PageViewport, type PdfEditSessionModel, type PdfEditSnapshot } from "@filen/office/react/pdfedit"
import { fakeToolContext } from "@/tests/support/pdfToolContext"
import type { PdfToolContext, PdfToolKeyEvent } from "@/features/pdf/tools/registry"

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const { pageSpace } = await import("@/features/pdf/annotations/pageSpace.logic")
const { designWidgets, optionLines, partialName, prepareFormStore, PREPARE_FORM_IDLE, selectedWidget, widgetInfo, widgetPageRect } =
	await import("@/features/pdf/forms/prepareForm.logic")
const { placeField, prepareFormKey } = await import("@/features/pdf/forms/prepareFormActions")
const { PDF_TOOLS } = await import("@/features/pdf/tools")
const { preview } = await import("@/locales/en/preview")

// Prepare form's plain parts: the editor's widgets in page space, the selection, the commands its keys and placements
// dispatch, and its place among the tools.

function widget(overrides: Partial<PdfWidgetSummary> = {}): PdfWidgetSummary {
	return {
		id: 7,
		page: 0,
		rect: [100, 700, 260, 722],
		type: "text",
		field: "Address.Street",
		label: "",
		tooltip: "",
		value: "",
		selected: [],
		onState: null,
		exportValue: null,
		options: [],
		maxLength: 0,
		readOnly: false,
		required: false,
		multiline: false,
		password: false,
		comb: false,
		multiSelect: false,
		editable: false,
		hidden: false,
		locked: false,
		...overrides
	}
}

function key(key: PdfToolKeyEvent["key"], overrides: Partial<PdfToolKeyEvent> = {}): PdfToolKeyEvent {
	return { kind: "down", key, shift: false, alt: false, page: 0, ...overrides }
}

// A context whose edits run at once on a session that records the commands.
function recording(): { context: PdfToolContext; commands: { name: string; args: unknown }[]; finish: () => void } {
	const commands: { name: string; args: unknown }[] = []
	const session = {
		dispatch: (name: string, args: unknown) => {
			commands.push({ name, args })

			return Promise.resolve({ pages: [0], created: { page: 0, id: 99 } } as unknown as PdfCommandResult)
		}
	} as unknown as PdfEditSessionModel
	const finish = vi.fn()
	const context = fakeToolContext({
		finish,
		edit: change => {
			void change(session)
		}
	})

	return { context, commands, finish }
}

describe("widgets in page space", () => {
	it("flips a widget's rect into page space and reads it as a movable rect", () => {
		const space = pageSpace(new PageViewport({ viewBox: [0, 0, 595, 842], scale: 1, rotation: 0 }), 0)

		expect(widgetPageRect(space, [100, 700, 260, 722])).toEqual([100, 120, 260, 142])
		expect(widgetInfo(space, widget({ locked: true }))).toMatchObject({ id: 7, type: "Widget", geometry: "rect", locked: true })
	})

	it("leaves hidden widgets out and finds the selected one", () => {
		const shown = widget()
		const widgets = designWidgets([shown, widget({ id: 8, hidden: true })])

		expect(widgets).toEqual([shown])
		expect(selectedWidget(widgets, { page: 0, id: 7 })).toBe(shown)
		expect(selectedWidget(widgets, { page: 1, id: 7 })).toBeNull()
		expect(designWidgets(null)).toEqual([])
	})

	it("edits a field's last name part and its options one per line", () => {
		expect(partialName("Address.Street")).toBe("Street")
		expect(partialName("Name")).toBe("Name")
		expect(
			optionLines(
				widget({
					options: [
						{ value: "fr", label: "France" },
						{ value: "es", label: "Spain" }
					]
				})
			)
		).toBe("France\nSpain")
	})
})

describe("prepare form actions and keys", () => {
	it("places a field and selects it; a radio button joins the selected one's group", async () => {
		const { context, commands } = recording()
		const store = prepareFormStore(context.swap)

		placeField(context, store, 0, "radio", [10, 10, 24, 24], widget({ type: "radio", field: "Group1" }))
		await Promise.resolve()

		expect(commands).toEqual([
			{ name: "forms.addField", args: { page: 0, kind: "radio", rect: [10, 10, 24, 24], name: null, group: "Group1", tooltip: "" } }
		])
		expect(store.get()).toEqual({ kind: "radio", selected: { page: 0, id: 99 } })

		placeField(context, store, 0, "text", [10, 40, 100, 60], widget({ type: "radio", field: "Group1" }))
		await Promise.resolve()

		expect(commands[1]?.args).toMatchObject({ kind: "text", group: null })
		expect(store.get().kind).toBeNull()
	})

	it("places the chosen kind at the page's centre on Enter, and Escape drops the kind, then ends the tool", () => {
		const { context, commands, finish } = recording()
		const store = prepareFormStore(context.swap)

		store.boxes.set(0, [0, 0, 600, 800])
		store.set({ kind: "checkbox", selected: null })

		expect(prepareFormKey(key("Enter"), context)).toBe(true)
		expect(commands[0]?.args).toMatchObject({ kind: "checkbox", rect: [293, 393, 307, 407] })

		store.set({ kind: "text", selected: null })
		expect(prepareFormKey(key("Escape"), context)).toBe(true)
		expect(store.get()).toEqual(PREPARE_FORM_IDLE)
		expect(prepareFormKey(key("Escape"), context)).toBe(true)
		expect(finish).toHaveBeenCalledOnce()
		expect(prepareFormKey(key("Enter"), context)).toBe(false)
	})

	it("places the chosen kind on Enter with a field selected too: a radio button joins the selected one, under it", () => {
		const recorded = recording()
		const { commands } = recorded
		const space = pageSpace(new PageViewport({ viewBox: [0, 0, 595, 842], scale: 1, rotation: 0 }), 0)
		const select = (selected: PdfWidgetSummary, kind: "radio" | "text", page = 0) => {
			const context = { ...recorded.context, snapshot: { widgets: new Map([[0, [selected]]]) } as unknown as PdfEditSnapshot }
			const store = prepareFormStore(context.swap)

			store.boxes.set(0, [0, 0, 595, 842])
			store.boxes.set(1, [0, 0, 595, 842])
			store.shown.set(0, widgetInfo(space, selected))
			store.set({ kind, selected: { page: 0, id: selected.id } })

			expect(prepareFormKey(key("Enter", { page }), context)).toBe(true)

			return commands.at(-1)?.args
		}
		const radio = widget({ type: "radio", field: "Group1", rect: [100, 700, 114, 714] })
		const centre = [290.5, 414, 304.5, 428]

		expect(select(radio, "radio")).toMatchObject({ page: 0, kind: "radio", group: "Group1", rect: [100, 149, 114, 163] })
		// No room under it.
		expect(select({ ...radio, rect: [100, 5, 114, 19] }, "radio")).toMatchObject({ group: "Group1", rect: centre })
		// As with the pointer, a button on another page, beside another kind of field or of another kind joins none.
		expect(select(radio, "radio", 1)).toMatchObject({ page: 1, group: null, rect: centre })
		expect(select(widget(), "radio")).toMatchObject({ group: null, rect: centre })
		expect(select(radio, "text")).toMatchObject({ kind: "text", group: null })
		expect(commands).toHaveLength(5)
	})

	it("takes Enter without placing a field while the editor has not answered the last change", () => {
		const recorded = recording()
		const context = { ...recorded.context, snapshot: { pending: 1, widgets: new Map() } as unknown as PdfEditSnapshot }
		const store = prepareFormStore(context.swap)

		store.boxes.set(0, [0, 0, 600, 800])
		store.set({ kind: "text", selected: null })

		expect(prepareFormKey(key("Enter"), context)).toBe(true)
		expect(recorded.commands).toHaveLength(0)
	})

	it("nudges, resizes and deletes the selected field, each one command", () => {
		const { context, commands } = recording()
		const store = prepareFormStore(context.swap)
		const space = pageSpace(new PageViewport({ viewBox: [0, 0, 595, 842], scale: 1, rotation: 0 }), 0)

		store.boxes.set(0, [0, 0, 595, 842])
		store.shown.set(0, widgetInfo(space, widget()))
		store.set({ kind: null, selected: { page: 0, id: 7 } })

		expect(prepareFormKey(key("ArrowRight", { shift: true }), context)).toBe(true)
		expect(commands[0]).toEqual({ name: "forms.moveField", args: { page: 0, widget: 7, rect: [110, 120, 270, 142] } })

		expect(prepareFormKey(key("ArrowDown", { alt: true }), context)).toBe(true)
		expect(commands[1]).toEqual({ name: "forms.moveField", args: { page: 0, widget: 7, rect: [100, 120, 260, 143] } })

		expect(prepareFormKey(key("Delete"), context)).toBe(true)
		expect(commands[2]).toEqual({ name: "forms.deleteField", args: { page: 0, widget: 7 } })
		expect(store.get().selected).toBeNull()
	})
})

describe("the Prepare form tool", () => {
	it("is a Fill & Sign mode tool with a bar above the pages and the properties beside them", () => {
		const tool = PDF_TOOLS.find(entry => entry.id === "forms.prepare")

		expect(tool).toMatchObject({ ribbon: { tab: "fillSign" }, toolClass: "content", panelSlot: "top" })
		expect(tool?.Aside).toBeDefined()
		expect(tool === undefined ? null : preview[tool.labelKey]).toBe("Prepare form")
		expect(
			tool?.enabledWhen({
				editable: true,
				online: true,
				tools: { formFill: null, annotate: null, sign: null, visualSign: null, pages: null, content: "signed", security: null }
			})
		).toEqual({ enabled: false, reasonKey: "previewPdfToolSigned" })
	})
})
