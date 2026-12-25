import { isMacPlatform } from "@filen/shared/keymap"
import { useSyncExternalStore } from "react"
import { EditorState } from "prosemirror-state"
import { oneStep } from "../../../../core/presentation/edit/commands/batch"
import { selectAllIn, type TextCommand } from "../../../../core/presentation/edit/commands/text"
import type { DeckOp } from "../../../../core/presentation/edit/ops"
import type { CommandResult, PresentationSessionApi } from "../../../../dom/presentation/protocol"
import type { ShapeRef } from "../../../../core/presentation/model"
import { bodyToDoc, docToBody, presentationTextSchema } from "../../../../core/presentation/text/schema"
import { defaultsOf, type TextEditController } from "./controller"
import { defaultTextBindings, textKeyCommand, type TextKeyBindings, type TextKeyCommand } from "./keys"

// The text editing of one open deck, for the ribbon and the find field: the controller of the body being edited (if
// any). One store per deck; the editor view registers its controller while it is mounted.

export interface TextEditing {
	readonly active: TextEditController | undefined
	set(controller: TextEditController | undefined): void
	subscribe(listener: () => void): () => void
	// The open body's pending setText, sent (the shell awaits it before any other command).
	flush(): Promise<void>
	// Whether the open body holds changes the worker has not answered yet (typed, sent, or held behind a step); the
	// listeners hear when it flips. False with no body open.
	readonly pending: boolean
	// A command through the session: with a body open, after its pending setText and naming it, so an answer that
	// changed it reseeds the view (find's replace); else the session's own. `group`: the session's history group.
	command(op: DeckOp, session: PresentationSessionApi, group?: string): Promise<CommandResult>
	// The link key pressed in the open body: the host that shows the link dialog hears it. Whether one did.
	requestLink(): boolean
	onLinkRequest(listener: () => void): () => void
	// A revision counter of the active controller's state (for React).
	readonly version: number
	// Keys typed while a body is being opened (asked for, its editor not ready yet: a seed, notes still being made) are
	// held, in order, from expect() until the editor takes them (take()) or the opening is given up (drop()). Only while
	// focus stays where the open was asked (the element focused at the first expect(), or an element of the body being
	// opened, marked data-fo-text-opening): focus anywhere else drops them, and the editor then leaves focus there.
	// Escape in that time gives the opening up (`onCancel`, the opener's).
	// `anchor`: the element the open was asked from (the notes area), the place keys are held for when focus is on the
	// page around it (a click that focuses no button, as Safari's): focus on that page itself still holds, focus moved
	// into any other control drops. A shortcut goes to the page and the holding goes on; only focus that really moves
	// ends it and keeps the editor from taking focus. `keys`: the body's key bindings, so its formatting keys (Mod+B…) are held too and applied in order.
	// `typed`: what the key that asked for the open typed (a character on a shape selected as an object), held first.
	// `shape`: the body opening, for giveUp().
	// `leaveFocus`: the body only shows something (find's match): nothing is held, what an earlier open held is dropped,
	// and the editor leaves focus where it is, whichever control asked.
	expect(options?: {
		readonly onCancel?: () => void
		readonly anchor?: Element | null
		readonly keys?: ExpectedKeys
		readonly typed?: string
		readonly shape?: ShapeRef
		readonly leaveFocus?: boolean
	}): void
	// The open body is left for another one by a key: keys are held from now on, `ahead` (held for this body and not
	// typed yet) before them, for the body the next expect() opens. Dropped when none opens: a command refused meanwhile
	// (the row or slide to add), focus moved elsewhere, drop() or NEXT_BODY_MS. A body that cannot be left yet takes them
	// back itself. Answers whether these keys are still held: not dropped, taken, or handed to a body asked for since.
	carry(ahead: readonly TypedAhead[], options: { readonly onCancel: () => void; readonly keys: ExpectedKeys }): () => boolean
	// The body a command on its way will ask to open (a row's cell, a slide's placeholder) is not wanted any more: the
	// next expect() for a shape `coming` names cancels it at once. Over with a refusal, drop() or NEXT_BODY_MS.
	giveUp(coming: (shape: ShapeRef) => boolean): void
	take(): TypedAhead[] & { readonly focusMoved: boolean }
	drop(): void
}

