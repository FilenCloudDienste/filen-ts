// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react"
import type { PdfCommandResult, PdfWidgetSummary } from "@filen/office/core/pdfedit"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { PageViewport, type PdfEditSessionModel, type PdfEditSnapshot } from "@filen/office/react/pdfedit"
import { fakeToolContext } from "@/tests/support/pdfToolContext"

// Prepare form's page overlay and Field properties pane together: a box's text is committed for its own field when a
// press on the page takes the selection away, a box left as it was changes nothing, and a form with XFA is locked.

vi.mock("react-i18next", async importOriginal => ({
	...(await importOriginal<typeof import("react-i18next")>()),
	useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const toastError = vi.hoisted(() => vi.fn())

vi.mock("sonner", () => ({ toast: { error: toastError, success: vi.fn(), info: vi.fn() } }))

const { FieldPropertiesPane } = await import("@/features/pdf/forms/fieldProperties")
const { PrepareFormOverlay } = await import("@/features/pdf/forms/prepareFormOverlay")
const { prepareFormKey } = await import("@/features/pdf/forms/prepareFormActions")
const { prepareFormStore } = await import("@/features/pdf/forms/prepareForm.logic")

beforeEach(() => {
	toastError.mockClear()
	// jsdom has no pointer capture.
	HTMLElement.prototype.setPointerCapture = () => undefined
})

afterEach(() => {
	cleanup()
	Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture")
})

function widget(overrides: Partial<PdfWidgetSummary>): PdfWidgetSummary {
	return {
		id: 1,
		page: 0,
		rect: [100, 700, 260, 720],
		type: "text",
		field: "First",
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

const FIRST = widget({})
const SECOND = widget({ id: 2, field: "Second", rect: [100, 600, 260, 620] })
// The page is 600 × 800, shown at scale 1 with its corner at the window's.
const ON_FIRST = [150, 90] as const
const ON_SECOND = [150, 190] as const
const ON_PAGE = [400, 500] as const

function setup(widgets: readonly PdfWidgetSummary[], { xfa = "none", refuse }: { xfa?: string; refuse?: string | undefined } = {}) {
	const commands: [string, unknown][] = []
	const session = {
		dispatch: (name: string, args: unknown) => {
			commands.push([name, args])

			if (name === "forms.addField") return Promise.resolve({ created: { page: 0, id: 2 } } as PdfCommandResult)

			return refuse === undefined ? Promise.resolve({} as PdfCommandResult) : Promise.reject(new Error(refuse))
		}
	} as unknown as PdfEditSessionModel
	const context = fakeToolContext({
		edit: change => {
			void change(session)
		},
		snapshot: {
			state: { form: { fields: widgets.length, scripts: false, xfa } },
			widgets: new Map([[0, widgets]])
		} as unknown as PdfEditSnapshot
	})
	const store = prepareFormStore(context.swap)
	const document = {} as PdfDomDocument

	store.set({ kind: null, selected: { page: 0, id: 1 } })
	render(
		<>
			<PrepareFormOverlay
				context={context}
				page={0}
				viewport={new PageViewport({ viewBox: [0, 0, 600, 800], scale: 1, rotation: 0 })}
				widgets={widgets}
				editing
				document={document}
				variant={null}
			/>
			<FieldPropertiesPane
				context={context}
				document={document}
				active
				phone={false}
			/>
		</>
	)

	return { commands, context, store }
}

function type(label: string, value: string): void {
	const box = screen.getByLabelText(label)

	act(() => {
		box.focus()
	})
	fireEvent.change(box, { target: { value } })
}

function press(point: readonly [number, number], type: "pointerDown" | "pointerMove" | "pointerUp" = "pointerDown"): void {
	const surface = screen.getByRole("group")
	const event = createEvent[type](surface, { button: 0, pointerId: 1 })

	// jsdom's pointer events may carry no coordinates.
	Object.defineProperty(event, "clientX", { value: point[0] })
	Object.defineProperty(event, "clientY", { value: point[1] })
	fireEvent(surface, event)
}

const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 0)))

const update = (properties: unknown) => ["forms.updateField", { page: 0, widget: 1, properties }]

describe("text typed in a box, then a press on the page", () => {
	it.each([
		["another field", ON_SECOND, { page: 0, id: 2 }],
		["an empty part of the page", ON_PAGE, null]
	])("commits the box once for its own field: %s", async (_where, point, selected) => {
		const choices = widget({ type: "combobox", options: [{ value: "de", label: "Germany" }] })

		for (const [label, value, properties] of [
			["previewPdfFormDesignTooltip", "Your name", { tooltip: "Your name" }],
			["previewPdfFormDesignName", "Given", { name: "Given" }],
			[
				"previewPdfFormDesignOptions",
				"Germany\nFrance",
				{
					options: [
						{ value: "de", label: "Germany" },
						{ value: "France", label: "France" }
					]
				}
			]
		] as const) {
			const { commands, store } = setup([choices, SECOND])

			type(label, value)
			press(point)
			await settle()

			expect(store.get().selected).toEqual(selected)
			expect(commands).toEqual([update(properties)])
			cleanup()
		}

		expect(toastError).not.toHaveBeenCalled()
	})

	it("says why a name or export value was refused when its box is gone, and beside the box while it is there", async () => {
		const { commands } = setup([FIRST, SECOND])

		type("previewPdfFormDesignName", "a.b")
		press(ON_FIRST)
		await settle()

		expect(screen.getByText("previewPdfFormDesignNamePeriod")).toBeDefined()
		expect(toastError).not.toHaveBeenCalled()

		act(() => {
			screen.getByLabelText("previewPdfFormDesignName").focus()
		})
		press(ON_SECOND)
		await settle()

		expect(toastError).toHaveBeenCalledExactlyOnceWith("previewPdfFormDesignNamePeriod")
		expect(commands).toEqual([])
		cleanup()
		toastError.mockClear()

		setup([widget({ type: "checkbox", onState: "Yes", exportValue: "Yes" }), SECOND])
		type("previewPdfFormDesignExportValue", "Off")
		press(ON_PAGE)
		await settle()

		expect(toastError).toHaveBeenCalledExactlyOnceWith("previewPdfFormDesignExportInvalid")
	})

	it("says that the name is taken when the editor refuses it after the box is gone", async () => {
		const { commands } = setup([FIRST, SECOND], { refuse: "forms.nameTaken" })

		type("previewPdfFormDesignName", "Second")
		press(ON_SECOND)
		await settle()

		expect(commands).toEqual([update({ name: "Second" })])
		expect(toastError).toHaveBeenCalledExactlyOnceWith("previewPdfFormDesignNameTaken")
	})

	it.each([
		["a.b", undefined, "previewPdfFormDesignNamePeriod"],
		["Second", "forms.nameTaken", "previewPdfFormDesignNameTaken"]
	])("says why the name %s was refused when the press places a group's next radio button", async (name, refuse, message) => {
		const { store } = setup([widget({ type: "radio" }), widget({ id: 2, type: "radio", rect: SECOND.rect })], { refuse })

		act(() => {
			store.set({ ...store.get(), kind: "radio" })
		})
		type("previewPdfFormDesignName", name)
		press(ON_PAGE)
		await settle()
		press(ON_PAGE, "pointerUp")
		await settle()

		expect(store.get()).toEqual({ kind: "radio", selected: { page: 0, id: 2 } })
		expect(toastError).toHaveBeenCalledExactlyOnceWith(message)
	})
})

describe("boxes left as they were", () => {
	it("change nothing in a field whose name, choices or limit the pane would write differently", async () => {
		const options = [
			{ value: " ", label: " " },
			{ value: "IL", label: "Springfield" },
			{ value: "MA", label: "Springfield" }
		]
		const { commands } = setup([widget({ type: "combobox", field: "Country ", options, selected: ["MA"] })])

		for (const label of ["previewPdfFormDesignName", "previewPdfFormDesignTooltip", "previewPdfFormDesignOptions"]) {
			const box = screen.getByLabelText(label)

			act(() => {
				box.focus()
			})
			act(() => {
				box.blur()
			})
		}

		await settle()
		expect(commands).toEqual([])

		type("previewPdfFormDesignName", "Land")
		act(() => {
			screen.getByLabelText("previewPdfFormDesignName").blur()
		})
		await settle()
		expect(commands).toEqual([update({ name: "Land" })])
	})

	it("keep a character limit above what the pane takes", async () => {
		const { commands } = setup([widget({ maxLength: 200_000 })])
		const box = screen.getByLabelText("previewPdfFormDesignMaxLength")

		act(() => {
			box.focus()
		})
		act(() => {
			box.blur()
		})
		await settle()
		expect(commands).toEqual([])
	})
})

describe("a form with XFA", () => {
	const drag = async () => {
		press(ON_FIRST)
		press([190, 130], "pointerMove")
		press([190, 130], "pointerUp")
		await settle()
	}

	it("shows a field's properties without letting any change, by pane, drag or key", async () => {
		const { commands, context, store } = setup([FIRST, SECOND], { xfa: "hybrid" })

		for (const role of ["textbox", "switch"]) {
			for (const control of screen.getAllByRole(role)) {
				expect(control.hasAttribute("disabled") || control.getAttribute("aria-disabled") === "true").toBe(true)
			}
		}

		expect(screen.getByRole("button", { name: "previewPdfFormDesignDelete" })).toHaveProperty("disabled", true)
		expect(screen.queryByText("previewPdfFormDesignLocked")).toBeNull()

		await drag()
		prepareFormKey({ kind: "down", key: "ArrowRight", shift: false, alt: false, page: 0 }, context)
		prepareFormKey({ kind: "down", key: "Delete", shift: false, alt: false, page: 0 }, context)

		expect(commands).toEqual([])
		expect(store.get().selected).toEqual({ page: 0, id: 1 })

		press(ON_SECOND)
		expect(store.get().selected).toEqual({ page: 0, id: 2 })
	})

	it("is what stops them: the same drag moves a field of a form without", async () => {
		const { commands } = setup([FIRST, SECOND])

		await drag()

		expect(commands).toEqual([["forms.moveField", { page: 0, widget: 1, rect: [140, 120, 300, 140] }]])
	})
})
