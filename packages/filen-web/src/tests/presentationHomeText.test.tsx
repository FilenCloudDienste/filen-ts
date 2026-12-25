// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { TFunction } from "i18next"
import i18n from "i18next"
import {
	slideRef,
	type DeckOp,
	type ParaProps,
	type RunProps,
	type TextBody,
	type TextCommand,
	type Xfrm
} from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideLayer, SlideRender, TextSeed } from "@filen/office/dom/presentation"
import { AllSelection, EditorState, TextSelection } from "prosemirror-state"
import {
	bodyToDoc,
	createShapeSelection,
	createTextEditing,
	type TextEditController,
	type TextEditFormat,
	type TextEditing
} from "@filen/office/react/presentation"
import { OfficeRibbon } from "@/features/office/components/ribbon/officeRibbon"
import { homeTextGroups, presentationTextLabels } from "@/features/presentation/components/ribbon/homeText"
import { linkOfChoice } from "@/features/presentation/components/ribbon/homeText.logic"
import { TextLinkHost } from "@/features/presentation/components/ribbon/homeTextControls"
import type { PresentationRibbonContext } from "@/features/presentation/components/ribbon/tabs"
import "@/lib/i18n"

// The Home tab's Font and Paragraph groups against a fake editor: with a body open each control runs its command on
// the body and shows the body's format; with text shapes selected and no body open a command formats their whole
// text (seed, command, one setText per shape, sent as one command through the shell); nothing text-bearing selected turns them off; a narrow row collapses
// them; links take only http, https, mailto and slides.

const size = vi.hoisted(() => ({ width: 2400 }))

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: size.width, height: 40 }) }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const EMU = 9525
const ref = slideRef(256)
const box = (x: number): Xfrm => ({ x: x * EMU, y: 0, cx: 100 * EMU, cy: 50 * EMU, rot: 0, flipH: false, flipV: false })

function renderOf(roles: readonly SlideLayer["role"][]): SlideRender {
	const layers = roles.map(
		(role, index) =>
			({
				shape: { slide: ref, id: index + 2 },
				role,
				drawing: {},
				matrix: [1, 0, 0, 1, 0, 0],
				box: { id: index + 2, xfrm: box(index * 150) }
			}) as unknown as SlideLayer
	)

	return { ref, index: 0, revision: 1, hidden: false, background: {}, layers, notesText: "", animated: false } as unknown as SlideRender
}

const INFO = {
	slides: [
		{ ref, hidden: false },
		{ ref: slideRef(257), hidden: false }
	],
	customShows: [],
	editable: true
} as unknown as OpenInfo

const BODY: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Title", rPr: { lang: "en-GB" } }] }] }

interface Mounted {
	// The ops sent through the shell's command path (editor.command), and those sent to the session past it.
	readonly ops: DeckOp[]
	readonly sessionOps: DeckOp[]
	readonly runs: TextCommand[]
	readonly bodyPrs: unknown[]
	readonly session: PresentationSessionApi
}

function fakeController(
	run: Partial<RunProps>,
	paragraph: Partial<ParaProps>,
	list: TextEditFormat["list"],
	runs: TextCommand[],
	bodyPrs: unknown[]
): TextEditController {
	const { doc } = bodyToDoc({ ...BODY, paragraphs: BODY.paragraphs.map(item => ({ ...item, pPr: paragraph })) })
	const state = EditorState.create({ doc })

	return {
		shape: { slide: ref, id: 2 },
		state: state.apply(state.tr.setSelection(new AllSelection(state.doc))),
		defaults: { paragraph: () => ({}) },
		format: () => ({ run, paragraph, list, bodyPr: {} }),
		run: (command: TextCommand) => {
			runs.push(command)

			return true
		},
		setBodyPr: (patch: unknown) => {
			bodyPrs.push(patch)
		},
		subscribe: () => () => undefined
	} as unknown as TextEditController
}

