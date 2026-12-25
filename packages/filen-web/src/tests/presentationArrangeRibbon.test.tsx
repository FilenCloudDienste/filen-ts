// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp, type ShapeLocks, type Xfrm } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideLayer, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection, type ShapeSelection, type SlideShape } from "@filen/office/react/presentation"
import { OfficeRibbon } from "@/features/office/components/ribbon/officeRibbon"
import { actionOfChoice, arrangeGroups, shapeEditLabels } from "@/features/presentation/components/ribbon/arrange"
import type { PresentationRibbonContext } from "@/features/presentation/components/ribbon/tabs"
import { PRESENTATION_OBJECT_ACTIONS, presentationObjectBindings } from "@/features/presentation/lib/keymap/objects"
import "@/lib/i18n"

// The Arrange tab's groups against a fake editor: each command runs as the one op its button names, on the
// shapes selected on the slide in view, and turns off where it cannot apply.

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 2000, height: 40 }) }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const EMU = 9525
const ref = slideRef(256)
const box = (x: number, y: number): Xfrm => ({ x: x * EMU, y: y * EMU, cx: 100 * EMU, cy: 50 * EMU, rot: 0, flipH: false, flipV: false })

function renderOf(
	roles: readonly SlideLayer["role"][],
	locks: Readonly<Record<number, ShapeLocks>> = {},
	actions: Readonly<Record<number, unknown>> = {}
): SlideRender {
	const layers = roles.map(
		(role, index) =>
			({
				shape: { slide: ref, id: index + 2 },
				role,
				drawing: {},
				matrix: [1, 0, 0, 1, 0, 0],
				box: {
					id: index + 2,
					xfrm: box(index * 150, 10),
					...(index === 0 ? { alt: { descr: "Logo" } } : {}),
					...(locks[index + 2] === undefined ? {} : { locks: locks[index + 2] })
				},
				...(index === 1 ? { actions: { click: { kind: "refused", what: "macro", raw: "macro?name=x" } } } : {}),
				...(actions[index + 2] === undefined ? {} : { actions: actions[index + 2] })
			}) as unknown as SlideLayer
	)

	return { ref, index: 0, revision: 1, hidden: false, background: {}, layers, notesText: "", animated: false } as unknown as SlideRender
}

const INFO = {
	slides: [
		{ ref, hidden: false },
		{ ref: slideRef(257), hidden: false }
	],
	size: { cx: 960 * EMU, cy: 540 * EMU },
	customShows: [],
	editable: true
} as unknown as OpenInfo

let ops: DeckOp[]

function mount(
	roles: readonly SlideLayer["role"][],
	selected: readonly number[],
	locks: Readonly<Record<number, ShapeLocks>> = {},
	{ actions, info = INFO }: { actions?: Readonly<Record<number, unknown>>; info?: OpenInfo } = {}
): ShapeSelection {
	const selection = createShapeSelection()

	selection.show(ref)
	selection.set(selected)
	ops = []

	const context: PresentationRibbonContext = {
		editable: true,
		phone: false,
		selection: new Set(),
		t: i18n.t.bind(i18n),
		editor: {
			info,
			render: renderOf(roles, locks, actions),
			selection,
			// Arrange never calls the session directly; every command goes through `command`.
			session: {} as PresentationSessionApi,
			command: (op: DeckOp): Promise<CommandResult> => {
				ops.push(op)

				return Promise.resolve({ ok: true, revision: ops.length, dirty: true })
			}
		}
	}

	render(
		<OfficeRibbon
			label="Ribbon"
			commandsLabel="Commands"
			tabs={[{ id: "arrange", label: "Arrange" }]}
			tab="arrange"
			onTab={() => undefined}
			file={null}
			groups={arrangeGroups(context)}
		/>
	)

	return selection
}

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

function commands(): HTMLElement {
	return screen.getByRole("toolbar", { name: "Commands" })
}

async function menuItem(trigger: string, item: string): Promise<void> {
	fireEvent.click(within(commands()).getByRole("button", { name: trigger }))
	fireEvent.click(await screen.findByRole("menuitem", { name: item }))
}

