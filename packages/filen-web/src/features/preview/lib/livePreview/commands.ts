import { isolateHistory } from "@codemirror/commands"
import { syntaxTree } from "@codemirror/language"
import type { EditorState, TransactionSpec } from "@codemirror/state"
import { linkTarget } from "@/features/preview/lib/livePreview/references"

// The live preview's edits and lookups on the source (livePreview.ts): the task box's toggle and the link under a
// Mod+click.

type SyntaxNode = ReturnType<typeof syntaxTree>["topNode"]

// The task marker at `pos` ("[ ]" or "[x]") flipped, as an undo step of its own (never merged with typing next to
// it); null where no marker starts.
export function toggleTask(state: EditorState, pos: number): TransactionSpec | null {
	const node = syntaxTree(state).resolveInner(pos, 1)

	if (node.name !== "TaskMarker" || node.from !== pos) {
		return null
	}

	const mark = state.sliceDoc(pos + 1, pos + 2)

	return {
		changes: { from: pos + 1, to: pos + 2, insert: mark === " " ? "x" : " " },
		annotations: isolateHistory.of("full"),
		userEvent: "input.toggle"
	}
}

// The URL of the link (inline, reference, autolink or bare URL) at `pos`, as written; null where none is.
export function linkAt(state: EditorState, pos: number): string | null {
	for (const side of [1, -1] as const) {
		// A URL in a link's text gives way to that link's own.
		let bare: string | null = null

		for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side); node !== null; node = node.parent) {
			if (node.name === "Link") {
				const target = linkTarget(state, node)

				return target === "" ? null : (target ?? bare)
			}

			if (node.name === "Autolink") {
				const url = node.getChild("URL")

				return url === null ? null : state.sliceDoc(url.from, url.to)
			}

			if (node.name === "URL" && node.parent?.name !== "LinkReference" && node.parent?.name !== "Image") {
				bare = state.sliceDoc(node.from, node.to)
			}

			if (node.name === "Image" || node.name === "Paragraph" || node.name === "Document") {
				break
			}
		}

		if (bare !== null) {
			return bare
		}
	}

	return null
}
