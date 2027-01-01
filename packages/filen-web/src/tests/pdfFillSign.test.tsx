// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { MupdfPdfDocument, PageViewport, type PdfEditSessionModel, type PdfEditSnapshot } from "@filen/office/react/pdfedit"
import type { PdfWidgetSummary } from "@filen/office/core/pdfedit"
import type { PdfEditPhase, PdfEditSwap } from "@/features/pdf/session/swap"
import { fakeInstance } from "@/tests/support/fakeInstance"
import { fakeToolContext } from "@/tests/support/pdfToolContext"
import "@/lib/i18n"

// Forms and Fill & Sign on the page: the field controls follow the hardening contract (opaque names shared by a radio
// group across pages, never type=password, a password field masked and refusing typing), commit one step per edit;
// the save gate asks before dropping XFA and warns about empty required fields; the Fill & Sign overlay places by
// pointer and by keyboard in MuPDF's page space.

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))
vi.mock("@/features/office/lib/officeSettings", () => ({ useOfficeSettings: () => ({ authorName: "Jane Doe" }) }))

const { PdfFieldOverlay } = await import("@/features/pdf/session/fieldOverlay")
const { combSpacing, controlField, engineFields, fieldEmpty, formOverlaySession, pdfjsFields } =
	await import("@/features/pdf/session/fieldOverlay.logic")
const { pdfFormSaveGate } = await import("@/features/pdf/forms/formSave")
const { FillSignOverlay, FillSignTextPanel, FillSignToolOverlay } = await import("@/features/pdf/fillSign/fillSignPlacement")
const { setFillTextChoice } = await import("@/features/pdf/fillSign/fillSignChoice")
const { FILL_SIGN_TOOLS } = await import("@/features/pdf/tools/fillSign.tool")
const { PdfLiveRegion } = await import("@/features/pdf/tools/pdfLiveRegion")
const { markSize, pageBox, signatureSize, textBox } = await import("@/features/pdf/fillSign/fillSign.logic")

afterEach(cleanup)

const ANNOTATIONS: Record<number, unknown[]> = {
	1: [
		{
			subtype: "Widget",
			id: "10R",
			fieldType: "Tx",
			fieldName: "name",
			alternativeText: "Full name",
			rect: [72, 740, 300, 760],
			fieldValue: ""
		},
		{
			subtype: "Widget",
			id: "11R",
			fieldType: "Tx",
			fieldName: "password",
			alternativeText: "Password",
			password: true,
			rect: [72, 570, 300, 590],
			fieldValue: ""
		},
		{
			subtype: "Widget",
			id: "12R",
			fieldType: "Btn",
			radioButton: true,
			fieldName: "choice",
			alternativeText: "Choice",
			buttonValue: "A",
			rect: [72, 450, 88, 466],
			fieldValue: "Off"
		},
		{
			subtype: "Widget",
			id: "13R",
			fieldType: "Ch",
			combo: true,
			fieldFlags: 1 << 18,
			fieldName: "city",
			alternativeText: "City",
			rect: [72, 380, 240, 400],
			fieldValue: [],
			options: [{ exportValue: "Berlin", displayValue: "Berlin" }]
		}
	],
	2: [
		{
			subtype: "Widget",
			id: "20R",
			fieldType: "Btn",
			radioButton: true,
			fieldName: "choice",
			alternativeText: "Choice",
			buttonValue: "B",
			rect: [72, 740, 88, 756],
			fieldValue: "Off"
		}
	]
}

function pdfjsDocument(): PdfDomDocument {
	return {
		numPages: 2,
		getPage: (page: number) => Promise.resolve({ getAnnotations: () => Promise.resolve(ANNOTATIONS[page] ?? []) })
	} as unknown as PdfDomDocument
}

function fakeSession() {
	const dispatch = vi.fn((_command: string, _args: unknown) => Promise.resolve({ pages: [], state: {}, widgets: [] }))

	// Fill & Sign text lays its text out first in the engine; here it goes straight to dispatch.
	return { dispatch, session: { dispatch, dispatchText: dispatch } as unknown as PdfEditSessionModel }
}

function fakeSwap(session: PdfEditSessionModel) {
	return {
		prefetch: vi.fn(),
		warm: vi.fn(),
		withSession: vi.fn(),
		edit: vi.fn((change: (session: PdfEditSessionModel) => Promise<unknown>) => {
			void change(session)
		})
	}
}

const VIEWPORT = new PageViewport({ viewBox: [0, 0, 612, 792], scale: 1, rotation: 0 })

