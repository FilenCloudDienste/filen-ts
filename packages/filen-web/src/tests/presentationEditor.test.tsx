// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render as renderUi, screen, waitFor, within } from "@testing-library/react"
import { createRef, type ReactElement } from "react"
import { createTestQueryClient, queryClientWrapper } from "@/tests/testQueryClient"
import type { DeckOp, TextBody } from "@filen/office/core/presentation"
import type {
	CommandResult,
	OpenInfo,
	PresentationEvent,
	PresentationOpenOptions,
	PresentationSessionApi,
	SaveResult,
	SlideRender,
	SourceSpec
} from "@filen/office/dom/presentation"
import type { PresentationConnection, TextEditing } from "@filen/office/react/presentation"
import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { chordText } from "@/lib/keymap/keyText"
import { clearUserCombo, comboFor, setUserCombo, unbindAction } from "@/lib/keymap/registry"
import { parseCombo } from "@filen/shared/keymap"
import { ownedFileItem } from "@/tests/fixtures/sdk"
import type { PresentationSaveSource } from "@/features/drive/lib/previewSave.logic"
import type { PresentationEditing } from "@/features/presentation/hooks/usePresentationSession"

// The presentation editor around an open deck: its ribbon (the tabs that have groups, Home's groups in order, the
// reduced set of a deck that can only be viewed), the slide commands from the ribbon, the slide list's keys, menu and
// section headers, the save state, the File menu and the overlay's save source.

interface FakeEngine {
	listener: ((event: PresentationEvent) => void) | null
	opens: { source: SourceSpec; options: PresentationOpenOptions }[]
	commands: DeckOp[]
	answer: CommandResult
	steps: string[]
	saves: { reason: string }[]
	// Slides whose render the worker holds back until `release` (they never arrive otherwise).
	held: Map<number, () => void>
	// The reason the worker refuses a slide's (or layout's) render with.
	refused: Map<number, string>
	// The slide a test adds has no placeholder.
	bare?: boolean
	// Runs as a command arrives, before its answer (a test's "changed" event).
	onCommand?: ((op: DeckOp) => void) | undefined
	// Runs as an undo or redo arrives, before its answer.
	onStep?: (() => void) | undefined
	// The slides' titles where a test changes them, and whether an outline read answers after the page's own turn (with
	// the text as it was asked for).
	titles: Map<number, string>
	outlineLate: boolean
	// The Outline view's read fails.
	outlineFails: boolean
	// Slide 1's title placeholder holds no text body.
	outlineEmptyTitle: boolean
	// The slide an outline read answers as unreadable.
	outlineUnreadable?: number | undefined
	disposed: number
}

// Typing in an open body the worker has not answered yet, as the text store reports it; the commands the shell sent
// through the text store and the link-key listeners registered on it; the props the open body's editor was given; the
// user's keymap overrides.
interface Typing {
	pending: boolean
	notify: () => void
	commands: unknown[]
	linkListeners: number
	editorProps: Record<string, unknown>[]
	overrides: Record<string, string>
	// A body open in the text editor, as the store reports it (a test's stand-in controller).
	active?: unknown
}

const { sdk, engine, settings, toasts, typing } = vi.hoisted(() => ({
	typing: ((): Typing => ({ pending: false, notify: () => undefined, commands: [], linkListeners: 0, editorProps: [], overrides: {} }))(),
	sdk: {
		openRangePort: vi.fn(() => Promise.resolve()),
		openLinkedRangePortAnon: vi.fn(() => Promise.resolve()),
		cancelPreviewDownload: vi.fn(() => Promise.resolve())
	},
	engine: ((): FakeEngine => ({
		listener: null,
		opens: [],
		commands: [],
		answer: { ok: true, revision: 1, dirty: true },
		steps: [],
		saves: [],
		held: new Map(),
		refused: new Map(),
		outlineFails: false,
		outlineEmptyTitle: false,
		titles: new Map(),
		outlineLate: false,
		disposed: 0
	}))(),
	settings: { loaded: true, autosave: true, authorName: null },
	toasts: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() }
}))

vi.mock("@/lib/keymap/registry", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/keymap/registry")>()),
	useBindings: () => typing.overrides
}))
vi.mock("comlink", () => ({ transfer: (value: unknown) => value }))
vi.mock("sonner", () => ({ toast: toasts }))
vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 4000, height: 40 }) }))
vi.mock("@/features/office/lib/officeSettings", () => ({
	loadOfficeSettings: () => Promise.resolve(),
	useOfficeSettings: () => settings,
	saveOfficeAutosave: () => Promise.resolve()
}))
vi.mock("@filen/office/react/presentation", async importOriginal => ({
	...(await importOriginal<typeof import("@filen/office/react/presentation")>().then(actual => ({
		...actual,
		createTextEditing: () => {
			const real = actual.createTextEditing()
			const listeners = new Set<() => void>()

			typing.notify = () => {
				for (const listener of listeners) listener()
			}

			return Object.create(real, {
				pending: { get: () => typing.pending || real.pending },
				active: { get: () => typing.active ?? real.active },
				command: {
					value: (op: unknown, session: Parameters<typeof real.command>[1]) => {
						typing.commands.push(op)

						return real.command(op as Parameters<typeof real.command>[0], session)
					}
				},
				onLinkRequest: {
					value: (listener: () => void) => {
						typing.linkListeners++

						const off = real.onLinkRequest(listener)

						return () => {
							typing.linkListeners--
							off()
						}
					}
				},
				subscribe: {
					value: (listener: () => void) => {
						listeners.add(listener)

						const off = real.subscribe(listener)

						return () => {
							listeners.delete(listener)
							off()
						}
					}
				}
			}) as typeof real
		}
	}))),
	// The selection layer and the text editor stand in: a button enters the first shape's text, the editor keeps its props.
	ShapeEditLayer: ({ onEnterText }: { onEnterText?: (shape: { slide: number; id: number }) => void }) => (
		<button
			type="button"
			onClick={() => onEnterText?.({ slide: 1, id: 4 })}
		>
			enter text
		</button>
	),
	PresentationTextEditor: (props: Record<string, unknown>) => {
		typing.editorProps.push(props)

		return null
	},
	paintSlide: (_render: unknown, context: { document: Document }) => ({
		root: context.document.createElement("div"),
		release: () => undefined
	}),
	paintEditorSlide: (_render: unknown, context: { document: Document }) => ({
		root: context.document.createElement("div"),
		release: () => undefined
	})
}))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: sdk }))
vi.mock("@/features/presentation/lib/presentationEngine", () => ({
	presentationPool: {},
	connectPresentation: (
		_pool: unknown,
		source: SourceSpec,
		listener: (event: PresentationEvent) => void,
		options: PresentationOpenOptions
	): PresentationConnection => {
		engine.listener = listener
		engine.opens.push({ source, options })

		const session = {
			render: (refs: number[]) => {
				const reason = engine.refused.get(refs[0] ?? 0)

				if (reason !== undefined) return Promise.reject(Object.assign(new Error(reason), { reason }))

				const held = refs.filter(ref => engine.held.has(ref))

				if (held.length === 0) return Promise.resolve(refs.map(ref => slideRender(ref)))

				return new Promise(resolve => {
					for (const ref of held)
						engine.held.set(ref, () => {
							resolve(refs.map(each => slideRender(each)))
						})
				})
			},
			thumbnails: () => new Promise(() => undefined),
			image: () => Promise.resolve(null),
			// The notes pane's review of the slide in view: never answered here.
			review: () => new Promise(() => undefined),
			// The Outline view's text: each slide's title, the second slide a body with a second-level line.
			outlineText: () => {
				if (engine.outlineFails) return Promise.reject(new Error("unreadable"))

				const slides = [1, 2, 3].map(ref => ({
					index: ref - 1,
					ref,
					revision: 0,
					...(ref === engine.outlineUnreadable ? { unreadable: true } : {}),
					title: {
						id: 2,
						body:
							ref === 1 && engine.outlineEmptyTitle
								? undefined
								: outlineBody([[engine.titles.get(ref) ?? `Slide ${String(ref)}`, 0]]),
						locked: false
					},
					...(ref === 2
						? {
								body: {
									id: 3,
									body: outlineBody([
										["Point", 0],
										["Detail", 1]
									]),
									locked: false
								}
							}
						: {})
				}))

				return engine.outlineLate
					? new Promise(resolve => {
							setTimeout(resolve, 0, slides)
						})
					: Promise.resolve(slides)
			},
			command: (op: DeckOp) => {
				engine.commands.push(op)
				engine.onCommand?.(op)

				return Promise.resolve(engine.answer)
			},
			undo: () => {
				engine.steps.push("undo")
				engine.onStep?.()

				return Promise.resolve({ ok: true, revision: 0, dirty: false })
			},
			redo: () => {
				engine.steps.push("redo")
				engine.onStep?.()

				return Promise.resolve({ ok: true, revision: 1, dirty: true })
			},
			save: (options: { reason: string }) => {
				engine.saves.push({ reason: options.reason })

				return new Promise<SaveResult>(() => undefined)
			},
			close: () => undefined
		} as unknown as PresentationSessionApi

		return {
			session,
			unlock: () => undefined,
			dispose: () => {
				engine.disposed++
			}
		}
	}
}))

