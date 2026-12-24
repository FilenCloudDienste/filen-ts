import { syntaxTree } from "@codemirror/language"
import { Facet, Prec, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state"
import { EditorView, keymap, ViewPlugin, type Command, type ViewUpdate } from "@codemirror/view"
import { isMacPlatform } from "@/lib/keymap/kbd.logic"
import { linkAt } from "@/features/preview/lib/livePreview/commands"
import {
	buildLivePreview,
	type LivePreviewBlock,
	type LivePreviewConfig,
	type LivePreviewDecorations
} from "@/features/preview/lib/livePreview/decorations"
import "@/features/preview/lib/livePreview/livePreview.css"

// Live preview for a markdown editor (CodeMirror 6): the document stays its exact source, styled in place from the
// markdown syntax tree (decorations.ts), its syntax marks hidden except where the selection touches them. Shared by
// every markdown editor (the file preview's, the notes editor's): a host adds livePreview(config) to the editor, in a
// compartment of its own to switch it with Source, and the same view, buffer and history carry on.
//
// Cost: decorations exist for the viewport and a margin only, rebuilt from the syntax tree when the document, the
// selection, the tree (a parse catching up), the config or the stretch changes; scrolling past the stretch moves it
// (one rebuild), and widgets compare by what they show, so an unchanged one keeps its DOM.

// Beyond the viewport on either side, at least: a scroll within it rebuilds nothing.
const MIN_MARGIN = 2000

interface Stretch {
	readonly from: number
	readonly to: number
}

interface LivePreviewValue extends LivePreviewDecorations, Stretch {
	// The editor has been focused: the selection now shows the syntax it touches.
	readonly reveal: boolean
}

const DEFAULT_CONFIG: LivePreviewConfig = {
	image: () => null,
	openLink: () => undefined,
	labels: { imageNotLoaded: alt => alt, task: "", openLink: "" },
	math: null,
	mermaid: null
}

const configFacet = Facet.define<LivePreviewConfig, LivePreviewConfig>({
	combine: values => values[0] ?? DEFAULT_CONFIG
})

const setStretch = StateEffect.define<Stretch>()
const revealEffect = StateEffect.define()

function marginOf(from: number, to: number): number {
	return Math.max(MIN_MARGIN, to - from)
}

function stretchAround(state: EditorState, from: number, to: number): Stretch {
	const margin = marginOf(from, to)

	return { from: Math.max(0, from - margin), to: Math.min(state.doc.length, to + margin) }
}

function compute(state: EditorState, stretch: Stretch, reveal: boolean): LivePreviewValue {
	const { from, to } = stretch

	return { ...buildLivePreview(state, from, to, reveal, state.facet(configFacet)), from, to, reveal }
}

export const livePreviewField = StateField.define<LivePreviewValue>({
	// Until the view reports its viewport: around the selection.
	create: state => {
		const head = state.selection.main.head

		return compute(state, stretchAround(state, head, head), false)
	},
	update: (value, tr) => {
		let stretch: Stretch = value
		let reveal = value.reveal
		let changed = false

		for (const effect of tr.effects) {
			if (effect.is(setStretch)) {
				stretch = effect.value
				changed = true
			} else if (effect.is(revealEffect) && !reveal) {
				reveal = true
				changed = true
			}
		}

		if (tr.docChanged) {
			stretch = { from: tr.changes.mapPos(stretch.from, -1), to: tr.changes.mapPos(stretch.to, 1) }
			changed = true
		}

		if (
			changed ||
			(reveal && tr.selection !== undefined) ||
			syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
			tr.state.facet(configFacet) !== tr.startState.facet(configFacet) ||
			tr.state.readOnly !== tr.startState.readOnly
		) {
			return compute(tr.state, stretch, reveal)
		}

		return value
	},
	provide: field => EditorView.decorations.from(field, value => value.decorations)
})

function stretchLength(state: EditorState): number {
	const value = state.field(livePreviewField, false)

	return value === undefined ? 0 : value.to - value.from
}

function leftStretch(view: EditorView, value: Stretch): boolean {
	return view.viewport.from < value.from || view.viewport.to > value.to
}

// Whether edits, which are mapped into the stretch whole, made it much larger than stretchAround does. Its size alone does
// not say so: the viewport it was made for may have held a drawn table, which counts with its whole source.
function outgrown(view: EditorView, value: Stretch, grown: number): boolean {
	const { from, to } = view.viewport
	const margin = marginOf(from, to)

	return grown > 2 * margin && value.to - value.from > to - from + 4 * margin
}

// Brings the field up to the view. Dispatched after the update that saw it (a plugin may not dispatch during one), before
// the frame paints.
const viewSync = ViewPlugin.fromClass(
	class {
		private destroyed = false
		private queued = false
		private measured = false
		// By how much edits made the stretch longer since it was set.
		private grown = 0

		readonly view: EditorView

		constructor(view: EditorView) {
			this.view = view
			this.check(false)
		}

		update(update: ViewUpdate): void {
			// A new stretch changes the heights above the viewport, which CodeMirror corrects at its next measure only: a
			// viewport read before that can name another place, whose stretch leads back here without end.
			if (update.transactions.some(tr => tr.effects.some(effect => effect.is(setStretch)))) {
				this.grown = 0
				this.checkMeasured()

				return
			}

			if (update.docChanged) {
				this.grown = Math.max(0, this.grown + stretchLength(update.state) - stretchLength(update.startState))
			}

			this.check(update.transactions.length === 0)
		}

		checkMeasured(): void {
			this.view.requestMeasure({
				key: this,
				read: () => undefined,
				write: () => {
					this.check(true)
				}
			})
		}

		// `measured`: seen by a measure (a scroll), so no scroll of the editor's own is pending.
		check(measured: boolean): void {
			this.measured = measured

			if (this.queued) {
				return
			}

			const value = this.view.state.field(livePreviewField, false)

			if (value === undefined) {
				return
			}

			if (!leftStretch(this.view, value) && (value.reveal || !this.view.hasFocus)) {
				if (!outgrown(this.view, value, this.grown)) {
					return
				}

				// The edit's own scroll to the cursor comes first: it is worked out from the heights as they are.
				if (!measured) {
					this.checkMeasured()

					return
				}
			}

			this.queued = true
			queueMicrotask(() => {
				this.queued = false

				if (!this.destroyed) {
					this.sync()
				}
			})
		}

		// What the field lags behind the view in: a new stretch once the viewport leaves its own or edits outgrew it, and
		// the reveal, once the editor has focus. Read from the view rather than from a focus change, which an editor
		// focused before live preview came on never sees.
		sync(): void {
			const value = this.view.state.field(livePreviewField, false)

			if (value === undefined) {
				return
			}

			const { from, to } = this.view.viewport
			const shrinks = this.measured && !leftStretch(this.view, value) && outgrown(this.view, value, this.grown)
			const effects: StateEffect<unknown>[] = []

			if (shrinks || leftStretch(this.view, value)) {
				effects.push(setStretch.of(stretchAround(this.view.state, from, to)))
			}

			if (!value.reveal && this.view.hasFocus) {
				effects.push(revealEffect.of(null))
			}

			if (effects.length === 0) {
				return
			}

			const place = this.measured ? this.view.scrollSnapshot() : null

			this.view.dispatch({ effects })

			const synced = this.view.state.field(livePreviewField, false)

			// Heights above the viewport changed under a reader who did not scroll, or so much (a long table drawn above,
			// estimated at one line) that the viewport is elsewhere, maybe past the document's new end: back to what was on
			// screen.
			if (place !== null && synced !== undefined && (shrinks || leftStretch(this.view, synced))) {
				this.view.dispatch({ effects: place })
			}
		}

		destroy(): void {
			this.destroyed = true
		}
	}
)

// The block on the line after (or before) the cursor's: from the line's last (or first) row the arrow keys step into it
// (it shows its source) rather than past it.
function blockBeside(state: EditorState, forward: boolean): LivePreviewBlock | null {
	const selection = state.selection.main
	const blocks = state.field(livePreviewField, false)?.blocks ?? []

	if (!selection.empty) {
		return null
	}

	const line = state.doc.lineAt(selection.head)

	return blocks.find(block => (forward ? block.from === line.to + 1 : block.to === line.from - 1)) ?? null
}

function stepIntoBlock(forward: boolean): Command {
	return view => {
		const block = blockBeside(view.state, forward)

		if (block === null) {
			return false
		}

		const selection = view.state.selection.main
		const line = view.state.doc.lineAt(selection.head)
		const { head } = view.moveVertically(selection, forward)

		// A wrapped line has another row in that direction. Past the last one, CodeMirror can report the far end of a
		// right-to-left line, which is no row to go to.
		if (forward ? head > selection.head && head <= line.to : head < selection.head && head >= line.from) {
			return false
		}

		const at = forward ? block.from : view.state.doc.lineAt(block.to).from

		view.dispatch({ selection: { anchor: at }, scrollIntoView: true, userEvent: "select" })

		return true
	}
}

const IS_MAC = isMacPlatform()

const handlers = EditorView.domEventHandlers({
	// Mod+click opens a link; a plain click places the cursor (showing the link's source) as anywhere else.
	mousedown: (event, view) => {
		if (event.button !== 0 || !(IS_MAC ? event.metaKey : event.ctrlKey)) {
			return false
		}

		const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
		const url = pos === null ? null : linkAt(view.state, pos)

		if (url === null) {
			return false
		}

		event.preventDefault()
		view.state.facet(configFacet).openLink(url)

		return true
	}
})

const STATIC: Extension = [
	livePreviewField,
	viewSync,
	handlers,
	Prec.high(
		keymap.of([
			{ key: "ArrowDown", run: stepIntoBlock(true) },
			{ key: "ArrowUp", run: stepIntoBlock(false) }
		])
	),
	EditorView.editorAttributes.of({ class: "cm-lp" })
]

// The live preview, drawn through `config` (pass one value for the editor's life: a new one rebuilds the decorations).
export function livePreview(config: LivePreviewConfig): Extension {
	return [configFacet.of(config), STATIC]
}