describe("form field controls", () => {
	it("are hardened, group radio buttons across pages and commit one step per edit", async () => {
		const { dispatch, session } = fakeSession()
		const swap = fakeSwap(session)
		const document = pdfjsDocument()
		const overlay = (page: number) => (
			<PdfFieldOverlay
				document={document}
				page={page}
				viewport={VIEWPORT}
				swap={swap as never}
				snapshot={null}
				starting={false}
				editable
			/>
		)

		const { container } = render(
			<div>
				{overlay(1)}
				{overlay(2)}
			</div>
		)

		const name = await screen.findByRole("textbox", { name: "Full name" })
		const password = screen.getByRole("textbox", { name: "Password" })
		const radios = screen.getAllByRole("radio", { name: "Choice" })
		const city = screen.getByRole("combobox", { name: "City" })

		expect(container.querySelector("form, input[type=password]")).toBeNull()
		expect(name.getAttribute("name")).toMatch(/^pdfField-\d+$/u)
		expect(name.getAttribute("autocomplete")).toBe("off")
		expect(name.getAttribute("data-1p-ignore")).toBe("true")
		expect(password.getAttribute("type")).toBe("text")
		expect(password.hasAttribute("readonly")).toBe(true)
		expect(password.className).toContain("fo-pdf-masked")
		expect(radios).toHaveLength(2)
		expect(radios[0]?.getAttribute("name")).toBe(radios[1]?.getAttribute("name"))
		expect(city.getAttribute("list")).toBe(`${city.id}-options`)

		fireEvent.change(name, { target: { value: "Ada" } })
		expect(swap.warm).toHaveBeenCalled()
		fireEvent.keyDown(name, { key: "Enter" })
		expect(dispatch).toHaveBeenLastCalledWith("forms.setField", { page: 0, widget: 10, value: { kind: "text", text: "Ada" } })

		const second = radios[1]

		if (second === undefined) throw new Error("no radio")

		fireEvent.click(second)
		expect(dispatch).toHaveBeenLastCalledWith("forms.setField", { page: 1, widget: 20, value: { kind: "radio" } })
		// Shown as clicked until the editor draws it (this fake never does).
		expect(second).toHaveProperty("checked", true)

		// Typing into the password field is refused: nothing is dispatched.
		const before = dispatch.mock.calls.length

		fireEvent.keyDown(password, { key: "s" })
		expect(dispatch.mock.calls.length).toBe(before)
	})
})

describe("a clicked radio button the editor refuses", () => {
	it("springs back to the document's state", async () => {
		const refused = vi.fn(() => Promise.reject(new Error("refused")))
		const session = { dispatch: refused } as unknown as PdfEditSessionModel
		const swap = {
			prefetch: vi.fn(),
			warm: vi.fn(),
			withSession: vi.fn(),
			edit: vi.fn((change: (session: PdfEditSessionModel) => Promise<unknown>) => {
				void change(session).catch(() => undefined)
			})
		}

		render(
			<PdfFieldOverlay
				document={pdfjsDocument()}
				page={1}
				viewport={VIEWPORT}
				swap={swap as never}
				snapshot={null}
				starting={false}
				editable
			/>
		)

		const radio = await screen.findByRole("radio", { name: "Choice" })

		fireEvent.click(radio)
		expect(refused).toHaveBeenCalledTimes(1)
		await waitFor(() => {
			expect(radio).toHaveProperty("checked", false)
		})
	})
})

const TEXT_WIDGET: PdfWidgetSummary = {
	id: 10,
	page: 0,
	rect: [72, 740, 300, 760],
	type: "text",
	field: "amount",
	label: "Amount",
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
	locked: false
}

// The overlay over the editor's document, drawn with what the editor holds; changes run when `run` says so.
function engineOverlay(widgets: readonly PdfWidgetSummary[] = [TEXT_WIDGET]) {
	const document = Object.create(MupdfPdfDocument.prototype) as MupdfPdfDocument
	const queued: { readonly change: (session: PdfEditSessionModel) => Promise<unknown>; readonly dropped: (() => void) | undefined }[] = []
	const dispatch = vi.fn((_command: string, _args: unknown): Promise<unknown> => Promise.resolve(null))
	const session = { dispatch } as unknown as PdfEditSessionModel
	const edit = vi.fn((change: (session: PdfEditSessionModel) => Promise<unknown>, dropped?: () => void) => {
		queued.push({ change, dropped })
	})
	const swap = { prefetch: vi.fn(), warm: vi.fn(), withSession: vi.fn(), edit }
	const overlay = (values: Readonly<Record<number, Partial<PdfWidgetSummary>>> = {}, key = "page") => (
		<PdfFieldOverlay
			key={key}
			document={document}
			page={1}
			viewport={VIEWPORT}
			swap={swap as never}
			snapshot={
				{
					document,
					state: {},
					widgets: new Map([[0, widgets.map(widget => ({ ...widget, ...values[widget.id] }))]]),
					pending: 0,
					touched: []
				} as unknown as PdfEditSnapshot
			}
			starting={false}
			editable
		/>
	)
	const run = (): Promise<void> =>
		act(async () => {
			for (const { change } of queued.splice(0)) await change(session).catch(() => undefined)
		})
	const drop = (): void => {
		act(() => {
			for (const { dropped } of queued.splice(0)) dropped?.()
		})
	}

	return { overlay, dispatch, edit, form: formOverlaySession(swap), run, drop }
}