const { PresentationViewer } = await import("@/features/presentation/components/presentationViewer")
const { DEFAULT_OFFICE_VIEW_SETTINGS, setOfficeViewSettings } = await import("@/features/office/lib/officeViewSettings")
const { slideReview } = await import("@/features/presentation/components/commentsPane.logic")

registerAllActions()

const UUID = "aaaaaaaa-0000-0000-0000-000000000078"
const LAYOUT_TITLE = 900
const LAYOUT_CONTENT = 901
const MASTER = 800

// A placeholder's body of plain paragraphs, each with its list level.
function outlineBody(lines: readonly (readonly [string, number])[]): TextBody {
	return {
		bodyPr: {},
		paragraphs: lines.map(([text, level]) => ({ pPr: level === 0 ? {} : { lvl: level }, runs: [{ kind: "r", text, rPr: {} }] }))
	}
}

function slideRender(ref: number): SlideRender {
	return {
		ref,
		index: ref - 1,
		revision: 0,
		hidden: false,
		layout: ref === 1 ? LAYOUT_TITLE : LAYOUT_CONTENT,
		background: { width: 960, height: 540, itemCount: 0 },
		// The slide a test adds (ref 4) has a title placeholder, the body its first placeholder key opens.
		layers: ref === 4 && !engine.bare ? [{ shape: { slide: 4, id: 7 }, box: { id: 7, body: "placeholder" } }] : [],
		notesText: "",
		animated: false
	} as unknown as SlideRender
}

function info(change: Partial<OpenInfo> = {}): OpenInfo {
	return {
		format: "pptx",
		variant: "pptx",
		slides: [
			{ ref: 1, hidden: false },
			{ ref: 2, hidden: false },
			{ ref: 3, hidden: false }
		],
		layouts: [
			{ ref: LAYOUT_TITLE, master: MASTER, type: "title", name: "Title Slide" },
			{ ref: LAYOUT_CONTENT, master: MASTER, type: "obj", name: "Title and Content" }
		],
		size: { cx: 12_192_000, cy: 6_858_000 },
		notesSize: { cx: 6_858_000, cy: 9_144_000 },
		sections: [],
		customShows: [],
		protection: { writeProtected: false, encrypted: false },
		gate: [],
		editable: true,
		locks: 0,
		packageBytes: 5000,
		source: "range",
		...change
	} as unknown as OpenInfo
}

function editing(change: Partial<PresentationEditing> = {}): PresentationEditing & { saveRef: { current: PresentationSaveSource | null } } {
	return {
		writable: true,
		renamed: false,
		onDirtyChange: vi.fn(),
		saveRef: createRef<PresentationSaveSource | null>(),
		onSave: vi.fn(() => true),
		requestSave: vi.fn(() => Promise.resolve(true)),
		onAutosave: vi.fn(() => true),
		...change
	}
}

function render(ui: ReactElement) {
	return renderUi(ui, { wrapper: queryClientWrapper(createTestQueryClient()) })
}