describe("presentation Arrange tab", () => {
	it("shows its groups in order, none without an editor", () => {
		mount(["shape", "shape"], [2])

		expect(
			within(commands())
				.getAllByRole("group")
				.map(group => group.getAttribute("aria-label"))
		).toEqual(["Order", "Group", "Align", "Rotate", "Object"])
		expect(arrangeGroups({ editable: true, phone: false, selection: new Set(), t: i18n.t.bind(i18n) })).toEqual([])
	})

	it("brings the selection forward and groups two shapes, selecting the group the next render has", async () => {
		const selection = mount(["shape", "shape", "picture"], [2, 3])

		await menuItem("Bring forward", "Bring to front")
		expect(ops).toEqual([{ family: "shape", kind: "zOrder", slide: ref, shapes: [2, 3], to: "front" }])

		fireEvent.click(within(commands()).getByRole("button", { name: "Group" }))
		expect(ops[1]).toEqual({ family: "shape", kind: "group", slide: ref, shapes: [2, 3] })
		// Compared at every level (the slide's is 0), so grouping inside a group selects its new group too.
		expect(selection.getSnapshot().pending?.before).toEqual(new Set(["0:2", "0:3", "0:4"]))
		expect(within(commands()).getByRole<HTMLButtonElement>("button", { name: "Ungroup" }).disabled).toBe(true)
	})

	it("aligns a single selected shape to the slide", async () => {
		mount(["shape", "shape"], [2])

		await menuItem("Align", "Align left")
		expect(ops).toEqual([{ family: "shape", kind: "align", slide: ref, shapes: [2], edge: "left", relativeTo: "slide" }])
	})

	it("gives focus back to the slide after a menu command, so the arrow keys nudge the shape", async () => {
		const canvas = document.createElement("div")

		canvas.tabIndex = 0
		document.body.append(canvas)

		try {
			mount(["shape", "shape", "shape", "shape", "shape"], [3, 4, 5])

			for (const [trigger, item] of [
				["Align", "Align left"],
				["Align", "Distribute horizontally"],
				["Bring forward", "Bring to front"],
				["Send backward", "Send to back"],
				["Rotate", "Rotate right 90°"]
			] as const) {
				const before = ops.length

				canvas.focus()
				await menuItem(trigger, item)
				expect(ops).toHaveLength(before + 1)
				await waitFor(() => {
					expect(screen.queryByRole("menu")).toBeNull()
				})
				await waitFor(() => {
					expect(document.activeElement).toBe(canvas)
				})
			}
		} finally {
			canvas.remove()
		}
	})

	it("gives focus back to a menu's button when the menu was opened from it, or with nothing focused", async () => {
		mount(["shape", "shape"], [2, 3])

		const trigger = within(commands()).getByRole("button", { name: "Align" })

		for (const focused of [true, false]) {
			if (focused) {
				trigger.focus()
			} else {
				trigger.blur()
			}

			expect(document.activeElement).toBe(focused ? trigger : document.body)
			await menuItem("Align", "Align left")
			await waitFor(() => {
				expect(screen.queryByRole("menu")).toBeNull()
			})
			await waitFor(() => {
				expect(document.activeElement).toBe(trigger)
			})
		}
	})

	it("leaves shapes the file locks against moving out of Align", async () => {
		mount(["shape", "shape", "shape"], [2, 3, 4], { 3: { noMove: true } })

		await menuItem("Align", "Align left")
		expect(ops).toEqual([{ family: "shape", kind: "align", slide: ref, shapes: [2, 4], edge: "left", relativeTo: "selection" }])
	})

	it("ungroups every selected group as one op", () => {
		mount(["group", "group", "shape"], [2, 3])

		fireEvent.click(within(commands()).getByRole("button", { name: "Ungroup" }))
		expect(ops).toEqual([
			{
				family: "batch",
				kind: "batch",
				ops: [
					{ family: "shape", kind: "ungroup", slide: ref, group: 2 },
					{ family: "shape", kind: "ungroup", slide: ref, group: 3 }
				]
			}
		])
	})

	it("rotates and flips the selection", async () => {
		mount(["shape"], [2])

		await menuItem("Rotate", "Flip horizontal")
		expect(ops[0]).toMatchObject({ family: "shape", kind: "setXfrm", target: { slide: ref, id: 2 }, xfrm: { flipH: true } })
	})

	it("offers no flip for a table or a chart, and says why, but flips a shape", async () => {
		for (const role of ["table", "chart"] as const) {
			mount([role, "shape"], [2])
			fireEvent.click(within(commands()).getByRole("button", { name: "Rotate" }))

			for (const name of ["Flip vertical", "Flip horizontal"])
				expect((await screen.findByRole("menuitem", { name })).getAttribute("aria-disabled")).toBe("true")
			expect(screen.getByText("Tables, charts, objects, media and diagrams can't be flipped")).toBeTruthy()
			expect(screen.getByRole("menuitem", { name: "Rotate right 90°" }).getAttribute("aria-disabled")).not.toBe("true")
			cleanup()
		}

		mount(["shape", "table"], [2])
		await menuItem("Rotate", "Flip vertical")
		expect(screen.queryByText("Tables, charts, objects, media and diagrams can't be flipped")).toBeNull()
		expect(ops[0]).toMatchObject({ family: "shape", kind: "setXfrm", target: { slide: ref, id: 2 }, xfrm: { flipV: true } })
	})

	it("names a selected object by its kind: audio and video by what they play, whatever frame holds them", () => {
		const labels = shapeEditLabels(i18n.getFixedT(null, "preview"))
		const shape = (role: SlideShape["role"], extra: Partial<SlideShape> = {}): SlideShape => ({
			id: 2,
			role,
			xfrm: box(0, 0),
			layers: [0],
			...extra
		})
		const audio = { kind: "audio", contentType: "audio/wav" } as const
		const video = { kind: "video", contentType: "video/mp4" } as const

		expect(labels.describe([shape("picture", { media: audio })])).toBe("Audio selected")
		expect(labels.describe([shape("picture", { media: video })])).toBe("Video selected")
		expect(labels.describe([shape("media", { media: audio })])).toBe("Audio selected")
		expect(labels.describe([shape("media")])).toBe("Media selected")
		expect(labels.describe([shape("picture", { media: video, alt: { descr: "Intro clip" } })])).toBe("Video, Intro clip, selected")
		expect((["picture", "chart", "table", "smartart", "group", "shape"] as const).map(role => labels.describe([shape(role)]))).toEqual([
			"Picture selected",
			"Chart selected",
			"Table selected",
			"SmartArt graphic selected",
			"Group selected",
			"Shape selected"
		])
	})

	it("edits alt text in its dialog", async () => {
		mount(["picture", "shape"], [2])

		fireEvent.click(within(commands()).getByRole("button", { name: "Alt text…" }))

		const dialog = await screen.findByRole("dialog", { name: "Alt text" })
		const description = within(dialog).getByRole("textbox", { name: "Description" })

		expect((description as HTMLInputElement).value).toBe("Logo")
		fireEvent.change(description, { target: { value: "Company logo" } })
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))

		await waitFor(() => {
			expect(ops).toEqual([{ family: "shape", kind: "setAlt", target: { slide: ref, id: 2 }, alt: { descr: "Company logo" } }])
		})
	})

	it("keeps the line breaks of alt text", async () => {
		mount(["picture", "shape"], [2])

		fireEvent.click(within(commands()).getByRole("button", { name: "Alt text…" }))

		const dialog = await screen.findByRole("dialog", { name: "Alt text" })
		const descr = "Logo\n\nDescription automatically generated"

		fireEvent.change(within(dialog).getByRole("textbox", { name: "Description" }), { target: { value: descr } })
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))

		await waitFor(() => {
			expect(ops).toEqual([{ family: "shape", kind: "setAlt", target: { slide: ref, id: 2 }, alt: { descr } }])
		})
	})

	it("shows a refused action's reason and keeps it unless another is chosen", async () => {
		mount(["shape", "shape"], [3])

		fireEvent.click(within(commands()).getByRole("button", { name: "Action…" }))

		const dialog = await screen.findByRole("dialog", { name: "Action" })

		expect(dialog.textContent).toContain("a macro")

		await act(async () => {
			fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
			await Promise.resolve()
		})
		expect(ops).toEqual([])
	})

	async function choose(dialog: HTMLElement, field: string, option: string): Promise<void> {
		fireEvent.click(within(dialog).getByRole("combobox", { name: field }))

		const item = await screen.findByRole("option", { name: option })

		fireEvent.pointerDown(item, { pointerType: "mouse", button: 0 })
		fireEvent.mouseDown(item, { button: 0 })
		fireEvent.pointerUp(item, { pointerType: "mouse", button: 0 })
		fireEvent.mouseUp(item, { button: 0 })
		fireEvent.click(item)
	}

	async function applyAction(dialog: HTMLElement): Promise<void> {
		await act(async () => {
			fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
			await Promise.resolve()
		})
	}

	const DECK = {
		...INFO,
		slides: Array.from({ length: 8 }, (_, index) => ({ ref: slideRef(256 + index), hidden: false })),
		customShows: [
			{ id: 3, name: "Intro" },
			{ id: 5, name: "Deep dive" }
		]
	} as unknown as OpenInfo

	it("shows and applies each trigger's own slide when the trigger is switched", async () => {
		mount(
			["shape"],
			[2],
			{},
			{
				actions: { 2: { click: { kind: "slide", slide: slideRef(262) }, hover: { kind: "slide", slide: slideRef(257) } } },
				info: DECK
			}
		)
		fireEvent.click(within(commands()).getByRole("button", { name: "Action…" }))

		const dialog = await screen.findByRole("dialog", { name: "Action" })
		const slideField = (): string => within(dialog).getByRole("combobox", { name: "Slide" }).textContent.replace("▼", "")

		expect(slideField()).toBe("Slide 7")
		await choose(dialog, "When", "Pointed at (not run in the slide show)")
		expect(slideField()).toBe("Slide 2")
		await choose(dialog, "When", "Clicked")
		expect(slideField()).toBe("Slide 7")
		await choose(dialog, "When", "Pointed at (not run in the slide show)")
		await applyAction(dialog)
		expect(ops).toEqual([
			{
				family: "shape",
				kind: "setAction",
				target: { slide: ref, id: 2 },
				trigger: "hover",
				action: { kind: "slide", slide: slideRef(257) }
			}
		])
	})

	it("shows and applies the hover custom show and its return flag after switching from a click link", async () => {
		mount(
			["shape"],
			[2],
			{},
			{
				actions: {
					2: { click: { kind: "url", href: "https://filen.io" }, hover: { kind: "customShow", id: 5, returnAfter: true } }
				},
				info: DECK
			}
		)
		fireEvent.click(within(commands()).getByRole("button", { name: "Action…" }))

		const dialog = await screen.findByRole("dialog", { name: "Action" })

		await choose(dialog, "When", "Pointed at (not run in the slide show)")
		expect(within(dialog).getByRole("combobox", { name: "Custom show" }).textContent).toContain("Deep dive")
		expect(within(dialog).getByRole("switch", { name: "Return after showing" }).getAttribute("aria-checked")).toBe("true")
		await applyAction(dialog)
		expect(ops).toEqual([
			{
				family: "shape",
				kind: "setAction",
				target: { slide: ref, id: 2 },
				trigger: "hover",
				action: { kind: "customShow", id: 5, returnAfter: true }
			}
		])
	})

	it("offers an ODP deck the decorative mark in its alt text", async () => {
		mount(["picture", "shape"], [2], {}, { info: { ...INFO, format: "odp" } })
		fireEvent.click(within(commands()).getByRole("button", { name: "Alt text…" }))

		const dialog = await screen.findByRole("dialog", { name: "Alt text" })

		expect(within(dialog).getByRole("textbox", { name: "Description" })).toBeDefined()
		expect(within(dialog).queryByRole("switch")).not.toBeNull()
	})

	it("offers an ODP deck only the click actions it can hold", async () => {
		const offered = async (format: OpenInfo["format"]): Promise<{ readonly when: boolean; readonly actions: readonly string[] }> => {
			mount(["media"], [2], {}, { info: { ...DECK, format } })
			fireEvent.click(within(commands()).getByRole("button", { name: "Action…" }))

			const dialog = await screen.findByRole("dialog", { name: "Action" })

			fireEvent.click(within(dialog).getByRole("combobox", { name: "Action" }))

			const options = await screen.findAllByRole("option")
			const out = {
				when: within(dialog).queryByRole("combobox", { name: "When", hidden: true }) !== null,
				actions: options.map(option => option.textContent)
			}

			cleanup()

			return out
		}
		const pptx = await offered("pptx")
		const odp = await offered("odp")

		expect(pptx.when).toBe(true)
		expect(odp.when).toBe(false)
		expect(pptx.actions.filter(label => !odp.actions.includes(label))).toEqual([
			i18n.t("previewPptxActionCustomShow", { ns: "preview" }),
			i18n.t("previewPptxActionPlayMedia", { ns: "preview" })
		])
		expect(odp.actions.every(label => pptx.actions.includes(label))).toBe(true)
	})

	it.each(["pptx", "odp"] as const)("offers what a file of the deck's format can hold (%s)", async format => {
		mount(["media"], [2], {}, { info: { ...DECK, format } as unknown as OpenInfo })
		fireEvent.click(within(commands()).getByRole("button", { name: "Action…" }))

		const dialog = await screen.findByRole("dialog", { name: "Action" })

		expect(within(dialog).queryByRole("combobox", { name: "When" }) !== null).toBe(format === "pptx")
		fireEvent.click(within(dialog).getByRole("combobox", { name: "Action" }))
		await screen.findByRole("option", { name: "Link" })

		for (const name of ["Custom show", "Play media"])
			expect(screen.queryByRole("option", { name }) !== null, name).toBe(format === "pptx")
	})

	it("builds only http, https and mailto links, and slide jumps to slides the deck has", () => {
		const fields = { slide: String(slideRef(257)), url: "", show: "", returnAfter: false }

		expect(actionOfChoice("url", { ...fields, url: "https://filen.io" }, [ref])).toEqual({ kind: "url", href: "https://filen.io" })
		expect(actionOfChoice("url", { ...fields, url: "javascript:alert(1)" }, [ref])).toBeNull()
		// A link with spaces is stored as the save reads it back; one with a space in its host is no link.
		expect(actionOfChoice("url", { ...fields, url: " https://example.com/my file.pdf " }, [ref])).toEqual({
			kind: "url",
			href: "https://example.com/my%20file.pdf"
		})
		expect(actionOfChoice("url", { ...fields, url: "https://exa mple.com/" }, [ref])).toBeNull()
		expect(actionOfChoice("url", { ...fields, url: "file:///etc/passwd" }, [ref])).toBeNull()
		expect(actionOfChoice("slide", fields, [ref, slideRef(257)])).toEqual({ kind: "slide", slide: slideRef(257) })
		expect(actionOfChoice("slide", fields, [ref])).toBeNull()
		expect(actionOfChoice("none", fields, [ref])).toBeUndefined()
		expect(actionOfChoice("next", fields, [ref])).toEqual({ kind: "internal", jump: "next" })
	})

	it("binds every rebindable canvas command from the keymap list", () => {
		const bindings = presentationObjectBindings()

		expect(Object.keys(bindings).sort()).toEqual(
			["bringForward", "bringToFront", "duplicate", "group", "selectAll", "sendBackward", "sendToBack", "ungroup"].sort()
		)
		expect(PRESENTATION_OBJECT_ACTIONS.map(action => action.id.replace("presentation.objects.", "")).sort()).toEqual(
			Object.keys(bindings).sort()
		)
		expect(presentationObjectBindings((id, fallback) => (id.endsWith("group") ? "alt+g" : fallback)).group).toBe("alt+g")
	})
})