const amount = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Amount" })

describe("typed text the editor stores differently", () => {
	it.each(["leaving the field", "Enter", "a save", "a save after the page was drawn anew"])(
		"shows the stored value after %s",
		async how => {
			const { overlay, dispatch, edit, form, run } = engineOverlay()
			const { rerender } = render(overlay())

			fireEvent.change(amount(), { target: { value: "12,5" } })
			expect(amount().value).toBe("12,5")

			if (how === "leaving the field") fireEvent.blur(amount())
			else if (how === "Enter") fireEvent.keyDown(amount(), { key: "Enter" })
			else {
				if (how !== "a save") rerender(overlay({}, "again"))

				void form.commitDrafts(edit)
			}

			// Shown until the editor drew it.
			expect(amount().value).toBe("12,5")
			rerender(overlay({ 10: { value: "12.5" } }))
			await run()

			expect(dispatch).toHaveBeenCalledTimes(1)
			expect(amount().value).toBe("12.5")
			expect(amount().classList.contains("bg-white")).toBe(false)
			expect(form.drafted()).toBe(false)

			// Undone: the field follows, and neither leaving it nor a save sets it again.
			rerender(overlay({ 10: { value: "" } }))
			expect(amount().value).toBe("")
			fireEvent.blur(amount())
			await form.commitDrafts(edit)
			await run()
			expect(dispatch).toHaveBeenCalledTimes(1)
		}
	)

	it("goes from a control drawn anew while its commit ran", async () => {
		const { overlay, form, run } = engineOverlay()
		const { rerender } = render(overlay())

		fireEvent.change(amount(), { target: { value: "12,5" } })
		fireEvent.blur(amount())
		rerender(overlay({ 10: { value: "12.5" } }, "again"))
		expect(amount().value).toBe("12,5")

		await run()
		expect(amount().value).toBe("12.5")
		expect(form.drafted()).toBe(false)
	})

	it("stays typed when the editor refuses it, and when more was typed meanwhile", async () => {
		const { overlay, dispatch, form, run } = engineOverlay()

		render(overlay())
		dispatch.mockRejectedValueOnce(new Error("refused"))
		fireEvent.change(amount(), { target: { value: "x" } })
		fireEvent.blur(amount())
		await run()
		expect(amount().value).toBe("x")
		expect(form.drafted()).toBe(true)

		fireEvent.change(amount(), { target: { value: "1" } })
		fireEvent.keyDown(amount(), { key: "Enter" })
		fireEvent.change(amount(), { target: { value: "12" } })
		await run()
		expect(amount().value).toBe("12")
		expect(form.drafted()).toBe(true)
	})

	it("is no draft once typed back to the field's value, unless another text is on its way", async () => {
		const { overlay, dispatch, form, run } = engineOverlay([{ ...TEXT_WIDGET, value: "7" }])

		render(overlay())
		fireEvent.change(amount(), { target: { value: "78" } })
		expect(form.drafted()).toBe(true)
		fireEvent.change(amount(), { target: { value: "7" } })
		expect(form.drafted()).toBe(false)

		fireEvent.change(amount(), { target: { value: "78" } })
		fireEvent.keyDown(amount(), { key: "Enter" })
		fireEvent.change(amount(), { target: { value: "7" } })
		fireEvent.blur(amount())
		await run()
		expect(dispatch.mock.calls.map(call => (call[1] as { value: unknown }).value)).toEqual([
			{ kind: "text", text: "78" },
			{ kind: "text", text: "7" }
		])
	})
})

describe("discarding the changes", () => {
	it("shows the document's values again, also on a page drawn anew", () => {
		const { overlay, form } = engineOverlay()
		const { rerender } = render(overlay())

		fireEvent.change(amount(), { target: { value: "typed" } })
		act(() => {
			form.discard()
		})
		expect(amount().value).toBe("")

		rerender(overlay({}, "again"))
		expect(amount().value).toBe("")
		expect(form.drafted()).toBe(false)
	})
})

