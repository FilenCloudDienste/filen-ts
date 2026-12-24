// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { useState, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp, type SmartArtOp, type Xfrm } from "@filen/office/core/presentation"
import type { SmartArtNodeInfo } from "@filen/office/core/smartart"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideLayer, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection } from "@filen/office/react/presentation"
import { OfficeRibbon } from "@/features/office/components/ribbon/officeRibbon"
import { ThemesControl } from "@/features/presentation/components/design/themeGallery"
import { chartGroups } from "@/features/presentation/components/ribbon/chart"
import { homeArrangeGroups } from "@/features/presentation/components/ribbon/homeArrange"
import { homeGroups } from "@/features/presentation/components/ribbon/home"
import { insertChartsGroups } from "@/features/presentation/components/ribbon/insertCharts"
import { insertHeaderFooterGroups } from "@/features/presentation/components/ribbon/insertHeaderFooter"
import { smartArtPane } from "@/features/presentation/components/ribbon/insertSmartArt"
import { MergeShapesControl } from "@/features/presentation/components/ribbon/mergeShapes"
import { slideMasterGroups } from "@/features/presentation/components/ribbon/slideMaster"
import { smartartDesignGroups } from "@/features/presentation/components/ribbon/smartartDesign"
import type { PresentationGroups, PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { transitionsGroups } from "@/features/presentation/components/ribbon/transitions"
import { videoGroups } from "@/features/presentation/components/ribbon/video"
import { viewGroups } from "@/features/presentation/components/ribbon/view"
import { SmartArtTextPane } from "@/features/presentation/components/smartartTextPane"
import { PresentationEditorContext, type PresentationEditorScope } from "@/features/presentation/hooks/usePresentationSession"
import "@/lib/i18n"

// Ribbon menus whose items run a command that leaves focus alone: focus goes back to the slide or the text that had it
// when the menu opened, as after the ribbon's plain buttons, not to the menu's button.

const size = vi.hoisted(() => ({ width: 4000 }))

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: size.width, height: 40 }) }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const EMU = 9525
const ref = slideRef(256)
const FRAME: Xfrm = { x: 100 * EMU, y: 50 * EMU, cx: 600 * EMU, cy: 400 * EMU, rot: 0, flipH: false, flipV: false }
const LAYOUTS = [
	{ ref: slideRef(301), master: "/ppt/slideMasters/slideMaster1.xml", name: "Title Slide" },
	{ ref: slideRef(302), master: "/ppt/slideMasters/slideMaster1.xml", name: "Two Content" }
]
const INFO = {
	format: "pptx",
	slides: [{ ref, hidden: false }],
	size: { cx: 960 * EMU, cy: 540 * EMU },
	customShows: [],
	layouts: LAYOUTS,
	editable: true
} as unknown as OpenInfo
const DIAGRAM = {
	root: "{ROOT}",
	nodes: [{ id: "{1}", level: 1, type: "node", text: "One" }],
	layout: "urn:deck:layout",
	style: "urn:test:flat",
	colors: "urn:test:accent",
	deckDefinitions: []
}
const CHART = {
	info: {
		style: 2,
		title: null,
		legend: null,
		plots: [{ type: "bar", labels: null }],
		axes: [{ id: "1", kind: "val", position: "l", visible: true, title: null, majorGridlines: false }]
	},
	data: true
}
const TRANSITION = {
	kind: "fade",
	namespace: "p",
	options: {},
	advance: { onClick: true },
	sound: { kind: "embedded", part: "/ppt/media/audio1.wav", name: "Bell", loop: false }
}
const VIDEO = { kind: "video", part: "/ppt/media/media1.mp4", contentType: "video/mp4" }

const mergeGroups: PresentationGroups = ({ editor }) =>
	editor === undefined
		? []
		: [
				{
					id: "shapeStyles",
					label: "Merge",
					icon: () => null,
					width: 44,
					priority: 1,
					content: <MergeShapesControl editor={editor} />
				} as unknown as ReturnType<PresentationGroups>[number]
			]