function mount(options: {
	readonly roles?: readonly SlideLayer["role"][]
	readonly selected?: readonly number[]
	readonly body?: { readonly run: Partial<RunProps>; readonly paragraph?: Partial<ParaProps>; readonly list?: TextEditFormat["list"] }
	readonly editable?: boolean
	// The editor's link host beside the ribbon, as the editor mounts it.
	readonly linkHost?: boolean
	// The shell refuses every command (as for a deck only viewed).
	readonly refuse?: boolean
	// a:bodyPr of a shape's body by shape id (none: an empty one).
	readonly shapeBodyPr?: Readonly<Record<number, TextBody["bodyPr"]>>
	// The first paragraph's a:pPr of a shape's body by shape id (none: an empty one).
	readonly shapePPr?: Readonly<Record<number, ParaProps>>
	// What the shapes' list styles give level 0 (none: nothing).
	readonly shapeChain?: ParaProps
	readonly format?: OpenInfo["format"]
}): Mounted {
	const selection = createShapeSelection()
	const text: TextEditing = createTextEditing()
	const ops: DeckOp[] = []
	const runs: TextCommand[] = []
	const bodyPrs: unknown[] = []
	const sessionOps: DeckOp[] = []
	const command = (op: DeckOp): Promise<CommandResult> => {
		ops.push(op)

		return Promise.resolve(
			options.refuse === true ? { ok: false, refusal: "viewOnly" } : { ok: true, revision: ops.length, dirty: true }
		)
	}
	const sessionCommand = (op: DeckOp): Promise<CommandResult> => {
		sessionOps.push(op)

		return Promise.resolve({ ok: true, revision: sessionOps.length, dirty: true })
	}
	const session = {
		textSeed: (shape: { slide: number; id: number }) =>
			Promise.resolve({
				shape,
				revision: 1,
				body: {
					...BODY,
					bodyPr: options.shapeBodyPr?.[shape.id] ?? BODY.bodyPr,
					paragraphs: BODY.paragraphs.map(item => ({ ...item, pPr: options.shapePPr?.[shape.id] ?? item.pPr }))
				},
				chain: options.shapeChain === undefined ? [] : [options.shapeChain],
				resolved: [{ pPr: {}, runs: [{}] }],
				page: {},
				layout: {},
				matrix: []
			} as unknown as TextSeed),
		command: sessionCommand
	} as unknown as PresentationSessionApi

	selection.show(ref)
	selection.set(options.selected ?? [])

	if (options.body !== undefined)
		text.set(fakeController(options.body.run, options.body.paragraph ?? {}, options.body.list, runs, bodyPrs))

	const context = {
		editable: options.editable ?? true,
		phone: false,
		selection: new Set(),
		t: i18n.t.bind(i18n) as TFunction,
		editor: {
			info: { ...INFO, format: options.format ?? "pptx" },
			render: renderOf(options.roles ?? ["placeholder", "picture"]),
			selection,
			command,
			session,
			text
		}
	} as unknown as PresentationRibbonContext

	render(
		<OfficeRibbon
			label="Ribbon"
			commandsLabel="Commands"
			tabs={[{ id: "home", label: "Home" }]}
			tab="home"
			onTab={() => undefined}
			file={null}
			groups={homeTextGroups(context)}
		/>
	)

	if (options.linkHost === true)
		render(
			<TextLinkHost
				editor={context.editor as never}
				editable
			/>
		)

	return { ops, sessionOps, runs, bodyPrs, session }
}

afterEach(() => {
	cleanup()
	size.width = 2400
	vi.restoreAllMocks()
})

function commands(): HTMLElement {
	return screen.getByRole("toolbar", { name: "Commands" })
}

// The Text box dialog opens once the boxes' bodyPr is read: the read settles inside act.
async function openTextBox(): Promise<HTMLElement> {
	await act(async () => {
		fireEvent.click(within(commands()).getByRole("button", { name: "Text box options…" }))
		await Promise.resolve()
	})

	return screen.findByRole("dialog")
}