describe("the focus of a field whose page is drawn anew", () => {
	function remount(meanwhile: () => void): void {
		const { overlay } = engineOverlay()
		const frame = (shown: boolean) => (
			<div>
				<div
					tabIndex={-1}
					data-testid="popup"
				>
					{shown ? overlay() : null}
				</div>
				<input aria-label="Find" />
			</div>
		)
		const { rerender } = render(frame(true))

		amount().focus()
		rerender(frame(false))
		act(meanwhile)
		rerender(frame(true))
	}

	it("comes back from the page or the dialog around it", () => {
		remount(() => {
			;(document.activeElement as HTMLElement | null)?.blur()
		})
		expect(document.activeElement).toBe(amount())
		cleanup()

		remount(() => {
			screen.getByTestId("popup").focus()
		})
		expect(document.activeElement).toBe(amount())
	})

	it("stays where the user went meanwhile", () => {
		remount(() => {
			screen.getByRole("textbox", { name: "Find" }).focus()
		})
		expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Find" }))
	})
})

describe("keys of an input method in a text field", () => {
	it.each([
		{ multiline: false, ime: { isComposing: true } },
		{ multiline: false, ime: { keyCode: 229 } },
		{ multiline: true, ime: { isComposing: true } },
		{ multiline: true, ime: { keyCode: 229 } }
	])("neither commit nor take the text back: %o", ({ multiline, ime }) => {
		const { overlay, edit } = engineOverlay([{ ...TEXT_WIDGET, multiline }])

		render(overlay())
		fireEvent.change(amount(), { target: { value: "とう" } })
		fireEvent.keyDown(amount(), { key: "Escape", ...ime })
		expect(amount().value).toBe("とう")
		fireEvent.keyDown(amount(), { key: "Enter", ctrlKey: true, ...ime })
		expect(edit).not.toHaveBeenCalled()

		// The same keys of the keyboard act.
		fireEvent.keyDown(amount(), { key: "Enter", ctrlKey: true })
		expect(edit).toHaveBeenCalledTimes(1)
		fireEvent.keyDown(amount(), { key: "Escape" })
		expect(amount().value).toBe("")
	})
})

describe("a choice the editor never applied", () => {
	const COUNTRY: PdfWidgetSummary = {
		...TEXT_WIDGET,
		type: "combobox",
		label: "Country",
		options: [
			{ value: "DE", label: "Germany" },
			{ value: "FR", label: "France" }
		]
	}
	const country = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "Country" })

	it("goes back to the document's value when dropped or refused", async () => {
		const { overlay, dispatch, run, drop } = engineOverlay([COUNTRY])

		render(overlay())
		fireEvent.change(country(), { target: { value: "DE" } })
		expect(country().value).toBe("DE")
		drop()
		expect(country().value).toBe("")

		dispatch.mockRejectedValueOnce(new Error("refused"))
		fireEvent.change(country(), { target: { value: "DE" } })
		await run()
		expect(country().value).toBe("")
	})

	it("leaves a later choice shown", async () => {
		const { overlay, dispatch, run } = engineOverlay([COUNTRY])

		render(overlay())
		dispatch.mockRejectedValueOnce(new Error("refused"))
		fireEvent.change(country(), { target: { value: "DE" } })
		fireEvent.change(country(), { target: { value: "FR" } })
		await run()
		expect(country().value).toBe("FR")
	})

	describe("in a list box", () => {
		const list = () => screen.getByRole<HTMLSelectElement>("listbox", { name: "Country" })

		it("leaves nothing chosen where the document has nothing", async () => {
			const { overlay, dispatch, edit, run, drop } = engineOverlay([{ ...COUNTRY, type: "listbox" }])
			render(overlay())

			expect(list().selectedIndex).toBe(-1)
			fireEvent.change(list(), { target: { value: "FR" } })
			expect(list().value).toBe("FR")
			drop()
			expect(list().selectedIndex).toBe(-1)

			dispatch.mockRejectedValueOnce(new Error("refused"))
			fireEvent.change(list(), { target: { value: "FR" } })
			await run()
			expect(list().selectedIndex).toBe(-1)

			// Dropped at once: the editor is gone already.
			edit.mockImplementationOnce((_change, dropped) => dropped?.())
			fireEvent.change(list(), { target: { value: "FR" } })
			expect(list().selectedIndex).toBe(-1)
		})

		it("shows a choice, and nothing once it is undone", async () => {
			const { overlay, run } = engineOverlay([{ ...COUNTRY, type: "listbox" }])
			const { rerender } = render(overlay())

			fireEvent.change(list(), { target: { value: "DE" } })
			rerender(overlay({ 10: { value: "DE", selected: ["DE"] } }))
			await run()
			expect(list().value).toBe("DE")
			rerender(overlay())
			expect(list().selectedIndex).toBe(-1)
		})

		it("goes back to the document's choice", () => {
			const { overlay, edit, drop } = engineOverlay([{ ...COUNTRY, type: "listbox", value: "DE", selected: ["DE"] }])

			render(overlay())
			fireEvent.change(list(), { target: { value: "FR" } })
			drop()
			expect(list().value).toBe("DE")

			edit.mockImplementationOnce((_change, dropped) => dropped?.())
			fireEvent.change(list(), { target: { value: "FR" } })
			expect(list().value).toBe("DE")
		})
	})
})