const themeGroups: PresentationGroups = () => [
	{
		id: "designThemes",
		label: "Design",
		icon: () => null,
		width: 44,
		priority: 1,
		content: <ThemesControl />
	} as unknown as ReturnType<PresentationGroups>[number]
]

let ran = vi.fn<(...args: unknown[]) => Promise<null>>()
let canvas: HTMLElement

function mount(groups: PresentationGroups, role: SlideLayer["role"]): void {
	const selection = createShapeSelection()
	const layers = [7, 8].map(id => ({
		shape: { slide: ref, id },
		role,
		drawing: { fragments: [] },
		matrix: [1, 0, 0, 1, 0, 0],
		box: { id, xfrm: FRAME },
		...(role === "media" ? { media: VIDEO } : {})
	}))
	const controller = { run: ran }

	selection.show(ref)
	selection.set(groups === mergeGroups ? [7, 8] : [7])

	const editor = {
		info: INFO,
		render: {
			ref,
			index: 0,
			revision: 1,
			hidden: false,
			background: {},
			layers,
			notesText: "",
			animated: false
		} as unknown as SlideRender,
		selection,
		session: {
			smartArtInfo: () => Promise.resolve(DIAGRAM),
			smartArtPreview: () => Promise.resolve({ width: 240, height: 180, close: () => undefined }),
			shapeGeometry: ran,
			chartData: () => Promise.resolve(CHART),
			timegraph: () => Promise.resolve({ source: { transition: TRANSITION } }),
			outline: ran
		} as unknown as PresentationSessionApi,
		text: { subscribe: () => () => undefined, version: 1, active: controller },
		command: (op: DeckOp): Promise<CommandResult> => {
			void ran(op)

			return Promise.resolve({ ok: true, revision: 2, dirty: true })
		}
	} as unknown as PresentationRibbonEditor
	const scope = {
		editor: {
			info: INFO,
			editable: true,
			selection: [ref],
			current: 0,
			document: { slides: INFO.slides, info: INFO, renders: new Map([[LAYOUTS[0]?.ref, { layers: [] }]]) },
			layouts: LAYOUTS,
			currentLayout: LAYOUTS[0]?.ref,
			slides: { add: ran, setLayout: ran, section: { id: "{S}", name: "One", slides: [ref] }, removeSection: ran },
			store: {},
			run: ran,
			command: ran
		},
		view: { master: { ref: LAYOUTS[0]?.ref, insertPlaceholder: ran }, zoom: { scale: 1, fit: true, set: ran }, mode: "normal" },
		clipboard: { paste: ran, pasteSpecial: ran, copy: ran }
	} as unknown as PresentationEditorScope

	render(
		<PresentationEditorContext value={scope}>
			<OfficeRibbon
				label="Ribbon"
				commandsLabel="Commands"
				tabs={[{ id: "tab", label: "Tab" }]}
				tab="tab"
				onTab={() => undefined}
				file={null}
				groups={groups({ editable: true, phone: false, selection: new Set(), t: i18n.t.bind(i18n), editor })}
			/>
		</PresentationEditorContext>
	)
}

beforeEach(() => {
	ran = vi.fn<(...args: unknown[]) => Promise<null>>(() => Promise.resolve(null))
	canvas = document.createElement("div")
	canvas.tabIndex = 0
	document.body.append(canvas)
})

afterEach(() => {
	cleanup()
	canvas.remove()
	size.width = 4000
	smartArtPane.reset()
	Reflect.deleteProperty(Element.prototype, "getAnimations")
	vi.restoreAllMocks()
})

function command(name: string): HTMLButtonElement {
	return within(screen.getByRole("toolbar", { name: "Commands" })).getByRole<HTMLButtonElement>("button", { name })
}