export interface ExpectedKeys {
	readonly bindings?: TextKeyBindings
	readonly apple?: boolean
}

// How long keys are held for a next body that has not been asked for yet (the row or slide holding it still being
// added), and how long one given up meanwhile is waited for.
export const NEXT_BODY_MS = 3000

// A key held for a body that is opening: text (its characters, coalesced), a paragraph or line break, a Backspace, a Tab
// or Shift+Tab (a table's cell key, else the level's), one of the body's bound commands (Mod+B…).
export type TypedAhead =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "enter"; readonly line: boolean }
	| { readonly kind: "backspace" }
	| { readonly kind: "tab"; readonly back: boolean }
	| { readonly kind: "command"; readonly command: TextKeyCommand }

// Whether the platform's command key is Meta (Apple's): the app's one Mac test, shared with its keymap.
export function applePlatform(): boolean {
	return isMacPlatform()
}

// Whether a key goes to a field of its own (an input, a text area, an editable element), not to the body opening.
function inField(target: EventTarget | null): boolean {
	const element = target as { readonly tagName?: string; readonly isContentEditable?: boolean } | null

	return element?.tagName === "INPUT" || element?.tagName === "TEXTAREA" || element?.isContentEditable === true
}

// The held form of a key, or undefined for one that is not text input (shortcuts, navigation, an input method's).
// AltGr (Windows, some layouts) arrives as Ctrl+Alt with the character it types.
function altGraph(event: KeyboardEvent): boolean {
	return event.ctrlKey && event.altKey && !event.metaKey && [...event.key].length === 1
}

// A shortcut (Mod+F, Mod+Z…): the user turned to something else, not to typing into the body.
function isShortcut(event: KeyboardEvent): boolean {
	return (event.ctrlKey || event.metaKey) && !altGraph(event) && !["Control", "Meta", "Shift", "Alt", "AltGraph"].includes(event.key)
}

function heldKey(event: KeyboardEvent): TypedAhead | undefined {
	if (event.isComposing || event.keyCode === 229 || ((event.ctrlKey || event.metaKey) && !altGraph(event))) return undefined
	if (event.key === "Enter") return { kind: "enter", line: event.shiftKey }
	if (event.key === "Backspace" && !event.altKey) return { kind: "backspace" }
	if (event.key === "Tab" && !event.ctrlKey && !event.altKey) return { kind: "tab", back: event.shiftKey }

	return [...event.key].length === 1 ? { kind: "text", text: event.key } : undefined
}

// Whether a key leaves the body for another one (Tab outside a table only changes the level).
function leaves(key: TypedAhead | undefined): boolean {
	return key?.kind === "tab" || (key?.kind === "command" && key.command === "nextPlaceholder")
}