describe("a radio group after a save warned about empty required fields", () => {
	const buttons = ["A", "B", "C"].map((onState, index): PdfWidgetSummary => ({
		...TEXT_WIDGET,
		id: 30 + index,
		type: "radio",
		field: "group",
		label: "Group",
		value: "Off",
		onState,
		required: true
	}))

	it("marks its buttons only while it is unanswered", () => {
		const { overlay, form } = engineOverlay(buttons)
		const { rerender } = render(overlay())
		const marked = () => screen.getAllByRole("radio").map(radio => radio.getAttribute("aria-invalid"))

		act(() => {
			form.warnRequired()
		})
		expect(marked()).toEqual(["true", "true", "true"])

		rerender(overlay({ 30: { value: "B" }, 31: { value: "B" }, 32: { value: "B" } }))
		expect(marked()).toEqual(["false", "false", "false"])
	})
})

describe("an overlay over the editor's document", () => {
	it("asks for its page on every snapshot, also while its widgets are held", () => {
		// The editor's document (only its class is read here).
		const document = Object.create(MupdfPdfDocument.prototype) as MupdfPdfDocument
		const want = vi.fn()
		const session = { want } as unknown as PdfEditSessionModel
		const swap = {
			prefetch: vi.fn(),
			warm: vi.fn(),
			edit: vi.fn(),
			withSession: vi.fn((use: (session: PdfEditSessionModel) => void) => {
				use(session)
			})
		}
		const snapshotOf = (): PdfEditSnapshot =>
			({ document, state: {}, widgets: new Map([[2, []]]), pending: 0, touched: [] }) as unknown as PdfEditSnapshot
		const overlay = (snapshot: PdfEditSnapshot) => (
			<PdfFieldOverlay
				document={document}
				page={3}
				viewport={VIEWPORT}
				swap={swap as never}
				snapshot={snapshot}
				starting={false}
				editable
			/>
		)

		const { rerender } = render(overlay(snapshotOf()))

		// Held: no read, but the page is named again so an undo or redo answers its widgets.
		expect(want).toHaveBeenCalledTimes(1)
		expect(want).toHaveBeenLastCalledWith([2])

		rerender(overlay(snapshotOf()))
		expect(want).toHaveBeenCalledTimes(2)
		expect(want).toHaveBeenLastCalledWith([2])
	})
})

describe("form fields from either engine", () => {
	it("reads choices, flags and the editable combo box", () => {
		const fields = pdfjsFields(ANNOTATIONS[1] ?? [])

		expect(fields.map(field => [field.id, field.kind, field.name])).toEqual([
			[10, "text", "name"],
			[11, "text", "password"],
			[12, "radio", "choice"],
			[13, "combo", "city"]
		])
		expect(fields[1]).toMatchObject({ password: true })
		expect(fields[3]).toMatchObject({ editable: true, options: [{ value: "Berlin", label: "Berlin" }], selected: [] })

		const city = fields[3]

		if (city === undefined) throw new Error("no city")

		// An editable combo box is a text input; a password field is read-only.
		expect(controlField(city).kind).toBe("text")
		expect(controlField({ ...city, kind: "text", password: true }).readOnly).toBe(true)
		expect(fieldEmpty(city)).toBe(true)
		expect(combSpacing(120, 6, 10)).toEqual({ letterSpacing: 14, paddingLeft: 7 })
	})

	it("takes the editor's widgets in their order, locked ones read-only", () => {
		const widget: PdfWidgetSummary = {
			id: 9,
			page: 0,
			rect: [0, 0, 10, 10],
			type: "listbox",
			field: "toppings",
			label: "Toppings",
			tooltip: "",
			value: "Ham",
			selected: ["Ham", "Olives"],
			onState: null,
			exportValue: null,
			options: [
				{ value: "Ham", label: "Ham" },
				{ value: "Olives", label: "Olives" }
			],
			maxLength: 0,
			readOnly: false,
			required: true,
			multiline: false,
			password: false,
			comb: false,
			multiSelect: true,
			editable: false,
			hidden: false,
			locked: true
		}

		expect(engineFields([widget])).toEqual([
			expect.objectContaining({ id: 9, kind: "list", selected: ["Ham", "Olives"], multiSelect: true, readOnly: true, required: true })
		])
	})
})