async function open(trigger: string): Promise<void> {
	await waitFor(() => {
		expect(command(trigger).disabled).toBe(false)
	})
	canvas.focus()
	fireEvent.click(command(trigger))
	await screen.findByRole("menu")
}

async function backOnSlide(): Promise<void> {
	await waitFor(() => {
		expect(screen.queryByRole("menu")).toBeNull()
	})
	await act(() => Promise.resolve())
	expect(ran).toHaveBeenCalled()
	expect(document.activeElement).toBe(canvas)
}

describe("focus after a ribbon menu's command", () => {
	it.each<[string, PresentationGroups, SlideLayer["role"], string, string | RegExp]>([
		["Home ▸ Arrange's order", homeArrangeGroups, "shape", "Arrange", "Bring to front"],
		["Home ▸ Arrange's grouping", homeArrangeGroups, "group", "Arrange", "Ungroup"],
		["a date field", insertHeaderFooterGroups, "shape", "Date & time", /\d/],
		["Merge Shapes", mergeGroups, "shape", "Merge shapes", "Union"],
		["SmartArt's Add shape", smartartDesignGroups, "smartart", "Add shape", "Add shape after"],
		["SmartArt's Convert", smartartDesignGroups, "smartart", "Convert", "Convert to shapes"],
		["a theme", themeGroups, "shape", "Themes", "Slate"],
		["a pasted clip", homeGroups, "shape", "Paste options", "Paste"],
		["a new slide on a layout", homeGroups, "shape", "New slide with layout", "Two Content"],
		["a section removed", homeGroups, "shape", "Section", "Remove section"],
		["a placeholder", slideMasterGroups, "shape", "Insert Placeholder", "Text"],
		["a guide", viewGroups, "shape", "Grid and Guides", "Add vertical guide"]
	])("goes back to the slide for %s", async (_name, groups, role, trigger, item) => {
		mount(groups, role)
		await open(trigger)

		const first = screen.getAllByRole("menuitem", { name: item })[0]

		if (first === undefined) throw new Error("no item")

		fireEvent.click(first)
		await backOnSlide()
	})

	it("goes back to the slide for another layout", async () => {
		mount(homeGroups, "shape")
		await open("Layout")
		fireEvent.click(screen.getByRole("menuitemradio", { name: "Two Content" }))
		await backOnSlide()
	})

	it("goes back to the slide in a menu opened after a press on the ribbon's tab", async () => {
		mount(homeArrangeGroups, "shape")
		canvas.focus()

		const tab = screen.getByRole("tab", { name: "Tab" })

		// A press nothing prevents gives the tab the focus.
		if (fireEvent.mouseDown(tab)) tab.focus()

		fireEvent.click(tab, { detail: 1 })
		fireEvent.click(command("Arrange"))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Bring to front" }))
		await backOnSlide()
	})

	it("goes back to the slide for a chart picked in a type's submenu", async () => {
		mount(insertChartsGroups, "shape")
		await open("Chart")
		fireEvent.click(screen.getByRole("menuitem", { name: "Column" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Clustered" }))
		await backOnSlide()
	})

	it.each([
		["Change colors", /Accent 2/],
		["Style", /Moderate/],
		["Change layout", /list/i]
	])("goes back to the slide for SmartArt's %s", async (trigger, item) => {
		mount(smartartDesignGroups, "smartart")
		await open(trigger)

		const first = screen.getAllByRole("menuitemradio", { name: item })[0]

		if (first === undefined) throw new Error("no item")

		fireEvent.click(first)
		await backOnSlide()
	})

	it.each<[string, PresentationGroups, SlideLayer["role"], string, "menuitemradio" | "menuitemcheckbox", string | RegExp]>([
		["a chart type", chartGroups, "chart", "Chart type", "menuitemradio", "Line"],
		["a chart's legend", chartGroups, "chart", "Legend", "menuitemradio", "Top"],
		["a chart's axis", chartGroups, "chart", "Axes", "menuitemcheckbox", /axis/i],
		["a transition", transitionsGroups, "shape", "Transition", "menuitemradio", "Push"],
		["the transition in use, picked again", transitionsGroups, "shape", "Transition", "menuitemradio", "Fade"],
		["a transition's option", transitionsGroups, "shape", "Effect Options", "menuitemcheckbox", "Through Black"],
		["a transition's sound", transitionsGroups, "shape", "Sound", "menuitemradio", "No Sound"],
		["a sound looped", transitionsGroups, "shape", "Sound", "menuitemcheckbox", "Loop Until Next Sound"]
	])("goes back to the slide for %s", async (_name, groups, role, trigger, itemRole, item) => {
		mount(groups, role)
		await open(trigger)

		// The last of the axes: its gridlines.
		const last = screen.getAllByRole(itemRole, { name: item }).at(-1)

		if (last === undefined) throw new Error("no item")

		fireEvent.click(last)

		// A menu of settings stays open.
		if (screen.queryByRole("menu") !== null) fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })

		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
			expect(document.activeElement).toBe(canvas)
		})
	})

	it("goes back to the slide once a volume was picked and its menu closed", async () => {
		mount(videoGroups, "media")
		await open("Volume")
		fireEvent.click(screen.getByRole("menuitemradio", { name: "Low" }))
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
		await backOnSlide()
	})
})