// The Paragraph dialog opens once the paragraphs' pPr is read: the read settles inside act.
async function openParagraph(): Promise<HTMLElement> {
	await act(async () => {
		fireEvent.click(within(commands()).getByRole("button", { name: "Paragraph…" }))
		await Promise.resolve()
	})

	return screen.findByRole("dialog")
}

// The first paragraph as a command run on the open body leaves it, with a caret at `caret` (else everything selected).
function ran(command: TextCommand | undefined, caret?: number): { readonly pPr: ParaProps; readonly runs: unknown[] } {
	const { doc } = bodyToDoc(BODY)
	const base = EditorState.create({ doc })
	let state = base.apply(base.tr.setSelection(caret === undefined ? new AllSelection(doc) : TextSelection.create(doc, caret)))

	command?.(state, tr => {
		state = state.apply(tr)
	})

	const paragraph = state.doc.child(0)

	return {
		pPr: paragraph.attrs["pPr"] as ParaProps,
		runs: paragraph.children.map(node => ({ text: node.text, rPr: node.marks[0]?.attrs["rPr"] as unknown }))
	}
}

describe("presentation Home text groups", () => {
	it("shows Font and Paragraph, none without the editor's text or in a deck only viewed", () => {
		mount({ body: { run: {} } })

		expect(
			within(commands())
				.getAllByRole("group")
				.map(group => group.getAttribute("aria-label"))
		).toEqual(["Font", "Paragraph"])
		expect(homeTextGroups({ editable: true, phone: false, selection: new Set(), t: i18n.t.bind(i18n) })).toEqual([])
		cleanup()
		mount({ body: { run: {} }, editable: false })
		expect(screen.queryByRole("group", { name: "Font" })).toBeNull()
	})

	it("shows the open body's format and runs each command on it", () => {
		const mounted = mount({ body: { run: { b: true, u: "sng" }, paragraph: { algn: "ctr" } } })
		const bar = commands()

		expect(within(bar).getByRole("button", { name: "Bold" }).getAttribute("aria-pressed")).toBe("true")
		expect(within(bar).getByRole("button", { name: "Italic" }).getAttribute("aria-pressed")).toBe("false")
		expect(within(bar).getByRole("button", { name: "Underline" }).getAttribute("aria-pressed")).toBe("true")
		expect(within(bar).getByRole("button", { name: "Center" }).getAttribute("aria-pressed")).toBe("true")

		for (const name of ["Bold", "Italic", "Superscript", "Clear formatting", "Increase list level", "Justify"]) {
			fireEvent.click(within(bar).getByRole("button", { name }))
		}

		expect(mounted.runs).toHaveLength(6)
		expect(mounted.ops).toEqual([])
	})

	it("changes a list's bullet from the menu and turns any bullets off from the button", async () => {
		const pPr: ParaProps = { bullet: { kind: "char", char: "•" }, marL: 457_200, indent: -457_200 }
		const mounted = mount({ selected: [2], shapePPr: { 2: pPr } })
		// The button, then its menu's.
		const press = (index: number): void => {
			const button = within(commands()).getAllByRole("button", { name: "Bulleted list" })[index]

			if (button === undefined) throw new Error(`no list button ${String(index)}`)

			fireEvent.click(button)
		}
		const sent = (index: number) => (mounted.ops[index] as { readonly body?: TextBody } | undefined)?.body?.paragraphs[0]?.pPr

		press(1)
		fireEvent.click(await screen.findByRole("menuitem", { name: "Filled square bullets" }))
		await waitFor(() => {
			expect(mounted.ops).toHaveLength(1)
		})
		expect(sent(0)).toEqual({ ...pPr, bullet: { kind: "char", char: "▪" }, buFont: { typeface: "Arial" } })

		press(0)
		await waitFor(() => {
			expect(mounted.ops).toHaveLength(2)
		})
		expect(sent(1)?.bullet).toEqual({ kind: "none" })
	})

	it("shows a list's button pressed where the paragraphs' bullets differ within its kind", () => {
		for (const list of ["bullets", "numbering", undefined] as const) {
			// Different bullets: no single one is shown.
			mount({ body: { run: {}, paragraph: {}, list } })

			for (const [name, kind] of [
				["Bulleted list", "bullets"],
				["Numbered list", "numbering"]
			] as const)
				expect(within(commands()).getAllByRole("button", { name })[0]?.getAttribute("aria-pressed")).toBe(String(list === kind))

			cleanup()
		}
	})

	it("leaves out of an OpenDocument deck's groups what a save as .odp cannot write", async () => {
		for (const format of ["pptx", "odp"] as const) {
			const offered = format === "odp" ? 0 : 1

			for (const [label, held, unheld] of [
				["Underline style", "Double", "Words only"],
				["Text direction", "Horizontal", "Stacked"]
			] as const) {
				mount({ body: { run: {} }, format })
				expect(within(commands()).getByRole("button", { name: "Justify" })).toBeTruthy()
				expect(within(commands()).queryAllByRole("button", { name: "Distributed" })).toHaveLength(offered)
				fireEvent.click(within(commands()).getByRole("button", { name: label }))
				expect(await screen.findByRole("menuitemradio", { name: held })).toBeTruthy()
				expect(screen.queryAllByRole("menuitemradio", { name: unheld })).toHaveLength(offered)
				cleanup()
			}
		}
	})

	it("sets the box's text direction, anchoring and columns on the open body", async () => {
		const mounted = mount({ body: { run: {} } })

		fireEvent.click(within(commands()).getByRole("button", { name: "Columns" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "2 columns" }))
		expect(mounted.bodyPrs).toEqual([{ columns: 2 }])
	})

	it("sets paragraph spacing and indents from the Paragraph dialog on the open body", async () => {
		const mounted = mount({ body: { run: {}, paragraph: { marL: 0, spcBef: { pts: 0 } } } })

		const dialog = await openParagraph()

		fireEvent.change(within(dialog).getByLabelText("Space before (pt)"), { target: { value: "12" } })
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(mounted.runs).toHaveLength(1)
		})
		expect(screen.queryByRole("dialog")).toBeNull()
	})

	it("shows the selected shapes' paragraphs in the Paragraph dialog and adds a tab stop to each paragraph's own", async () => {
		const INCH = 914_400
		const mounted = mount({
			roles: ["placeholder", "shape"],
			selected: [2, 3],
			shapePPr: {
				2: { indent: -INCH / 4, tabs: [{ pos: INCH, algn: "l" }] },
				3: { indent: -INCH / 4, tabs: [{ pos: 3 * INCH, algn: "r" }] }
			}
		})

		const dialog = await openParagraph()

		expect(
			within(dialog).getByText("The paragraphs have different tab stops. Stops set here are added to each paragraph's own.")
		).toBeTruthy()

		fireEvent.change(within(dialog).getByLabelText("Tab stop position (in)"), { target: { value: "2" } })
		fireEvent.click(within(dialog).getByRole("button", { name: "Set" }))
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(mounted.ops).toHaveLength(1)
		})

		const sent = mounted.ops[0] as { readonly ops: readonly { readonly body: TextBody }[] }
		const tabsOf = (index: number) => sent.ops[index]?.body.paragraphs[0]?.pPr.tabs?.map(tab => tab.pos)

		expect(tabsOf(0)).toEqual([INCH, 2 * INCH])
		expect(tabsOf(1)).toEqual([2 * INCH, 3 * INCH])
		expect(sent.ops[0]?.body.paragraphs[0]?.pPr.indent).toBe(-INCH / 4)
	})

	it("sets autofit, wrapping and margins from the Text box dialog on the selected shapes as one command", async () => {
		const mounted = mount({ roles: ["placeholder", "shape"], selected: [2, 3] })

		const dialog = await openTextBox()

		fireEvent.click(within(dialog).getByRole("radio", { name: "Shrink text on overflow" }))
		fireEvent.click(within(dialog).getByRole("radio", { name: "Do not wrap text" }))
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(mounted.ops).toHaveLength(1)
		})
		expect(mounted.ops[0]).toMatchObject({
			family: "batch",
			ops: [
				{ kind: "setText", target: { id: 2 }, body: { bodyPr: { autofit: "normal", wrap: false } } },
				{ kind: "setText", target: { id: 3 }, body: { bodyPr: { autofit: "normal", wrap: false } } }
			]
		})
	})

	it("shows the selected shapes' own text box settings and changes only the margin edited, on each shape's own insets", async () => {
		const inset = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom })
		const mounted = mount({
			roles: ["placeholder", "shape"],
			selected: [2, 3],
			shapeBodyPr: {
				2: { wrap: false, autofit: "none", insets: inset(0, 0, 0, 0) },
				3: { wrap: false, autofit: "shape", insets: inset(0, 9.6, Number.NaN, 0) }
			}
		})

		const dialog = await openTextBox()

		expect(within(dialog).getByRole<HTMLInputElement>("radio", { name: "Do not wrap text" }).getAttribute("aria-checked")).toBe("true")
		expect(within(dialog).getByRole("radio", { name: "Do not autofit" }).getAttribute("aria-checked")).toBe("false")
		expect(within(dialog).getByRole("radio", { name: "Resize shape to fit text" }).getAttribute("aria-checked")).toBe("false")
		expect(within(dialog).getByLabelText<HTMLInputElement>("Left (in)").value).toBe("0")
		expect(within(dialog).getByLabelText<HTMLInputElement>("Top (in)").value).toBe("")
		expect(within(dialog).getByLabelText<HTMLInputElement>("Right (in)").value).toBe("")
		expect(within(dialog).getByLabelText<HTMLInputElement>("Bottom (in)").value).toBe("0")

		fireEvent.change(within(dialog).getByLabelText("Left (in)"), { target: { value: "0.2" } })
		fireEvent.click(within(dialog).getByRole("radio", { name: "Wrap text in shape" }))
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(mounted.ops).toHaveLength(1)
		})

		const ops = (mounted.ops[0] as unknown as { ops: { body: TextBody }[] }).ops
		const [first, second] = ops.map(op => op.body.bodyPr)

		expect(first).toMatchObject({ wrap: true, autofit: "none", insets: { top: 0, right: 0, bottom: 0 } })
		expect(first?.insets?.left).toBeCloseTo(19.2)
		expect(second).toMatchObject({ wrap: true, autofit: "shape", insets: { top: 9.6, bottom: 0 } })
		expect(second?.insets?.left).toBeCloseTo(19.2)
		expect(Number.isNaN(second?.insets?.right)).toBe(true)
	})

	it("formats the selected text shapes whole when no body is open, and is off with nothing text-bearing selected", async () => {
		const mounted = mount({ selected: [2] })

		fireEvent.click(within(commands()).getByRole("button", { name: "Italic" }))
		await waitFor(() => {
			expect(mounted.ops).toHaveLength(1)
		})
		expect(mounted.ops[0]).toMatchObject({
			family: "text",
			kind: "setText",
			target: { slide: ref, id: 2 },
			body: { paragraphs: [{ runs: [{ kind: "r", text: "Title", rPr: { lang: "en-GB", i: true } }] }] }
		})
		cleanup()

		mount({ selected: [3] })
		expect(within(commands()).getByRole<HTMLButtonElement>("button", { name: "Bold" }).disabled).toBe(true)
	})

	it("formats several selected text shapes as one command through the shell: one undo step for them all", async () => {
		const mounted = mount({ roles: ["placeholder", "shape"], selected: [2, 3] })

		fireEvent.click(within(commands()).getByRole("button", { name: "Bold" }))
		await waitFor(() => {
			expect(mounted.ops).toHaveLength(1)
		})
		expect(mounted.ops[0]).toMatchObject({
			family: "batch",
			kind: "batch",
			ops: [
				{ family: "text", kind: "setText", target: { slide: ref, id: 2 } },
				{ family: "text", kind: "setText", target: { slide: ref, id: 3 } }
			]
		})
		expect(mounted.sessionOps).toEqual([])
	})

	it("sets the columns of several selected text shapes as one command through the shell", async () => {
		const mounted = mount({ roles: ["placeholder", "shape"], selected: [2, 3] })

		fireEvent.click(within(commands()).getByRole("button", { name: "Columns" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "2 columns" }))
		await waitFor(() => {
			expect(mounted.ops).toHaveLength(1)
		})
		expect(mounted.ops[0]).toMatchObject({
			family: "batch",
			ops: [
				{ kind: "setText", target: { id: 2 }, body: { bodyPr: { columns: 2 } } },
				{ kind: "setText", target: { id: 3 }, body: { bodyPr: { columns: 2 } } }
			]
		})
		expect(mounted.sessionOps).toEqual([])
	})

	it("sends a selected shape's formatting through the shell, which tells a refusal, never past it to the session", async () => {
		const mounted = mount({ selected: [2], refuse: true })

		fireEvent.click(within(commands()).getByRole("button", { name: "Underline" }))
		await waitFor(() => {
			expect(mounted.ops).toHaveLength(1)
		})
		expect(mounted.ops[0]).toMatchObject({ family: "text", kind: "setText", target: { slide: ref, id: 2 } })
		expect(mounted.sessionOps).toEqual([])
	})

	it("leaves the font box empty with no text to read a font from, and says several only for an open body's mix", () => {
		mount({})
		expect(within(commands()).getByRole("combobox", { name: "Font" }).textContent).not.toContain("Several fonts")
		cleanup()

		mount({ selected: [2] })
		expect(within(commands()).getByRole("combobox", { name: "Font" }).textContent).not.toContain("Several fonts")
		cleanup()

		mount({ body: { run: {} } })
		expect(within(commands()).getByRole("combobox", { name: "Font" }).textContent).toContain("Several fonts")
	})

	it("collapses its groups into buttons on a narrow row", () => {
		size.width = 200
		mount({ body: { run: {} } })

		expect(within(commands()).queryByRole("button", { name: "Bold" })).toBeNull()
		expect(within(commands()).getAllByRole("button").length).toBeGreaterThan(0)
	})

	it("gives focus back to More commands after the link dialog opened from it closes", async () => {
		size.width = 40
		const mounted = mount({ body: { run: {} }, linkHost: true })

		fireEvent.click(screen.getByRole("button", { name: "More commands" }))
		fireEvent.click(await screen.findByRole("button", { name: "Link" }))

		const dialog = await screen.findByRole("dialog", { name: "Link" })

		await waitFor(() => {
			expect(screen.queryByRole("button", { name: "Link" })).toBeNull()
		})
		fireEvent.change(within(dialog).getByRole("textbox", { name: "Address" }), { target: { value: "https://filen.io" } })
		await act(async () => {
			fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
			await Promise.resolve()
		})
		expect(mounted.runs).toHaveLength(1)
		await act(async () => {
			await new Promise(resolve => requestAnimationFrame(resolve))
			await new Promise(resolve => requestAnimationFrame(resolve))
		})

		expect(document.activeElement).toBe(screen.getByRole("button", { name: "More commands" }))
	})

	it("opens More text formats with its labelled case and spacing groups, and sets small caps", async () => {
		const mounted = mount({ body: { run: {} } })

		fireEvent.click(within(commands()).getByRole("button", { name: "More text formats" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Small caps" }))
		expect(mounted.runs).toHaveLength(1)
	})

	it("sets character spacing Normal over an inherited spacing", async () => {
		const mounted = mount({ selected: [2], shapeChain: { defRPr: { spc: -150 } } })

		fireEvent.click(within(commands()).getByRole("button", { name: "More text formats" }))

		const spacing = await screen.findByRole("group", { name: "Character spacing" })

		fireEvent.click(within(spacing).getByRole("menuitemradio", { name: "Normal" }))
		await waitFor(() => {
			expect(mounted.ops).toHaveLength(1)
		})
		expect(mounted.ops[0]).toMatchObject({ body: { paragraphs: [{ runs: [{ rPr: { spc: 0 } }] }] } })
	})

	it("turns right-to-left off where every paragraph shows it, its own or inherited, else on for all the shapes selected", async () => {
		const on = { rtl: true }

		for (const [options, rtl] of [
			[{ selected: [2], shapePPr: { 2: on } }, [false]],
			[{ selected: [2], shapeChain: on }, [false]],
			[{ selected: [2, 3], shapePPr: { 2: on } }, [true, true]],
			[{ selected: [2, 3], shapePPr: { 2: on, 3: on } }, [false, false]]
		] as const) {
			const mounted = mount({ roles: ["placeholder", "shape"], ...options })

			fireEvent.click(within(commands()).getByRole("button", { name: "Right-to-left text" }))
			await waitFor(() => {
				expect(mounted.ops).toHaveLength(1)
			})

			const sent = mounted.ops[0] as unknown as { readonly body: TextBody; readonly ops?: readonly { readonly body: TextBody }[] }

			expect((sent.ops ?? [sent]).map(op => op.body.paragraphs[0]?.pPr.rtl)).toEqual(rtl)
			cleanup()
		}
	})

	it("toggles right-to-left on the open body", async () => {
		for (const [paragraph, rtl] of [
			[{}, true],
			[{ rtl: true }, false]
		] as const) {
			const mounted = mount({ body: { run: {}, paragraph } })

			fireEvent.click(within(commands()).getByRole("button", { name: "Right-to-left text" }))
			await waitFor(() => {
				expect(mounted.runs).toHaveLength(1)
			})
			expect(ran(mounted.runs[0]).pPr.rtl).toBe(rtl)
			cleanup()
		}
	})

	it("gives focus back to where it was after a menu's command or a font picked", async () => {
		mount({ body: { run: {}, paragraph: {} } })

		const text = document.body.appendChild(document.createElement("div"))

		text.tabIndex = 0

		for (const [trigger, open, role, name] of [
			["button", "Underline style", "menuitemradio", "Double"],
			["button", "More text formats", "menuitemradio", "Small caps"],
			["button", "Line spacing", "menuitemradio", "2"],
			["button", "Columns", "menuitemradio", "2 columns"],
			["combobox", "Font", "option", "Arial"]
		] as const) {
			text.focus()
			fireEvent.click(within(commands()).getByRole(trigger, { name: open }))

			const item = await screen.findByRole(role, { name })

			fireEvent.pointerDown(item, { pointerType: "mouse", button: 0 })
			fireEvent.click(item)

			// A menu of choices stays open for another one.
			if (role === "menuitemradio") fireEvent.keyDown(item, { key: "Escape" })

			await waitFor(() => {
				expect(screen.queryByRole(role, { name })).toBeNull()
				expect(document.activeElement, open).toBe(text)
			})
		}

		text.remove()
	})

	it("sets a tab position typed but not set yet on Apply, and says one it cannot set", async () => {
		const mounted = mount({ body: { run: {}, paragraph: {} } })
		const dialog = await openParagraph()
		const position = within(dialog).getByLabelText("Tab stop position (in)")
		const apply = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Apply" })

		fireEvent.change(position, { target: { value: "x" } })
		expect(apply.disabled).toBe(true)
		expect(
			within(dialog)
				.getAllByRole("alert")
				.map(alert => alert.textContent)
		).toEqual(["Enter a valid position; a paragraph holds at most 32 tab stops."])

		fireEvent.change(position, { target: { value: "2" } })
		expect(within(dialog).queryByRole("alert")).toBeNull()
		fireEvent.click(apply)
		await waitFor(() => {
			expect(mounted.runs).toHaveLength(1)
		})
		expect(ran(mounted.runs[0]).pPr.tabs).toEqual([{ pos: 2 * 914_400, algn: "l" }])
	})

	it("takes a refused tab position once clearing a stop makes room for it", async () => {
		const tabs = Array.from({ length: 32 }, (_, index) => ({ pos: (index + 1) * 914_400, algn: "l" as const }))

		mount({ body: { run: {}, paragraph: { tabs } } })

		const dialog = await openParagraph()

		fireEvent.change(within(dialog).getByLabelText("Tab stop position (in)"), { target: { value: "0.5" } })
		fireEvent.click(within(dialog).getByRole("button", { name: "Set" }))
		expect(within(dialog).getByRole("alert")).toBeTruthy()

		const [clear] = within(dialog).getAllByRole("button", { name: "Clear" })

		if (clear === undefined) throw new Error("no tab stop to clear")

		fireEvent.click(clear)
		expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Apply" }).disabled).toBe(false)
		expect(within(dialog).queryByRole("alert")).toBeNull()
	})

	it("links a slide by its number where nothing is selected", async () => {
		const mounted = mount({ body: { run: {} } })

		fireEvent.click(within(commands()).getByRole("button", { name: "Link" }))

		const dialog = await screen.findByRole("dialog", { name: "Link" })

		fireEvent.click(within(dialog).getByRole("combobox", { name: "Link to" }))

		const slide = await screen.findByRole("option", { name: "Slide in this presentation" })

		fireEvent.pointerDown(slide, { pointerType: "mouse", button: 0 })
		fireEvent.click(slide)
		await act(async () => {
			fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
			await Promise.resolve()
		})
		expect(ran(mounted.runs[0], 6).runs).toMatchObject([
			{ text: "Title" },
			{ text: "Slide 1", rPr: { hlinkClick: { kind: "slide", slide: ref } } }
		])
	})

	it("links to http, https or mailto addresses and to slides only", async () => {
		// Stored as the save path classifies it: trimmed, spaces percent-encoded.
		expect(linkOfChoice("url", " https://filen.io ", "", INFO)).toEqual({ kind: "url", href: "https://filen.io" })
		expect(linkOfChoice("url", "https://filen.io/my file.pdf", "", INFO)).toEqual({
			kind: "url",
			href: "https://filen.io/my%20file.pdf"
		})
		expect(linkOfChoice("url", "mailto:a@b.c", "", INFO)).toEqual({ kind: "url", href: "mailto:a@b.c" })
		expect(linkOfChoice("url", "javascript:alert(1)", "", INFO)).toBeNull()
		expect(linkOfChoice("url", "file:///etc/passwd", "", INFO)).toBeNull()
		expect(linkOfChoice("slide", "", String(slideRef(257)), INFO)).toEqual({ kind: "slide", slide: slideRef(257) })
		expect(linkOfChoice("slide", "", "999", INFO)).toBeNull()

		const mounted = mount({ body: { run: {} } })

		fireEvent.click(within(commands()).getByRole("button", { name: "Link" }))

		const dialog = await screen.findByRole("dialog", { name: "Link" })
		const address = within(dialog).getByRole("textbox", { name: "Address" })

		fireEvent.change(address, { target: { value: "javascript:alert(1)" } })
		expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Apply" }).disabled).toBe(true)
		fireEvent.change(address, { target: { value: "https://filen.io" } })

		await act(async () => {
			fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
			await Promise.resolve()
		})
		expect(mounted.runs).toHaveLength(1)
	})

	it("names the text editor's area", () => {
		expect(presentationTextLabels(i18n.getFixedT(null, "preview"))).toEqual({ editor: "Slide text" })
	})
})