describe("the form's save gate", () => {
	function gateSession(xfa: string, required: number) {
		const state = { form: { fields: 3, scripts: false, xfa } }
		const dispatch = vi.fn(() => {
			state.form.xfa = "none"

			return Promise.resolve({})
		})
		const call = vi.fn(() => Promise.resolve({ count: required, first: null }))

		return { dispatch, call, session: { getSnapshot: () => ({ state }), dispatch, engine: { call } } as unknown as PdfEditSessionModel }
	}

	it("asks before dropping a hybrid form's XFA, then removes it as a step", async () => {
		const { dispatch, session } = gateSession("hybrid", 0)
		const askXfa = vi.fn(() => Promise.resolve("copy" as const))

		expect(await pdfFormSaveGate(session, "version", { askXfa, warnRequired: vi.fn() })).toBe("copy")
		expect(dispatch).toHaveBeenCalledWith("forms.removeXfa", {})

		// Asked once: the next save goes straight through.
		expect(await pdfFormSaveGate(session, "version", { askXfa, warnRequired: vi.fn() })).toBe("version")
		expect(askXfa).toHaveBeenCalledTimes(1)
	})

	it("cancels without changing anything, and warns about empty required fields", async () => {
		const cancelled = gateSession("hybrid", 2)

		expect(
			await pdfFormSaveGate(cancelled.session, "version", { askXfa: () => Promise.resolve("cancel"), warnRequired: vi.fn() })
		).toBe("cancel")
		expect(cancelled.dispatch).not.toHaveBeenCalled()

		const plain = gateSession("none", 2)
		const warnRequired = vi.fn()

		expect(await pdfFormSaveGate(plain.session, "copy", { askXfa: vi.fn(), warnRequired })).toBe("copy")
		expect(warnRequired).toHaveBeenCalledWith(2)
	})
})

describe("Fill & Sign tools", () => {
	it("offers signatures and initials by their own kind of change, apart from certificate signing", () => {
		const policy = (visualSign: "signed" | null, annotate: "restricted" | "signed") => ({
			editable: true,
			online: true,
			tools: { formFill: null, annotate, sign: null, visualSign, pages: null, content: null, security: null }
		})

		for (const id of ["fillSign.signature", "fillSign.initials"]) {
			const tool = FILL_SIGN_TOOLS.find(entry => entry.id === id)

			expect(tool?.enabledWhen(policy("signed", "signed"))).toEqual({ enabled: false, reasonKey: "previewPdfToolSigned" })
			expect(tool?.enabledWhen(policy(null, "restricted"))).toEqual({ enabled: true })
		}
	})
})