describe("focus after a menu's command in a popup of a narrow ribbon", () => {
	it("goes to the menu's button, not to the popup's first control", async () => {
		size.width = 60
		mount(smartartDesignGroups, "smartart")
		canvas.focus()
		fireEvent.click(await screen.findByRole("button", { name: "More commands" }))

		const trigger = await screen.findByRole<HTMLButtonElement>("button", { name: "Change colors" })

		await waitFor(() => {
			expect(trigger.disabled).toBe(false)
			expect(document.activeElement?.closest("[data-ribbon-popup]")).not.toBeNull()
		})
		expect(document.activeElement).not.toBe(trigger)
		fireEvent.click(trigger)
		fireEvent.click(await screen.findByRole("menuitemradio", { name: /Accent 2/ }))
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		await act(() => Promise.resolve())
		expect(document.activeElement).toBe(trigger)
	})
})

// The Design tab beside the text pane, on a diagram that changes as the worker answers `answer`.
function PaneHarness({ ops, nodes, answer }: { ops: SmartArtOp[]; nodes: SmartArtNodeInfo[]; answer: () => Promise<boolean> }): ReactNode {
	const [selection] = useState(() => {
		const made = createShapeSelection()

		made.show(ref)
		made.set([7])

		return made
	})
	const [session] = useState(() => ({ smartArtInfo: () => Promise.resolve({ ...DIAGRAM, nodes: [...nodes] }) }))
	const [revision, setRevision] = useState(1)
	const editor = {
		info: INFO,
		render: {
			ref,
			index: 0,
			revision,
			hidden: false,
			background: {},
			layers: [
				{ shape: { slide: ref, id: 7 }, role: "smartart", drawing: {}, matrix: [1, 0, 0, 1, 0, 0], box: { id: 7, xfrm: FRAME } }
			],
			notesText: "",
			animated: false
		},
		selection,
		session,
		command: async (op: SmartArtOp): Promise<CommandResult> => {
			ops.push(op)

			if (!(await answer())) return { ok: false, refusal: "locked" }

			if (op.kind === "addNode") {
				nodes.splice(nodes.findIndex(node => node.id === op.relativeTo) + 1, 0, {
					id: op.id ?? "",
					level: 1,
					type: "node",
					text: ""
				})
			}

			setTimeout(() => {
				act(() => {
					setRevision(previous => previous + 1)
				})
			}, 0)

			return { ok: true, revision: revision + 1, dirty: true }
		}
	} as unknown as PresentationRibbonEditor

	return (
		<>
			<OfficeRibbon
				label="Ribbon"
				commandsLabel="Commands"
				tabs={[{ id: "tab", label: "Tab" }]}
				tab="tab"
				onTab={() => undefined}
				file={null}
				groups={smartartDesignGroups({ editable: true, phone: false, selection: new Set(), t: i18n.t.bind(i18n), editor })}
			/>
			<SmartArtTextPane
				editor={editor}
				editable
				phone={false}
			/>
		</>
	)
}