function emit(event: PresentationEvent): Promise<void> {
	return act(async () => {
		engine.listener?.(event)
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

async function openEditor(change: Partial<OpenInfo> = {}, edit = editing(), name = "deck.pptx", inOverlay = false) {
	const viewer = (
		<PresentationViewer
			item={ownedFileItem(name, "application/vnd.openxmlformats-officedocument.presentationml.presentation", {
				uuid: UUID,
				size: 5000n
			})}
			alt={name}
			variant="drive"
			editing={edit}
		/>
	)

	// The preview overlay is itself an open dialog around the editor.
	render(
		inOverlay ? (
			<div
				role="dialog"
				data-open=""
			>
				{viewer}
			</div>
		) : (
			viewer
		)
	)
	await waitFor(() => {
		expect(engine.opens).toHaveLength(1)
	})
	await emit({ type: "opened", info: info(change) })
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})

	return edit
}

// The key's text as the platform shows it (⌘S on Apple, Ctrl+S elsewhere).
function saveKey(combo: string): string {
	const chord = parseCombo(combo)[0]

	if (chord === undefined) {
		throw new Error("no chord")
	}

	return chordText(chord)
}

function commands(): HTMLElement {
	return screen.getByRole("toolbar", { name: "Commands" })
}

function rail(): HTMLElement {
	return screen.getByRole("listbox", { name: "Slides" })
}

afterEach(() => {
	typing.active = undefined
	cleanup()
	vi.clearAllMocks()
	engine.listener = null
	engine.opens = []
	engine.commands = []
	engine.steps = []
	engine.saves = []
	engine.answer = { ok: true, revision: 1, dirty: true }
	engine.held = new Map()
	engine.refused = new Map()
	engine.bare = false
	engine.onCommand = undefined
	engine.onStep = undefined
	engine.titles = new Map()
	engine.outlineLate = false
	engine.outlineFails = false
	engine.outlineEmptyTitle = false
	engine.outlineUnreadable = undefined
	engine.disposed = 0
	settings.autosave = true
	setOfficeViewSettings(DEFAULT_OFFICE_VIEW_SETTINGS)
	typing.pending = false
	typing.commands = []
	typing.editorProps = []
	typing.overrides = {}
})

describe("presentation editor slide failure", () => {
	const FAILED = "This slide couldn't be shown."

	it("says a slide couldn't be shown and shows it once Try again renders it", async () => {
		engine.refused.set(1, "failed")
		await openEditor()
		// The stream ends without the slide: it is asked for by itself.
		await emit({ type: "slides", renders: [], final: true })
		expect(screen.getByText(FAILED)).toBeTruthy()

		engine.refused.clear()
		fireEvent.click(screen.getByRole("button", { name: "Try again" }))
		await act(() => new Promise(resolve => setTimeout(resolve, 0)))
		expect(screen.queryByText(FAILED)).toBeNull()
		expect(document.querySelector(".fo-slide-frame")?.hasAttribute("data-fo-pending")).toBe(false)
	})

	it("says so for a layout in the Slide Master view, and not once the view closes", async () => {
		engine.refused.set(LAYOUT_TITLE, "malformed")
		await openEditor()
		await emit({ type: "slides", renders: [], final: true })
		expect(screen.queryByText(FAILED)).toBeNull()

		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(within(commands()).getByRole("button", { name: "Slide Master" }))
		await act(() => new Promise(resolve => setTimeout(resolve, 0)))
		expect(screen.getByText(FAILED)).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()

		fireEvent.click(within(commands()).getByRole("button", { name: "Close Master View" }))
		await act(() => new Promise(resolve => setTimeout(resolve, 0)))
		expect(screen.queryByText(FAILED)).toBeNull()
	})
})

describe("presentation editor ribbon", () => {
	it("opens an editable deck in the editor with the tabs that have commands, and Home's groups in order", async () => {
		await openEditor()

		expect(engine.opens[0]?.options.viewOnly).toBe(false)

		const tabs = screen.getAllByRole("tab").map(tab => tab.textContent)

		expect(tabs.slice(0, 2)).toEqual(["Home", "Insert"])
		expect(tabs).toContain("View")
		expect(
			within(commands())
				.getAllByRole("group")
				.map(group => group.getAttribute("aria-label"))
				.slice(0, 3)
		).toEqual(["Undo", "Clipboard", "Slides"])
		expect(screen.getByRole("button", { name: "File" })).toBeTruthy()
		expect(screen.getByRole("button", { name: "Present" })).toBeTruthy()
	})

	it("opens without the slide thumbnails or notes when this device's settings say so", async () => {
		// As read on this device during boot.
		setOfficeViewSettings({ slideRail: false, notesPane: false })
		await openEditor()

		expect(screen.queryByRole("listbox", { name: "Slides" })).toBeNull()
		expect(screen.queryByRole("textbox", { name: "Speaker notes" })).toBeNull()
	})

	it("shows a deck that can only be viewed with the reduced tabs, its reasons, and no save", async () => {
		await openEditor({ gate: ["signed"], editable: false })

		const tabs = screen.getAllByRole("tab").map(tab => tab.textContent)

		expect(tabs).not.toContain("Home")
		expect(tabs).not.toContain("Insert")
		expect(tabs).toContain("View")
		fireEvent.click(screen.getByRole("button", { name: "View only" }))
		expect(await screen.findByText("It's digitally signed; a change would break the signature.")).toBeTruthy()
		expect(screen.getByText("Read-only: this presentation is digitally signed, and editing it would break the signature.")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		expect(screen.queryByRole("menuitem", { name: /^Save/u })).toBeNull()
		expect(screen.queryByRole("menuitemcheckbox", { name: /Save automatically/u })).toBeNull()
	})

	it("opens a file it may not save (in the trash) view-only, saying why", async () => {
		await openEditor({ editable: false }, editing({ writable: false }))

		expect(engine.opens[0]?.options.viewOnly).toBe(true)
		expect(screen.queryByRole("tab", { name: "Home" })).toBeNull()
	})

	it("adds a slide after the current one on the layout PowerPoint picks, and shows it", async () => {
		await openEditor()

		// Slide 1 is a title slide: the new one takes its master's Title and Content.
		fireEvent.click(within(commands()).getByRole("button", { name: "New slide" }))
		await waitFor(() => {
			expect(engine.commands).toEqual([{ family: "slide", kind: "add", at: 1, layout: LAYOUT_CONTENT }])
		})
	})

	it("refuses a command with its typed reason", async () => {
		await openEditor()
		engine.answer = { ok: false, refusal: "locked" }

		fireEvent.click(within(commands()).getByRole("button", { name: "Delete slide" }))
		await waitFor(() => {
			expect(toasts.error).toHaveBeenCalledWith("That part of the presentation is locked and can't be changed here.")
		})
	})

	it("enables Undo and Redo from the history the session reports, and runs them", async () => {
		await openEditor()

		const undo = within(commands()).getByRole("button", { name: "Undo" })

		expect(undo.hasAttribute("disabled")).toBe(true)
		await emit({ type: "changed", revision: 1, dirty: true, canUndo: true, canRedo: false, slides: [] })
		expect(undo.hasAttribute("disabled")).toBe(false)
		fireEvent.click(undo)
		await waitFor(() => {
			expect(engine.steps).toEqual(["undo"])
		})
	})
})

describe("presentation editor new slide from a placeholder key", () => {
	// Ctrl+Enter past the last placeholder of slide 1: a new slide (ref 4) after it, whose render the worker holds back.
	async function addSlideFromText(): Promise<void> {
		await openEditor()
		// The open window's renders, as the worker streams them.
		await emit({ type: "slides", renders: [1, 2, 3].map(slideRender), final: true } as unknown as PresentationEvent)
		engine.held.set(4, () => undefined)
		engine.onCommand = op => {
			if (op.family !== "slide" || op.kind !== "add") return

			engine.listener?.({
				type: "changed",
				revision: 2,
				dirty: true,
				canUndo: true,
				canRedo: false,
				slides: [4],
				info: { slides: [1, 4, 2, 3].map(ref => ({ ref, hidden: false })) }
			} as unknown as PresentationEvent)
		}
		fireEvent.click(screen.getByRole("button", { name: "enter text" }))

		const navigate = typing.editorProps.at(-1)?.["onNavigate"] as (to: { kind: "addSlide" }) => void

		await act(async () => {
			navigate({ kind: "addSlide" })
			await new Promise(resolve => setTimeout(resolve, 0))
		})
		// On the layout of the slide the key was pressed on.
		expect(engine.commands).toContainEqual({ family: "slide", kind: "add", at: 1, layout: LAYOUT_TITLE })
	}

	function openedOnNewSlide(): number {
		return typing.editorProps.filter(props => (props["shape"] as { slide: number } | undefined)?.slide === 4).length
	}

	it("lets the deck close when the editor closes before the new slide rendered, and leaves no Comments pane open", async () => {
		await addSlideFromText()
		act(() => {
			slideReview.setOpen(true)
		})

		cleanup()
		await act(() => new Promise(resolve => setTimeout(resolve, 10)))

		expect(engine.disposed).toBeGreaterThan(0)
		expect(slideReview.getSnapshot().open).toBe(false)
	})

	it("opens no text on the new slide when its render arrives after another slide is in view", async () => {
		await addSlideFromText()

		fireEvent.click(screen.getByRole("option", { name: "Slide 1 of 4" }))
		await act(async () => {
			engine.held.get(4)?.()
			await new Promise(resolve => setTimeout(resolve, 0))
		})
		fireEvent.click(screen.getByRole("option", { name: "Slide 2 of 4" }))
		await act(() => new Promise(resolve => setTimeout(resolve, 0)))

		expect(openedOnNewSlide()).toBe(0)
	})

	// Whether keys typed now are held for a body that is to open, as the editor left by the key carries them.
	function carryKeys(): () => boolean {
		return (typing.editorProps.at(-1)?.["editing"] as TextEditing).carry([], { onCancel: () => undefined, keys: {} })
	}

	it("gives the keys held for the new slide back to the page when it has no placeholder", async () => {
		await addSlideFromText()

		const held = carryKeys()

		expect(held()).toBe(true)
		engine.bare = true
		await act(async () => {
			engine.held.get(4)?.()
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		expect(openedOnNewSlide()).toBe(0)
		expect(held()).toBe(false)
	})

	it("holds no keys where no slide can be added", async () => {
		await openEditor()
		await emit({
			type: "slides",
			renders: [1, 2, 3].map(ref => ({ ...slideRender(ref), layout: undefined })),
			final: true
		} as unknown as PresentationEvent)
		fireEvent.click(screen.getByRole("button", { name: "enter text" }))

		const navigate = typing.editorProps.at(-1)?.["onNavigate"] as (to: { kind: "addSlide" }) => void
		const held = carryKeys()

		act(() => {
			navigate({ kind: "addSlide" })
		})

		expect(engine.commands).toEqual([])
		expect(held()).toBe(false)
	})

	it("opens the new slide's first placeholder once its render arrives while it is in view", async () => {
		await addSlideFromText()
		await act(async () => {
			engine.held.get(4)?.()
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		expect(openedOnNewSlide()).toBeGreaterThan(0)
	})
})

describe("presentation editor slide show keys", () => {
	it("starts the show with F5 and Shift+F5, and takes no editor key while it runs", async () => {
		await openEditor()

		const f5 = new KeyboardEvent("keydown", { key: "F5", code: "F5", bubbles: true, cancelable: true })

		act(() => {
			rail().dispatchEvent(f5)
		})
		expect(f5.defaultPrevented).toBe(true)

		const stage = await screen.findByRole("region", { name: "Slide show" })

		for (const key of ["m", "d", "z"]) fireEvent.keyDown(stage, { key, code: `Key${key.toUpperCase()}`, ctrlKey: true, metaKey: true })

		fireEvent.keyDown(stage, { key: "Escape", code: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("region", { name: "Slide show" })).toBeNull()
		})
		expect(engine.commands).toEqual([])
		expect(engine.steps).toEqual([])

		fireEvent.keyDown(rail(), { key: "F5", code: "F5", shiftKey: true })
		expect(await screen.findByRole("region", { name: "Slide show" })).toBeTruthy()
	})
})

describe("presentation editor presenter view key", () => {
	it("opens the presenter view with Alt+F5 and runs the show under it", async () => {
		await openEditor()

		const open = vi.spyOn(window, "open").mockReturnValue(null)
		const key = new KeyboardEvent("keydown", { key: "F5", code: "F5", altKey: true, bubbles: true, cancelable: true })

		act(() => {
			rail().dispatchEvent(key)
		})
		expect(key.defaultPrevented).toBe(true)
		expect(open).toHaveBeenCalled()
		expect(await screen.findByRole("region", { name: "Slide show" })).toBeTruthy()
		open.mockRestore()
	})
})

describe("presentation editor slide show key repeat", () => {
	// A held F5's repeats are the browser's reload: taken, and they start nothing.
	it("keeps a repeated F5 from reloading the page, and starts no show on it", async () => {
		await openEditor()

		const held = new KeyboardEvent("keydown", { key: "F5", code: "F5", repeat: true, bubbles: true, cancelable: true })

		act(() => {
			rail().dispatchEvent(held)
		})
		expect(held.defaultPrevented).toBe(true)
		expect(screen.queryByRole("region", { name: "Slide show" })).toBeNull()
	})
})

describe("presentation editor slide list", () => {
	it("deletes, moves, extends and duplicates with the keys, on the selection", async () => {
		await openEditor()

		const list = rail()

		fireEvent.keyDown(list, { key: "ArrowDown", code: "ArrowDown", shiftKey: true })
		fireEvent.keyDown(list, { key: "Delete", code: "Delete" })
		await waitFor(() => {
			expect(engine.commands.at(-1)).toEqual({ family: "slide", kind: "delete", slides: [1, 2] })
		})

		fireEvent.click(screen.getByRole("option", { name: "Slide 3 of 3" }))
		fireEvent.keyDown(list, { key: "ArrowUp", code: "ArrowUp", ctrlKey: true })
		await waitFor(() => {
			expect(engine.commands.at(-1)).toEqual({ family: "slide", kind: "move", slides: [3], to: 1 })
		})

		fireEvent.keyDown(list, { key: "d", code: "KeyD", ctrlKey: true })
		await waitFor(() => {
			expect(engine.commands.at(-1)).toEqual({ family: "slide", kind: "duplicate", slide: 3, at: 3 })
		})

		// Ctrl+Shift+D, PowerPoint's Duplicate Slide wherever the focus is.
		const count = engine.commands.length

		fireEvent.keyDown(list, { key: "D", code: "KeyD", ctrlKey: true, shiftKey: true })
		await waitFor(() => {
			expect(engine.commands.length).toBe(count + 1)
		})
		expect(engine.commands.at(-1)).toMatchObject({ family: "slide", kind: "duplicate" })

		fireEvent.keyDown(list, { key: "m", code: "KeyM", ctrlKey: true })
		await waitFor(() => {
			expect(engine.commands.at(-1)).toMatchObject({ family: "slide", kind: "add" })
		})
	})

	it("leaves the current slide out of a range, or of all slides, when it is toggled off", async () => {
		await openEditor()

		const list = rail()
		const option = (index: number): HTMLElement => within(list).getByRole("option", { name: `Slide ${String(index)} of 3` })

		fireEvent.click(option(3), { shiftKey: true })
		fireEvent.click(option(3), { ctrlKey: true, metaKey: true })
		expect(option(3).getAttribute("aria-selected")).toBe("false")
		fireEvent.keyDown(list, { key: "Delete", code: "Delete" })
		await waitFor(() => {
			expect(engine.commands).toEqual([{ family: "slide", kind: "delete", slides: [1, 2] }])
		})

		fireEvent.click(option(2))
		fireEvent.keyDown(list, { key: "a", code: "KeyA", ctrlKey: true })
		fireEvent.click(option(2), { ctrlKey: true, metaKey: true })
		fireEvent.keyDown(list, { key: "Delete", code: "Delete" })
		await waitFor(() => {
			expect(engine.commands.at(-1)).toEqual({ family: "slide", kind: "delete", slides: [1, 3] })
		})
	})

	it("adds a slide with Ctrl+M from a slide's text or the notes, and takes no other editor key there", async () => {
		await openEditor()

		const region = screen.getByRole("region", { name: "deck.pptx" })
		const host = document.createElement("div")
		const body = document.createElement("div")
		const field = document.createElement("input")

		host.setAttribute("data-fo-text-editor", "")
		body.setAttribute("contenteditable", "true")
		Object.defineProperty(body, "isContentEditable", { value: true })
		host.append(body)
		region.append(host, field)

		// Duplicate and undo stay the text body's; another text field takes none.
		fireEvent.keyDown(body, { key: "D", code: "KeyD", ctrlKey: true, metaKey: true, shiftKey: true })
		fireEvent.keyDown(body, { key: "z", code: "KeyZ", ctrlKey: true, metaKey: true })
		fireEvent.keyDown(field, { key: "m", code: "KeyM", ctrlKey: true })
		expect(engine.commands).toEqual([])
		expect(engine.steps).toEqual([])

		const key = new KeyboardEvent("keydown", { key: "m", code: "KeyM", ctrlKey: true, bubbles: true, cancelable: true })

		act(() => {
			body.dispatchEvent(key)
		})
		expect(key.defaultPrevented).toBe(true)
		await waitFor(() => {
			expect(engine.commands.at(-1)).toMatchObject({ family: "slide", kind: "add" })
		})
		expect(engine.commands).toHaveLength(1)
		host.remove()
		field.remove()
	})

	it("shows the deck's sections before their slides and adds one at the current slide", async () => {
		await openEditor({
			sections: [
				{ id: "{A}", name: "Intro", slides: [1] },
				{ id: "{B}", name: "Body", slides: [2, 3] }
			] as never
		})

		expect([...document.querySelectorAll(".fo-slide-rail-section")].map(header => header.textContent)).toEqual(["Intro", "Body"])
		expect(screen.getByRole("option", { name: "Section Body, Slide 2 of 3" })).toBeTruthy()

		fireEvent.click(screen.getByRole("option", { name: "Slide 3 of 3" }))
		fireEvent.click(within(commands()).getByRole("button", { name: "Section" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Add section" }))

		const field = await screen.findByLabelText("Section name")

		fireEvent.change(field, { target: { value: "End" } })
		fireEvent.click(screen.getByRole("button", { name: "Add" }))
		await waitFor(() => {
			expect(engine.commands.at(-1)).toMatchObject({
				family: "slide",
				kind: "setSections",
				sections: [{ name: "Intro" }, { name: "Body", slides: [2] }, { name: "End", slides: [3] }]
			})
		})
	})
})

describe("presentation editor ribbon Escape", () => {
	it("gives the slide focus with Escape on a ribbon control, keeping the key from closing the preview", async () => {
		await openEditor({}, editing(), "deck.pptx", true)

		const tab = screen.getAllByRole("tab")[0]

		if (tab === undefined) throw new Error("no tab")

		act(() => {
			tab.focus()
		})
		expect(fireEvent.keyDown(tab, { key: "Escape" })).toBe(false)
		expect(document.activeElement?.hasAttribute("data-preview-surface")).toBe(true)
		expect(screen.getByRole("region", { name: "deck.pptx" }).contains(document.activeElement)).toBe(true)
	})
})

describe("presentation editor pane Escape", () => {
	it("gives the slide focus with Escape in the slide rail, keeping the key from closing the preview", async () => {
		await openEditor({}, editing(), "deck.pptx", true)

		const option = within(screen.getByRole("listbox", { name: "Slides" })).getAllByRole("option")[0]

		if (option === undefined) throw new Error("no slide")

		act(() => {
			option.focus()
		})
		expect(fireEvent.keyDown(option, { key: "Escape" })).toBe(false)
		expect(document.activeElement?.hasAttribute("data-preview-surface")).toBe(true)
	})
})

describe("presentation editor find", () => {
	it("opens find and replace with their keys and from the ribbon inside the preview overlay", async () => {
		await openEditor({}, editing(), "deck.pptx", true)

		const slide = screen.getByRole("region", { name: "deck.pptx" })

		fireEvent.keyDown(slide, { key: "f", code: "KeyF", ctrlKey: true, metaKey: true })
		expect(await screen.findByRole("searchbox", { name: "Find" })).toBeTruthy()
		fireEvent.click(screen.getByRole("button", { name: "Close find" }))
		await waitFor(() => {
			expect(screen.queryByRole("searchbox", { name: "Find" })).toBeNull()
		})
		fireEvent.click(within(commands()).getByRole("button", { name: /^Find/u }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Replace" }))
		expect(await screen.findByRole("searchbox", { name: "Find" })).toBeTruthy()
		expect(screen.getByRole("textbox", { name: "Replace with" })).toBeTruthy()
	})

	it("takes its keys with focus on the preview overlay itself (left there after a click in Safari and macOS Firefox)", async () => {
		await openEditor({}, editing(), "deck.pptx", true)

		const overlay = screen.getByRole("region", { name: "deck.pptx" }).closest<HTMLElement>('[role="dialog"]')

		if (overlay === null) throw new Error("no overlay")

		fireEvent.keyDown(overlay, { key: "f", code: "KeyF", ctrlKey: true, metaKey: true })
		expect(await screen.findByRole("searchbox", { name: "Find" })).toBeTruthy()
		fireEvent.click(screen.getByRole("button", { name: "Close find" }))

		// F6 goes to the ribbon from there too.
		fireEvent.keyDown(overlay, { key: "F6", code: "F6" })
		expect(document.activeElement?.closest("[data-office-ribbon]")).not.toBeNull()
	})

	it("keeps F6 in a menu opened from the ribbon, whose keys bubble to the editor through React", async () => {
		await openEditor({}, editing(), "deck.pptx", true)
		fireEvent.click(within(commands()).getByRole("button", { name: /^Find/u }))

		const item = await screen.findByRole("menuitem", { name: "Replace" })

		act(() => {
			item.focus()
		})
		expect(fireEvent.keyDown(item, { key: "F6", code: "F6" })).toBe(true)
		expect(document.activeElement).toBe(item)
	})

	it("gives focus back to the open body's editor when Find closes, else to the slide", async () => {
		await openEditor({}, editing(), "deck.pptx", true)

		const region = screen.getByRole("region", { name: "deck.pptx" })
		// The notes editor, open and focused (its body is the store's active one).
		const host = document.createElement("div")
		const body = document.createElement("div")

		host.setAttribute("data-fo-text-editor", "")
		body.setAttribute("contenteditable", "true")
		body.tabIndex = 0
		host.append(body)
		region.append(host)
		typing.active = {
			shape: { slide: 256, id: 2 },
			defaults: { paragraph: () => ({}) },
			format: () => ({ run: {}, paragraph: {}, bodyPr: {} }),
			run: () => true,
			setBodyPr: () => undefined,
			subscribe: () => () => undefined
		}
		body.focus()

		fireEvent.keyDown(body, { key: "f", code: "KeyF", ctrlKey: true, metaKey: true })
		fireEvent.keyDown(await screen.findByRole("searchbox", { name: "Find" }), { key: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("searchbox", { name: "Find" })).toBeNull()
		})
		expect(document.activeElement).toBe(body)

		// No body open: the slide.
		typing.active = undefined
		host.remove()
		fireEvent.keyDown(region, { key: "f", code: "KeyF", ctrlKey: true, metaKey: true })
		fireEvent.keyDown(await screen.findByRole("searchbox", { name: "Find" }), { key: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("searchbox", { name: "Find" })).toBeNull()
		})
		// The slide's area (the canvas around the slide editor).
		expect(document.activeElement?.hasAttribute("data-preview-surface")).toBe(true)
		expect(region.contains(document.activeElement)).toBe(true)
	})

	it("stands down for a key pressed in a dialog over the editor", async () => {
		await openEditor({}, editing(), "deck.pptx", true)
		render(
			<div
				role="dialog"
				data-open=""
			>
				<input aria-label="Other" />
			</div>
		)
		fireEvent.keyDown(screen.getByRole("textbox", { name: "Other" }), { key: "f", code: "KeyF", ctrlKey: true, metaKey: true })
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0))
		})
		expect(screen.queryByRole("searchbox", { name: "Find" })).toBeNull()
	})
})

describe("presentation editor saving", () => {
	it("says there are unsaved changes, tells the overlay, and gives it a save source", async () => {
		const edit = await openEditor()

		expect(edit.saveRef.current).not.toBeNull()
		await emit({ type: "changed", revision: 1, dirty: true, slides: [] })
		expect(screen.getByText("Unsaved changes")).toBeTruthy()
		expect(edit.onDirtyChange).toHaveBeenLastCalledWith(true)

		fireEvent.click(screen.getByRole("button", { name: "File" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Save/u }))
		expect(edit.onSave).toHaveBeenCalledTimes(1)

		await act(async () => {
			await edit.saveRef.current?.({ auto: false })
		})
		expect(engine.saves).toEqual([{ reason: "user" }])
		expect(screen.getByText("Saving…")).toBeTruthy()
	})

	it("tells the overlay again about each edit made to a deck already unsaved", async () => {
		const edit = await openEditor()

		await emit({ type: "changed", revision: 1, dirty: true, slides: [] })
		expect(edit.onDirtyChange).toHaveBeenLastCalledWith(true)
		vi.mocked(edit.onDirtyChange).mockClear()
		await emit({ type: "changed", revision: 2, dirty: true, slides: [] })
		expect(edit.onDirtyChange).toHaveBeenLastCalledWith(true)

		vi.mocked(edit.onDirtyChange).mockClear()
		act(() => {
			typing.pending = true
			typing.notify()
		})
		expect(edit.onDirtyChange).toHaveBeenLastCalledWith(true)
	})

	it("tells the overlay a clean deck is unsaved while typing the worker has not answered is pending", async () => {
		const edit = await openEditor()

		expect(edit.onDirtyChange).toHaveBeenLastCalledWith(false)
		act(() => {
			typing.pending = true
			typing.notify()
		})
		expect(edit.onDirtyChange).toHaveBeenLastCalledWith(true)
		act(() => {
			typing.pending = false
			typing.notify()
		})
		expect(edit.onDirtyChange).toHaveBeenLastCalledWith(false)
	})

	it("sends commands through the text store, so an open body's answer reseeds it", async () => {
		await openEditor()
		fireEvent.click(within(commands()).getByRole("button", { name: "Delete slide" }))
		await waitFor(() => {
			expect(typing.commands).toHaveLength(1)
		})
		expect(engine.commands).toEqual(typing.commands)
	})

	it("gives the open body's editor the user's text keys and listens for its link key", async () => {
		typing.overrides = { "presentation.text.underline": "mod+shift+u" }
		await openEditor()
		expect(typing.linkListeners).toBeGreaterThan(0)
		fireEvent.click(screen.getByRole("button", { name: "enter text" }))
		expect(typing.editorProps.at(-1)?.["bindings"]).toMatchObject({ underline: "mod+shift+u", bold: "mod+b" })
	})

	it("never autosaves a deck over 256 MB, and says so", async () => {
		await openEditor({ packageBytes: 300 * 1024 * 1024 })

		expect(
			screen.getByText(
				`This presentation is too large to save automatically. Save your changes with ${saveKey(comboFor("preview.save"))} or File → Save.`
			)
		).toBeTruthy()
		fireEvent.click(screen.getByRole("button", { name: "File" }))

		const autosave = await screen.findByRole("menuitemcheckbox", { name: /Save automatically/u })

		expect(autosave.getAttribute("aria-checked")).toBe("false")
		expect(autosave.hasAttribute("data-disabled")).toBe(true)
		expect(within(autosave).getByText("Off for presentations over 256 MB")).toBeTruthy()
	})

	it("names the Save key as the user bound it in the notice, and File → Save alone when it has none", async () => {
		await act(() => setUserCombo("preview.save", "mod+shift+s"))

		try {
			await openEditor({ packageBytes: 300 * 1024 * 1024 })

			expect(
				screen.getByText(
					`This presentation is too large to save automatically. Save your changes with ${saveKey("mod+shift+s")} or File → Save.`
				)
			).toBeTruthy()
			await act(() => unbindAction("preview.save"))
			expect(
				screen.getByText("This presentation is too large to save automatically. Save your changes with File → Save.")
			).toBeTruthy()
		} finally {
			await act(() => clearUserCombo("preview.save"))
		}
	})
})

describe("presentation editor zoom", () => {
	// The slide view measures 640 × 360 px: a 1280 × 720 px slide fits at 50 %.
	function measureView(): void {
		for (const name of ["clientWidth", "clientHeight"] as const)
			vi.spyOn(HTMLElement.prototype, name, "get").mockImplementation(function (this: HTMLElement) {
				return this.hasAttribute("data-fo-slide-view") ? (name === "clientWidth" ? 640 : 360) : 0
			})
	}

	function view(): HTMLElement {
		const element = document.querySelector<HTMLElement>("[data-fo-slide-view]")

		if (element === null) throw new Error("no slide view")

		return element
	}

	function frameWidth(): number {
		return Number.parseFloat(view().querySelector<HTMLElement>(".fo-slide-frame")?.style.width ?? "")
	}

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("zooms with Ctrl+Plus and Ctrl+Minus on every layout's plus key, and fits again with Ctrl+Alt+O", async () => {
		measureView()
		await openEditor()
		expect(frameWidth()).toBeCloseTo(640)
		expect(view().hasAttribute("data-fo-zoomed")).toBe(false)

		const plus = new KeyboardEvent("keydown", { key: "=", code: "Equal", ctrlKey: true, bubbles: true, cancelable: true })

		act(() => {
			view().dispatchEvent(plus)
		})
		// Kept from the browser's page zoom.
		expect(plus.defaultPrevented).toBe(true)
		expect(frameWidth()).toBeCloseTo(1280 * 0.67)
		expect(view().hasAttribute("data-fo-zoomed")).toBe(true)

		fireEvent.keyDown(view(), { key: "+", code: "Equal", ctrlKey: true, shiftKey: true })
		expect(frameWidth()).toBeCloseTo(1280 * 0.75)
		fireEvent.keyDown(view(), { key: "+", code: "NumpadAdd", ctrlKey: true })
		expect(frameWidth()).toBeCloseTo(1280 * 0.8)
		fireEvent.keyDown(view(), { key: "-", code: "Minus", ctrlKey: true })
		expect(frameWidth()).toBeCloseTo(1280 * 0.75)
		expect(screen.getByRole("button", { name: "Zoom level, 75%" })).toBeTruthy()

		fireEvent.keyDown(view(), { key: "o", code: "KeyO", ctrlKey: true, altKey: true })
		expect(frameWidth()).toBeCloseTo(640)
		expect(view().hasAttribute("data-fo-zoomed")).toBe(false)

		// Alt turns the letter into another character (a Mac's Option+O): the physical key is read.
		fireEvent.keyDown(view(), { key: "=", code: "Equal", ctrlKey: true })
		fireEvent.keyDown(view(), { key: "ø", code: "KeyO", ctrlKey: true, altKey: true })
		expect(frameWidth()).toBeCloseTo(640)
		expect(engine.commands).toEqual([])
	})

	it("zooms with Ctrl+wheel from the zoom shown, and from View ▸ Zoom and Fit to Window", async () => {
		measureView()
		await openEditor()

		const canvas = view().closest<HTMLElement>("[data-preview-surface]")

		if (canvas === null) throw new Error("no canvas")

		const wheel = new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true })

		act(() => {
			canvas.dispatchEvent(wheel)
		})
		expect(wheel.defaultPrevented).toBe(true)
		expect(frameWidth()).toBeCloseTo(1280 * 0.65)

		fireEvent.click(screen.getByRole("tab", { name: "View" }))

		const zoom = within(commands()).getByRole("group", { name: "Zoom" })

		fireEvent.click(within(zoom).getByRole("button", { name: "Zoom in" }))
		expect(frameWidth()).toBeCloseTo(1280 * 0.67)
		fireEvent.click(within(zoom).getByRole("button", { name: "Fit to Window" }))
		expect(frameWidth()).toBeCloseTo(640)
		expect(within(zoom).getByRole("button", { name: "Fit to Window" }).getAttribute("aria-pressed")).toBe("true")
	})
})

describe("presentation editor views", () => {
	function viewButton(name: string): HTMLElement {
		return within(within(commands()).getByRole("group", { name: "Presentation Views" })).getByRole("button", { name })
	}

	it("shows the slides as a grid in the Slide Sorter, acts on its selection, zooms its thumbnails and opens a slide with Enter", async () => {
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Slide Sorter"))

		const sorter = screen.getByRole("listbox", { name: "Slide Sorter" })

		expect(viewButton("Slide Sorter").getAttribute("aria-pressed")).toBe("true")
		expect(sorter.getAttribute("data-fo-layout")).toBe("grid")
		// The slide and its own panes give way to the grid.
		expect(document.querySelector("[data-fo-slide-canvas]")?.closest(".hidden")).not.toBeNull()

		const width = (): number => Number.parseFloat(within(sorter).getByRole("option", { name: "Slide 1 of 3" }).style.width)
		const before = width()

		fireEvent.click(within(within(commands()).getByRole("group", { name: "Zoom" })).getByRole("button", { name: "Zoom in" }))
		expect(width()).toBeGreaterThan(before)

		fireEvent.click(within(sorter).getByRole("option", { name: "Slide 2 of 3" }))
		fireEvent.keyDown(sorter, { key: "Delete", code: "Delete" })
		await waitFor(() => {
			expect(engine.commands.at(-1)).toEqual({ family: "slide", kind: "delete", slides: [2] })
		})

		fireEvent.keyDown(sorter, { key: "Enter", code: "Enter" })
		expect(screen.queryByRole("listbox", { name: "Slide Sorter" })).toBeNull()
		expect(viewButton("Normal").getAttribute("aria-pressed")).toBe("true")
		expect(screen.getByRole("listbox", { name: "Slides" })).toBeTruthy()
	})

	it("opens a slide double-clicked in the Slide Sorter in the Normal view", async () => {
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Slide Sorter"))
		fireEvent.doubleClick(within(screen.getByRole("listbox", { name: "Slide Sorter" })).getByRole("option", { name: "Slide 3 of 3" }))
		expect(screen.queryByRole("listbox", { name: "Slide Sorter" })).toBeNull()
		expect(
			within(screen.getByRole("listbox", { name: "Slides" }))
				.getByRole("option", { name: "Slide 3 of 3" })
				.getAttribute("aria-current")
		).toBe("true")
	})

	it("edits the slides' titles and body text as an outline, a step per field left, Tab demoting a line", async () => {
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		const title = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Slide 1 title" })
		const body = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Slide 2 text" })

		expect(screen.getByRole("list", { name: "Outline" })).toBeTruthy()
		expect(body.value).toBe("Point\n\tDetail")
		expect(screen.queryByRole("textbox", { name: "Slide 1 text" })).toBeNull()

		fireEvent.change(title, { target: { value: "Opening" } })
		fireEvent.blur(title)
		expect(engine.commands.at(-1)).toEqual({
			family: "text",
			kind: "setText",
			target: { slide: 1, id: 2 },
			body: outlineBody([["Opening", 0]])
		})

		// Focusing a slide's text shows that slide.
		fireEvent.focus(body)
		expect(
			within(screen.getByRole("list", { name: "Outline" }))
				.getAllByRole("listitem")[1]
				?.getAttribute("aria-current")
		).toBe("true")

		body.setSelectionRange(0, 0)
		fireEvent.keyDown(body, { key: "Tab", code: "Tab" })
		expect(body.value).toBe("\tPoint\n\tDetail")
		fireEvent.blur(body)
		expect(engine.commands.at(-1)).toEqual({
			family: "text",
			kind: "setText",
			target: { slide: 2, id: 3 },
			body: outlineBody([
				["Point", 1],
				["Detail", 1]
			])
		})

		// A field left as it was sends nothing.
		const count = engine.commands.length

		fireEvent.blur(screen.getByRole("textbox", { name: "Slide 3 title" }))
		expect(engine.commands).toHaveLength(count)
	})

	it("sends an outline field's typed text when the view closes with the field focused", async () => {
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		const title = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Slide 3 title" })

		title.focus()
		fireEvent.change(title, { target: { value: "Closing" } })
		fireEvent.click(viewButton("Normal"))

		await waitFor(() => {
			expect(screen.queryByRole("list", { name: "Outline" })).toBeNull()
		})
		expect(engine.commands.at(-1)).toEqual({
			family: "text",
			kind: "setText",
			target: { slide: 3, id: 2 },
			body: outlineBody([["Closing", 0]])
		})
		expect(engine.commands.filter(op => op.family === "text")).toHaveLength(1)
	})

	// The outline with an earlier step to undo, the Home tab's Undo over it, and slide 3's title as the deck holds it,
	// changed by the field's command and back by the undo.
	async function openOutlineHome(): Promise<{ readonly title: HTMLTextAreaElement; readonly undo: HTMLElement }> {
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		const title = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Slide 3 title" })

		fireEvent.click(screen.getByRole("tab", { name: "Home" }))
		await emit({ type: "changed", revision: 1, dirty: true, canUndo: true, canRedo: false, slides: [] })

		let revision = 1
		const changed = (): void => {
			engine.listener?.({ type: "changed", revision: ++revision, dirty: true, canUndo: true, canRedo: false, slides: [] })
		}

		engine.outlineLate = true
		engine.onCommand = op => {
			engine.steps.push(op.kind)

			if (engine.answer.ok) {
				engine.titles.set(3, "Closing")
				changed()
			}
		}
		engine.onStep = () => {
			engine.titles.delete(3)
			changed()
		}

		return { title, undo: within(commands()).getByRole("button", { name: "Undo" }) }
	}

	it("undoes the text typed in an outline field, not the step before it, and shows the text read back", async () => {
		const { title, undo } = await openOutlineHome()

		title.focus()
		fireEvent.input(title, { target: { value: "Closing" } })
		fireEvent.click(undo)
		await waitFor(() => {
			expect(engine.steps).toEqual(["setText", "undo"])
		})
		await waitFor(() => {
			expect(title.value).toBe("Slide 3")
		})

		// Nothing typed since: nothing is sent, and the next undo goes out in the click.
		fireEvent.blur(title)
		fireEvent.click(undo)
		expect(engine.steps).toEqual(["setText", "undo", "undo"])
	})

	it("keeps text typed in an outline field after the undo of what it held", async () => {
		const { title, undo } = await openOutlineHome()

		title.focus()
		fireEvent.input(title, { target: { value: "Closing" } })
		fireEvent.click(undo)
		title.value = "Closing words"
		fireEvent.input(title)
		await waitFor(() => {
			expect(engine.steps).toEqual(["setText", "undo"])
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 5)))
		expect(title.value).toBe("Closing words")
	})

	it("undoes nothing when an outline field's text is refused, asked for again before the answer or not", async () => {
		const { title, undo } = await openOutlineHome()

		engine.answer = { ok: false, refusal: "locked" }
		title.focus()
		fireEvent.input(title, { target: { value: "Closing" } })
		fireEvent.click(undo)
		fireEvent.click(undo)
		await waitFor(() => {
			expect(toasts.error).toHaveBeenCalledOnce()
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 5)))
		expect(engine.steps).toEqual(["setText"])
	})

	it("sends an outline field's typed text before an undo in a body open on the slide", async () => {
		const { title, undo } = await openOutlineHome()

		typing.active = {
			shape: { slide: 1, id: 4 },
			defaults: { paragraph: () => ({}) },
			format: () => ({ run: {}, paragraph: {}, bodyPr: {} }),
			subscribe: () => () => undefined,
			undo: () => {
				engine.steps.push("body undo")

				return Promise.resolve({ ok: true, revision: 3, dirty: true })
			}
		}
		title.focus()
		fireEvent.input(title, { target: { value: "Closing" } })
		fireEvent.click(undo)
		await waitFor(() => {
			expect(engine.steps).toEqual(["setText", "body undo"])
		})
	})

	it("sends an outline field's typed text before a save, once", async () => {
		const edit = await openEditor()

		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		const title = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Slide 2 title" })

		title.focus()
		fireEvent.change(title, { target: { value: "Middle" } })
		await act(async () => {
			await edit.saveRef.current?.({ auto: true })
		})
		expect(engine.commands.filter(op => op.family === "text")).toEqual([
			{ family: "text", kind: "setText", target: { slide: 2, id: 2 }, body: outlineBody([["Middle", 0]]) }
		])
		expect(engine.saves).toEqual([{ reason: "auto" }])

		fireEvent.blur(title)
		expect(engine.commands.filter(op => op.family === "text")).toHaveLength(1)
	})

	it("tells the overlay a clean deck is unsaved while an outline field holds text not sent, until its command answers", async () => {
		const edit = await openEditor()
		const unsaved = (): unknown => vi.mocked(edit.onDirtyChange).mock.lastCall?.[0]

		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		const title = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Slide 3 title" })
		const body = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Slide 2 text" })

		// The fields mount outside act: their effects, which report what is typed, run now.
		await act(() => Promise.resolve())
		title.focus()
		expect(unsaved()).toBe(false)
		fireEvent.input(title, { target: { value: "Closing" } })
		expect(unsaved()).toBe(true)
		expect(screen.getByText("Unsaved changes")).toBeTruthy()
		// Typing never starts an autosave.
		expect(edit.onAutosave).not.toHaveBeenCalled()

		// Typed back.
		fireEvent.input(title, { target: { value: "Slide 3" } })
		expect(unsaved()).toBe(false)

		// Changes the keys make fire no input event: Tab's indent (and back), Shift+Enter's break.
		body.focus()
		body.setSelectionRange(0, 0)
		fireEvent.keyDown(body, { key: "Tab", code: "Tab" })
		expect(unsaved()).toBe(true)
		fireEvent.keyDown(body, { key: "Tab", code: "Tab", shiftKey: true })
		expect(unsaved()).toBe(false)
		fireEvent.keyDown(body, { key: "Enter", code: "Enter", shiftKey: true })
		expect(unsaved()).toBe(true)

		// Left: unsaved until the worker answered, refused or not.
		engine.answer = { ok: false, refusal: "locked" }
		fireEvent.blur(body)
		expect(engine.commands).toHaveLength(1)
		expect(unsaved()).toBe(true)
		await waitFor(() => {
			expect(unsaved()).toBe(false)
		})
	})

	it("follows typing that takes back a break Shift+Enter put in, before it was sent and after", async () => {
		const edit = await openEditor()
		const unsaved = (): unknown => vi.mocked(edit.onDirtyChange).mock.lastCall?.[0]

		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		const body = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Slide 2 text" })
		const text = body.value
		// As a browser does it: the text changes past React's own record of the field, then the input event fires
		// (fireEvent's target.value would reset that record).
		const backspace = (): void => {
			body.setRangeText("", body.selectionStart - 1, body.selectionStart, "end")
			fireEvent(body, new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }))
		}

		body.focus()
		body.setSelectionRange(0, 0)
		fireEvent.keyDown(body, { key: "Enter", code: "Enter", shiftKey: true })
		expect(unsaved()).toBe(true)
		backspace()
		expect(body.value).toBe(text)
		expect(unsaved()).toBe(false)

		// Sent with the break, then the break goes: a change of its own, sent even though the outline was not read again.
		fireEvent.keyDown(body, { key: "Enter", code: "Enter", shiftKey: true })
		await act(async () => {
			await edit.saveRef.current?.({ auto: true })
		})
		expect(engine.commands).toHaveLength(1)
		expect(unsaved()).toBe(false)
		backspace()
		expect(unsaved()).toBe(true)
		fireEvent.blur(body)
		expect(engine.commands).toHaveLength(2)
		expect(engine.commands[1]).toEqual({
			family: "text",
			kind: "setText",
			target: { slide: 2, id: 3 },
			body: outlineBody([
				["Point", 0],
				["Detail", 1]
			])
		})
	})

	it("empties a title again that was empty when the outline was read", async () => {
		engine.outlineEmptyTitle = true
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		const title = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Slide 1 title" })

		for (const value of ["Opening", ""]) {
			fireEvent.input(title, { target: { value } })
			fireEvent.blur(title)
		}

		expect(engine.commands).toHaveLength(2)
		expect(engine.commands[1]).toEqual({
			family: "text",
			kind: "setText",
			target: { slide: 1, id: 2 },
			body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [] }] }
		})
	})

	it("stays unsaved while the text of a closed outline is on its way", async () => {
		const edit = await openEditor()

		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		const title = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Slide 3 title" })

		title.focus()
		fireEvent.input(title, { target: { value: "Closing" } })
		vi.mocked(edit.onDirtyChange).mockClear()
		// The worker's "changed" comes before its answer.
		engine.onCommand = () => {
			engine.listener?.({ type: "changed", revision: 1, dirty: true, slides: [] })
		}
		fireEvent.click(viewButton("Normal"))
		await waitFor(() => {
			expect(engine.commands).toHaveLength(1)
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 0)))
		expect(edit.onDirtyChange).not.toHaveBeenCalledWith(false)
	})

	it("offers File ▸ Save while an outline field holds text not sent", async () => {
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		const title = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Slide 3 title" })

		fireEvent.input(title, { target: { value: "Closing" } })
		fireEvent.click(screen.getByRole("button", { name: "File" }))
		expect((await screen.findByRole("menuitem", { name: /^Save/u })).hasAttribute("data-disabled")).toBe(false)
	})

	it("leaves an input method's keys to it in an outline field, and takes the same keys after it", async () => {
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		const title = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Slide 2 title" })
		const body = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Slide 2 text" })

		title.focus()
		// While it composes, and Safari's confirming Enter, which only the key code tells apart.
		fireEvent.keyDown(title, { key: "Enter", keyCode: 229, isComposing: true })
		fireEvent.keyDown(title, { key: "Enter", keyCode: 229 })
		expect(document.activeElement).toBe(title)
		fireEvent.keyDown(title, { key: "Enter", keyCode: 13 })
		expect(document.activeElement).toBe(body)

		body.setSelectionRange(0, 0)
		fireEvent.keyDown(body, { key: "Tab", keyCode: 229, isComposing: true })
		expect(body.value).toBe("Point\n\tDetail")
	})

	it("says so when the outline's text cannot be read", async () => {
		engine.outlineFails = true
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		expect(await screen.findByText("The slides' text could not be read.")).toBeTruthy()
		expect(screen.queryByText("Reading the slides…")).toBeNull()
	})

	it("leaves a slide that cannot be read out of the outline, the others keeping their numbers", async () => {
		engine.outlineUnreadable = 2
		await openEditor()
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		expect(await screen.findByRole("textbox", { name: "Slide 1 title" })).toBeTruthy()
		expect(screen.getByRole("textbox", { name: "Slide 3 title" })).toBeTruthy()
		expect(within(screen.getByRole("list", { name: "Outline" })).getAllByRole("listitem")).toHaveLength(2)
	})

	it("shows the outline read-only in a deck that can only be viewed", async () => {
		await openEditor({ gate: ["signed"] })
		fireEvent.click(screen.getByRole("tab", { name: "View" }))
		fireEvent.click(viewButton("Outline View"))

		const title = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Slide 1 title" })

		expect(title.readOnly).toBe(true)
	})
})