describe("Fill & Sign placement", () => {
	it("sizes marks, signatures and text, in MuPDF's page space", () => {
		expect(markSize("check")).toEqual({ width: 14, height: 14 })
		expect(signatureSize({ kind: "image", png: new Uint8Array(), width: 300, height: 100 }, "signature")).toEqual({
			width: 160,
			height: 160 / 3
		})
		// Tall initials are capped by height.
		expect(signatureSize({ kind: "image", png: new Uint8Array(), width: 100, height: 100 }, "initials")).toEqual({
			width: 40,
			height: 40
		})
		expect(pageBox({ x: 10, y: 700, width: 20, height: 30 }, 792)).toEqual([10, 62, 30, 92])
		expect(textBox({ x: 10, y: 700, width: 160, height: 20 }, [100, 50], 12)).toMatchObject({ x: 10, y: 720 - 32.8 })
	})

	function renderOverlay(mode: Parameters<typeof FillSignOverlay>[0]["mode"]) {
		const { dispatch, session } = fakeSession()
		const finish = vi.fn()
		const context = fakeToolContext({
			finish,
			edit: vi.fn((change: (session: PdfEditSessionModel) => Promise<unknown>) => {
				void change(session)
			})
		})

		render(
			<div style={{ position: "relative", width: 612, height: 792 }}>
				<PdfLiveRegion owner={context.swap} />
				<FillSignOverlay
					mode={mode}
					context={context}
					page={1}
					viewport={VIEWPORT}
					widgets={null}
					editing
					document={pdfjsDocument()}
					variant={null}
				/>
			</div>
		)

		return { dispatch, finish, surface: screen.getByRole("application", { name: "Place on page 2" }) }
	}

	it("places a mark where clicked, centred", () => {
		const { dispatch, surface } = renderOverlay({ kind: "mark", mark: "check" })

		fireEvent.click(surface, { clientX: 100, clientY: 100 })
		expect(dispatch).toHaveBeenCalledWith("fillSign.mark", {
			page: 1,
			box: [93, 93, 107, 107],
			mark: "check",
			color: [0, 0, 0],
			author: "Jane Doe"
		})
	})

	it("places from the keyboard: Enter at the centre, arrows move, Enter places; Escape ends the tool", async () => {
		const { dispatch, finish, surface } = renderOverlay({ kind: "mark", mark: "cross" })

		act(() => {
			surface.focus()
		})
		fireEvent.keyDown(surface, { key: "Enter" })
		await waitFor(() => {
			expect(screen.getByRole("status").textContent).toContain("pt")
		})
		fireEvent.keyDown(surface, { key: "ArrowRight", shiftKey: true })
		fireEvent.keyDown(surface, { key: "Enter" })
		// 12 pt centred on the page centre (306, 396), moved 10 pt right.
		expect(dispatch).toHaveBeenCalledWith("fillSign.mark", expect.objectContaining({ box: [310, 390, 322, 402], mark: "cross" }))

		fireEvent.keyDown(surface, { key: "Escape" })
		expect(finish).toHaveBeenCalled()
	})

	it("keeps the focused page through a switch between its tools, dropping a keyboard placement begun with the last", () => {
		const { dispatch, session } = fakeSession()
		const base = fakeToolContext({
			edit: vi.fn((change: (session: PdfEditSessionModel) => Promise<unknown>) => {
				void change(session)
			})
		})
		const overlay = (activeTool: string) => (
			<FillSignToolOverlay
				context={{ ...base, activeTool }}
				page={1}
				viewport={VIEWPORT}
				widgets={null}
				editing
				document={pdfjsDocument()}
				variant={null}
			/>
		)
		const { rerender } = render(overlay("fillSign.check"))
		const surface = screen.getByRole("application", { name: "Place on page 2" })

		act(() => {
			surface.focus()
		})
		fireEvent.keyDown(surface, { key: "Enter" })
		rerender(overlay("fillSign.cross"))

		expect(screen.getByRole("application", { name: "Place on page 2" })).toBe(surface)
		expect(document.activeElement).toBe(surface)
		// The check's placement was dropped: Enter starts a new one (the cross's), and the next Enter places a cross.
		fireEvent.keyDown(surface, { key: "Enter" })
		expect(dispatch).not.toHaveBeenCalled()
		fireEvent.keyDown(surface, { key: "Enter" })
		expect(dispatch).toHaveBeenCalledWith("fillSign.mark", expect.objectContaining({ mark: "cross" }))
	})

	it("opens a text box where clicked and adds the text on Enter", async () => {
		const { dispatch, surface } = renderOverlay({ kind: "text" })

		fireEvent.click(surface, { clientX: 300, clientY: 200 })

		const editor = await screen.findByRole("textbox", { name: "Text to add" })

		fireEvent.change(editor, { target: { value: "Signed in Berlin" } })
		fireEvent.keyDown(editor, { key: "Enter" })
		expect(dispatch).toHaveBeenCalledWith(
			"fillSign.text",
			expect.objectContaining({ page: 1, text: "Signed in Berlin", font: "sans", size: 12, author: "Jane Doe" })
		)
	})

	// The preview overlay would take a focus lost to nothing, and its Escape closes the file.
	it.each(["Enter", "Escape"])("gives the page the focus back once %s closed the text box", async key => {
		const { surface } = renderOverlay({ kind: "text" })

		fireEvent.click(surface, { clientX: 300, clientY: 200 })

		const editor = await screen.findByRole("textbox", { name: "Text to add" })

		expect(document.activeElement).toBe(editor)
		fireEvent.change(editor, { target: { value: "Signed" } })
		fireEvent.keyDown(editor, { key })

		await waitFor(() => {
			expect(document.activeElement).toBe(surface)
		})
	})

	it("leaves an input method its Enter and Escape", async () => {
		const { dispatch, surface } = renderOverlay({ kind: "text" })

		fireEvent.click(surface, { clientX: 300, clientY: 200 })

		const editor = await screen.findByRole("textbox", { name: "Text to add" })

		fireEvent.change(editor, { target: { value: "Signed" } })
		fireEvent.keyDown(editor, { key: "Escape", isComposing: true, keyCode: 229 })
		// Safari's confirming Enter comes after the composition.
		fireEvent.keyDown(editor, { key: "Enter", isComposing: false, keyCode: 229 })
		expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text to add" }).value).toBe("Signed")
		expect(dispatch).not.toHaveBeenCalled()

		fireEvent.keyDown(editor, { key: "Escape" })
		expect(screen.queryByRole("textbox", { name: "Text to add" })).toBeNull()
	})

	describe("text whose page goes away while it is typed", () => {
		async function typed(kind: "editing" | "view" = "editing") {
			const { dispatch, session } = fakeSession()
			const context = fakeToolContext({
				swap: fakeInstance<PdfEditSwap>({ getSnapshot: () => ({ kind }) as PdfEditPhase }),
				edit: change => {
					void change(session)
				}
			})
			const view = render(
				<FillSignOverlay
					mode={{ kind: "text" }}
					context={context}
					page={1}
					viewport={VIEWPORT}
					widgets={null}
					editing
					document={pdfjsDocument()}
					variant={null}
				/>
			)

			fireEvent.click(screen.getByRole("application", { name: "Place on page 2" }), { clientX: 300, clientY: 200 })

			const editor = await screen.findByRole("textbox", { name: "Text to add" })

			fireEvent.change(editor, { target: { value: "Signed" } })

			return { dispatch, editor, unmount: view.unmount }
		}

		it("is added", async () => {
			const { dispatch, unmount } = await typed()

			unmount()
			expect(dispatch).toHaveBeenCalledTimes(1)
			expect(dispatch).toHaveBeenCalledWith("fillSign.text", expect.objectContaining({ page: 1, text: "Signed" }))
		})

		it("is not added after Escape, nor twice after it ended in the same event", async () => {
			for (const [key, times] of [
				["Escape", 0],
				["Enter", 1]
			] as const) {
				const { dispatch, editor, unmount } = await typed()

				act(() => {
					fireEvent.keyDown(editor, { key })
					unmount()
				})
				expect(dispatch).toHaveBeenCalledTimes(times)
			}
		})

		it("is not added once the changes were discarded", async () => {
			const { dispatch, unmount } = await typed("view")

			unmount()
			expect(dispatch).not.toHaveBeenCalled()
		})
	})

	it("types text in the face picked in its bar: the text box faces, the bundled ones too", async () => {
		const edit = vi.fn()
		const added: { readonly family: string; readonly source: string }[] = []

		// The bundled face picked is registered for the typing box and its measure.
		class FakeFontFace {
			readonly family: string
			readonly source: string

			constructor(family: string, source: string) {
				this.family = family
				this.source = source
			}

			load(): Promise<this> {
				return Promise.resolve(this)
			}
		}

		vi.stubGlobal("FontFace", FakeFontFace)
		Object.defineProperty(document, "fonts", {
			configurable: true,
			value: {
				add: (face: FakeFontFace) => {
					added.push({ family: face.family, source: face.source })
				}
			}
		})

		render(
			<FillSignTextPanel
				context={fakeToolContext({ edit })}
				document={pdfjsDocument()}
				active
				phone={false}
			/>
		)
		// The bar starts the editor, as the other Fill & Sign tools' panels do.
		expect(edit).toHaveBeenCalledTimes(1)

		const trigger = screen.getByRole("combobox", { name: "Font" })

		expect(trigger.textContent).toContain("Helvetica")
		fireEvent.click(trigger)
		expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual([
			"Helvetica",
			"Times",
			"Courier",
			"Arimo",
			"Tinos",
			"Cousine",
			"Carlito",
			"Caladea"
		])

		const option = screen.getByRole("option", { name: "Caladea" })

		fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 })
		fireEvent.mouseDown(option, { button: 0 })
		fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 })
		fireEvent.mouseUp(option, { button: 0 })
		fireEvent.click(option)
		await waitFor(() => {
			expect(screen.getByRole("combobox", { name: "Font" }).textContent).toContain("Caladea")
		})
		cleanup()

		try {
			const { dispatch, surface } = renderOverlay({ kind: "text" })

			fireEvent.click(surface, { clientX: 300, clientY: 200 })

			const editor = await screen.findByRole("textbox", { name: "Text to add" })

			expect(editor.style.fontFamily).toContain("Filen Fill Caladea")
			expect(added.map(face => face.family)).toEqual(["Filen Fill Caladea"])
			expect(added[0]?.source).toMatch(/Caladea-Regular[^"]*\.woff2"\) format\("woff2"\)$/u)
			fireEvent.change(editor, { target: { value: "Caladea text" } })
			fireEvent.keyDown(editor, { key: "Enter" })
			await waitFor(() => {
				expect(dispatch).toHaveBeenCalledWith("fillSign.text", expect.objectContaining({ text: "Caladea text", font: "Caladea" }))
			})
		} finally {
			setFillTextChoice("sans")
			vi.unstubAllGlobals()
			Reflect.deleteProperty(document, "fonts")
		}
	})
})