describe("Add shape with the caret in the SmartArt text pane", () => {
	const mountPane = async (answer: () => Promise<boolean>): Promise<{ ops: SmartArtOp[]; field: HTMLTextAreaElement }> => {
		const ops: SmartArtOp[] = []
		const nodes = ["{1}", "{2}"].map((id): SmartArtNodeInfo => ({ id, level: 1, type: "node", text: id }))

		smartArtPane.setOpen(true)
		render(
			<PaneHarness
				ops={ops}
				nodes={nodes}
				answer={answer}
			/>
		)

		const field = await screen.findByDisplayValue<HTMLTextAreaElement>("{1}")

		act(() => {
			field.focus()
		})

		return { ops, field }
	}
	const addAfter = async (): Promise<void> => {
		fireEvent.click(command("Add shape"))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Add shape after" }))
	}
	const menuGone = (): Promise<void> =>
		waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})

	it.each([
		["before", true],
		["after", false]
	])("puts the caret in the added node when the command answers %s the menu has closed", async (_name, first) => {
		let finish: () => void = () => undefined
		let answer: (ok: boolean) => void = () => undefined
		const { ops } = await mountPane(
			() =>
				new Promise(resolve => {
					answer = resolve
				})
		)

		// The menu's close animation, ended by `finish`.
		Object.defineProperty(Element.prototype, "getAnimations", {
			configurable: true,
			value(this: Element) {
				if (this.getAttribute("data-slot") !== "dropdown-menu-content" || !this.hasAttribute("data-closed")) return []

				return [
					{
						pending: false,
						playState: "running",
						finished: new Promise<void>(resolve => {
							finish = resolve
						})
					}
				]
			}
		})

		for (const relativeTo of ["{1}", undefined]) {
			const previous = ops.at(-1)

			await addAfter()
			await waitFor(() => {
				expect(ops.at(-1)).not.toBe(previous)
			})

			const op = ops.at(-1)

			if (op?.kind !== "addNode") throw new Error("no node added")

			// The second goes in after the first.
			expect(op.relativeTo).toBe(relativeTo ?? (previous?.kind === "addNode" ? previous.id : undefined))
			await new Promise(resolve => setTimeout(resolve, 50))

			const close = async (): Promise<void> => {
				await act(async () => {
					finish()
					await Promise.resolve()
				})
				await menuGone()
			}
			const reply = async (): Promise<void> => {
				await act(async () => {
					answer(true)
					await new Promise(resolve => setTimeout(resolve, 20))
				})
			}

			if (first) {
				await reply()
				expect(screen.queryByRole("menu", { hidden: true })).not.toBeNull()
				await close()
			} else {
				await close()
				await reply()
			}

			await waitFor(() => {
				expect(document.activeElement?.tagName).toBe("TEXTAREA")
				expect((document.activeElement as HTMLTextAreaElement).value).toBe("")
			})
			expect(smartArtPane.getSnapshot().node).toBe(op.id)
			expect(screen.getAllByRole("textbox")).toHaveLength(relativeTo === undefined ? 4 : 3)
		}
	})

	it("leaves the caret in its field when the command is refused", async () => {
		const { field } = await mountPane(() => Promise.resolve(false))

		await addAfter()
		await menuGone()
		await act(() => new Promise(resolve => setTimeout(resolve, 20)))
		expect(document.activeElement).toBe(field)
		expect(smartArtPane.getSnapshot().node).toBe("{1}")
	})
})