export function createTextEditing(): TextEditing {
	const listeners = new Set<() => void>()
	const linkListeners = new Set<() => void>()
	let active: TextEditController | undefined
	let detach: (() => void) | undefined
	let version = 0
	let held: TypedAhead[] | undefined
	// Where the open was asked from, a cancel, and whether focus went elsewhere since the last expect().
	let origin: Element | null = null
	// The element focused at expect() when it was the page around the anchor (only it, never what it contains).
	let start: Element | null = null
	let cancel: (() => void) | undefined
	let focusMoved = false
	// The opening body's bindings: its formatting keys are held with the text.
	let keys: { readonly bindings: TextKeyBindings; readonly apple: boolean } | undefined
	// Runs while keys are held for a body not asked for yet (carry): the end of the wait.
	let carrying: ReturnType<typeof setTimeout> | undefined
	// The body given up before it was asked for.
	let unwanted: { readonly coming: (shape: ShapeRef) => boolean; readonly timer: ReturnType<typeof setTimeout> } | undefined
	const doc = (): Document | undefined => (globalThis as { document?: Document }).document
	const allowed = (element: Element | null): boolean =>
		element !== null &&
		(element === origin ||
			element === start ||
			// The body left is gone, its focus on the page.
			(carrying !== undefined && origin?.isConnected === false && element === doc()?.body) ||
			origin?.contains(element) === true ||
			element.closest("[data-fo-text-opening]") !== null)
	// Captured at the document before anything else hears it (the button that opened the body would open it again).
	const hold = (event: KeyboardEvent): void => {
		// The body being left still has focus until it closes: a field, but its keys are the next body's.
		const field = inField(event.target) && (carrying === undefined || event.target !== origin)

		if (held === undefined || field || !allowed(doc()?.activeElement ?? null)) return

		if (event.key === "Escape" && !event.isComposing && cancel !== undefined) {
			const giveUp = cancel

			event.preventDefault()
			event.stopImmediatePropagation()
			release()
			giveUp()

			return
		}

		if (isShortcut(event)) {
			const command = keys === undefined ? undefined : textKeyCommand(event, keys.bindings, keys.apple)

			// Any other shortcut goes on to the page (Mod+S saves, Mod+Z undoes). The holding goes on: what is typed after
			// it is still the body's, unless the shortcut moves focus (Mod+F to the find field: the focusin listener sees
			// that and drops what was held, and the editor leaves focus there).
			if (command === undefined || command === "link" || command === "undo" || command === "redo") return

			keep(event, { kind: "command", command })

			return
		}

		const key = heldKey(event)

		if (key !== undefined) keep(event, key)
	}
	const keep = (event: KeyboardEvent, key: TypedAhead): void => {
		event.preventDefault()
		event.stopImmediatePropagation()

		// A key kept down repeats faster than bodies open: one leave waits at a time, and at most one is left when it is let go.
		if (event.repeat && leaves(key) && leaves(held?.at(-1))) return

		push(key)
	}
	// Focus that goes anywhere else (the find field, a ribbon tab, a dialog, a menu) drops what was held: those keys
	// were the user's for that control, and nothing more is held.
	const moved = (event: FocusEvent): void => {
		if (held === undefined || allowed(event.target as Element | null)) return

		// No body is opening yet while keys are carried: the next expect() finds where focus is.
		focusMoved = carrying === undefined
		release()
	}
	const bump = (): void => {
		version++

		for (const listener of listeners) listener()
	}
	const push = (key: TypedAhead): void => {
		if (held === undefined) return

		const last = held[held.length - 1]

		if (key.kind === "text" && last?.kind === "text") held[held.length - 1] = { kind: "text", text: last.text + key.text }
		else held.push(key)
	}
	const release = (): TypedAhead[] => {
		const out = held ?? []

		if (held !== undefined) {
			doc()?.removeEventListener("keydown", hold, true)
			doc()?.removeEventListener("focusin", moved, true)
		}

		clearTimeout(carrying)
		carrying = undefined
		held = undefined
		cancel = undefined
		keys = undefined

		return out
	}
	const forget = (): void => {
		clearTimeout(unwanted?.timer)
		unwanted = undefined
	}
	const listen = (): void => {
		doc()?.addEventListener("keydown", hold, true)
		doc()?.addEventListener("focusin", moved, true)
	}
	const keysOf = (expected: ExpectedKeys): NonNullable<typeof keys> => {
		const apple = expected.apple ?? applePlatform()

		return { bindings: expected.bindings ?? defaultTextBindings(apple), apple }
	}

	return {
		get active() {
			return active
		},
		get version() {
			return version
		},
		set(controller) {
			if (controller === active) return

			detach?.()
			detach = undefined
			active = controller
			detach = controller?.subscribe(bump)
			bump()
		},
		subscribe(listener) {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		flush: () => active?.flush() ?? Promise.resolve(),
		get pending() {
			return active?.pending ?? false
		},
		// A closed body (left by a key whose command this is, its view not unmounted yet) has nothing to send or reseed.
		async command(op, session, group) {
			const result = await (active === undefined || active.closed ? session.command(op, undefined, group) : active.command(op, group))

			// The next body was to come of it (a row, a slide).
			if (!result.ok) {
				if (carrying !== undefined) release()

				forget()
			}

			return result
		},
		expect(options) {
			if (options?.leaveFocus === true) {
				release()
				focusMoved = true

				return
			}

			// One the user asked for by typing (held already) is wanted.
			if (held === undefined && options?.shape !== undefined && unwanted?.coming(options.shape) === true) {
				forget()
				options.onCancel?.()

				return
			}

			// Focus went elsewhere while this body opened: it holds nothing more until it is taken or given up.
			if (held === undefined && focusMoved) return

			// Keys carried here from the body before: held on from where focus is now.
			const carried = carrying === undefined ? [] : release()

			if (options?.onCancel !== undefined) cancel = options.onCancel
			if (options?.keys !== undefined) keys = keysOf(options.keys)
			if (held !== undefined) {
				if (options?.typed !== undefined) push({ kind: "text", text: options.typed })

				return
			}

			const focused = doc()?.activeElement ?? null
			const anchor = options?.anchor ?? null

			// Asked while a field of its own has focus (the find field showing a match): the keys are the field's (Enter
			// is its find next), nothing is held, and the editor leaves focus there.
			if (
				focused !== null &&
				inField(focused) &&
				focused.closest("[data-fo-text-editor]") === null &&
				anchor?.contains(focused) !== true
			) {
				focusMoved = true

				return
			}

			held = carried
			if (options?.typed !== undefined) push({ kind: "text", text: options.typed })

			// Focus on the page around the anchor (or nowhere): the anchor is where keys are held for.
			if (anchor !== null && (focused === null || focused === anchor || focused.contains(anchor))) {
				origin = anchor
				start = focused
			} else {
				origin = focused
				start = null
			}

			focusMoved = false
			listen()
		},
		carry(ahead, options) {
			const focused = doc()?.activeElement ?? null
			const onPage = focused === doc()?.body

			release()
			held = [...ahead]
			cancel = options.onCancel
			keys = keysOf(options.keys)
			origin = onPage ? null : focused
			start = onPage ? focused : null
			focusMoved = false

			const timer = setTimeout(release, NEXT_BODY_MS)

			carrying = timer
			listen()

			return () => carrying === timer
		},
		take() {
			const wasMoved = focusMoved

			focusMoved = false

			return Object.assign(release(), { focusMoved: wasMoved })
		},
		giveUp(coming) {
			forget()
			unwanted = { coming, timer: setTimeout(forget, NEXT_BODY_MS) }
		},
		drop() {
			focusMoved = false
			forget()
			release()
		},
		requestLink() {
			for (const listener of linkListeners) listener()

			return linkListeners.size > 0
		},
		onLinkRequest(listener) {
			linkListeners.add(listener)

			return () => {
				linkListeners.delete(listener)
			}
		}
	}
}

// Re-renders on every change of the active body (selection, format, layout).
export function useTextEditing(editing: TextEditing): TextEditController | undefined {
	useSyncExternalStore(
		editing.subscribe,
		() => editing.version,
		() => editing.version
	)

	return editing.active
}

// The setText of `shape`'s whole body formatted by `command`; undefined when the command changes nothing there.
async function formattedText(
	session: Pick<PresentationSessionApi, "textSeed">,
	shape: ShapeRef,
	command: (defaults: ReturnType<typeof defaultsOf>) => TextCommand | undefined
): Promise<DeckOp | undefined> {
	const seed = await session.textSeed(shape)
	const made = command(defaultsOf(seed))

	if (made === undefined) return undefined

	const { doc, origins } = bodyToDoc(seed.body)
	const state = selectAllIn(EditorState.create({ doc, schema: presentationTextSchema }))
	let next = state

	made(state, tr => {
		next = state.apply(tr)
	})

	return next.doc === state.doc
		? undefined
		: { family: "text", kind: "setText", target: shape, body: docToBody(next.doc, seed.body, origins) }
}

// A text command on whole shapes selected as objects, not being edited (a formatting key on the canvas, the ribbon
// with shapes selected): each body seeded, formatted with everything selected and set, as one op: one undo step for
// them all. A shape whose body cannot be read is left out.
export async function formatShapesOp(
	session: Pick<PresentationSessionApi, "textSeed">,
	shapes: readonly ShapeRef[],
	command: (defaults: ReturnType<typeof defaultsOf>) => TextCommand | undefined
): Promise<DeckOp | undefined> {
	const ops: DeckOp[] = []

	for (const shape of shapes) {
		const op = await formattedText(session, shape, command).catch(() => undefined)

		if (op !== undefined) ops.push(op)
	}

	return oneStep(ops)[0]
}
