// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import { slideRef, type ShapeRef, type TextBody } from "../core/presentation/model"
import type { SlideLayer, SlideRender, TextSeed } from "../core/presentation/output"
import type { CommandResult } from "../dom/presentation/protocol"
import { objectKeyAction, type KeyLike, type ObjectKeyBindings } from "../react/presentation/edit/keyboard"
import { ShapeEditLayer, type ShapeEditLayerProps } from "../react/presentation/edit/overlay"
import { createShapeSelection, type ShapeSelection } from "../react/presentation/edit/selection"
import { createTextEditing, type TextEditing } from "../react/presentation/edit/text/editing"
import { APPLE_TEXT_BINDINGS } from "../react/presentation/edit/text/keys"

// Characters that need Option (a Mac) or AltGr typed on a shape selected as an object, and the shortcuts on those keys.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

const BINDINGS: ObjectKeyBindings = {
	selectAll: "mod+a",
	duplicate: "mod+alt+d",
	group: "mod+g",
	ungroup: "mod+shift+u",
	bringToFront: "alt+f",
	sendToBack: "",
	bringForward: "",
	sendBackward: ""
}

const key = (code: string, typed: string, held: Partial<KeyLike> = {}): KeyLike => ({
	code,
	key: typed,
	ctrlKey: false,
	metaKey: false,
	shiftKey: false,
	altKey: false,
	...held
})

describe("a character typed with Option or AltGr", () => {
	it("is typed on a Mac", () => {
		expect(objectKeyAction(key("KeyL", "ł", { altKey: true }), BINDINGS, true)).toEqual({ kind: "type", text: "ł" })
		expect(objectKeyAction(key("KeyS", "Ś", { altKey: true, shiftKey: true }), BINDINGS, true)).toEqual({ kind: "type", text: "Ś" })
	})

	it("is typed elsewhere when it arrives as Ctrl+Alt", () => {
		const altGraph = { ctrlKey: true, altKey: true, getModifierState: (name: string) => name === "AltGraph" }

		expect(objectKeyAction(key("KeyQ", "@", altGraph), BINDINGS, false)).toEqual({ kind: "type", text: "@" })
	})

	it("is not one: a bound command, a dead key, a space, an input method's, Cmd+Option, Alt off a Mac, an arrow", () => {
		expect(objectKeyAction(key("KeyF", "ƒ", { altKey: true }), BINDINGS, true)).toEqual({ kind: "command", command: "bringToFront" })
		expect(objectKeyAction(key("KeyD", "∂", { altKey: true, metaKey: true }), BINDINGS, true)).toMatchObject({ command: "duplicate" })
		expect(objectKeyAction(key("KeyE", "Dead", { altKey: true }), BINDINGS, true)).toBeUndefined()
		expect(objectKeyAction(key("Space", "\u00a0", { altKey: true }), BINDINGS, true)).toBeUndefined()
		expect(objectKeyAction(key("KeyL", "ł", { altKey: true, isComposing: true }), BINDINGS, true)).toBeUndefined()
		expect(objectKeyAction(key("KeyL", "ł", { altKey: true, metaKey: true }), BINDINGS, true)).toBeUndefined()
		expect(objectKeyAction(key("KeyL", "l", { altKey: true }), BINDINGS, false)).toBeUndefined()
		expect(objectKeyAction(key("KeyL", "l", { altKey: true, ctrlKey: true }), BINDINGS, false)).toBeUndefined()
		expect(objectKeyAction(key("ArrowRight", "ArrowRight", { altKey: true }), BINDINGS, true)).toEqual({
			kind: "rotate",
			clockwise: true
		})
	})
})

describe("on a selected text box", () => {
	const ref = slideRef(256)
	let host: HTMLDivElement
	let root: Root
	let selection: ShapeSelection
	let ops: DeckOp[]
	let entered: ShapeRef[]
	let editing: TextEditing

	const mount = (extra: Partial<ShapeEditLayerProps> = {}): void => {
		const layers = [2, 3].map(id => ({
			shape: { slide: ref, id },
			role: "shape",
			drawing: { width: 100, height: 100 },
			matrix: [1, 0, 0, 1, 0, 0],
			box: { id, xfrm: { x: 0, y: 0, cx: 952_500, cy: 952_500, rot: 0, flipH: false, flipV: false }, body: "textBox" }
		})) as unknown as SlideLayer[]
		const body: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Title", rPr: {} }] }] }

		act(() => {
			root.render(
				<ShapeEditLayer
					render={{ ref, index: 0, revision: 1, layers } as unknown as SlideRender}
					size={{ cx: 9_144_000, cy: 5_143_500 }}
					scale={1}
					selection={selection}
					editable
					bindings={BINDINGS}
					labels={{ canvas: "Slide editor", describe: () => "" }}
					command={op => {
						ops.push(op)

						return Promise.resolve({ ok: true, revision: 1, dirty: true } as CommandResult)
					}}
					onEnterText={shape => entered.push(shape)}
					text={{
						editing,
						bindings: { ...APPLE_TEXT_BINDINGS, bold: "alt+b", link: "alt+k" },
						session: {
							textSeed: shape =>
								Promise.resolve({
									shape,
									revision: 1,
									body,
									chain: [],
									resolved: [{ pPr: {}, runs: [{}] }],
									matrix: [1, 0, 0, 1, 0, 0]
								} as unknown as TextSeed)
						}
					}}
					{...extra}
				/>
			)
		})
	}
	// Whether the canvas took the key.
	const press = async (code: string, typed: string): Promise<boolean> => {
		const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code, key: typed, altKey: true })

		await act(async () => {
			host.querySelector("[data-fo-shape-edit]")?.dispatchEvent(event)
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		return event.defaultPrevented
	}

	beforeEach(() => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)")
		host = document.createElement("div")
		document.body.append(host)
		root = createRoot(host)
		selection = createShapeSelection()
		ops = []
		entered = []
		editing = createTextEditing()
	})

	afterEach(() => {
		act(() => {
			root.unmount()
		})
		host.remove()
		vi.restoreAllMocks()
	})

	it("opens its text with it, unless the key is a text command's or a shortcut of the app's", async () => {
		mount({ shortcut: event => event.code === "KeyT" })
		act(() => {
			selection.set([2])
		})
		expect(await press("KeyL", "ł")).toBe(true)
		expect(entered).toEqual([{ slide: ref, id: 2 }])
		expect([...editing.take()]).toEqual([{ kind: "text", text: "ł" }])

		expect(await press("KeyT", "†")).toBe(false)
		expect(await press("KeyK", "˚")).toBe(false)
		expect(ops).toEqual([])
		expect(await press("KeyB", "∫")).toBe(true)
		await vi.waitFor(() => {
			expect(ops).toHaveLength(1)
		})
		expect(entered).toHaveLength(1)
	})

	it("a formatting key on Option formats several shapes at once", async () => {
		mount()
		act(() => {
			selection.set([2, 3])
		})
		expect(await press("KeyB", "∫")).toBe(true)
		await vi.waitFor(() => {
			expect(ops).toHaveLength(1)
		})
		expect(await press("KeyL", "ł")).toBe(false)
		expect(entered).toEqual([])
	})
})
