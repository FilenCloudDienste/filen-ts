import { type RefObject, useLayoutEffect, useRef, useState } from "react"

/** What a mounted editor holds: its seed, then every value it reported. Null: it was mounted without a body. */
export type EditorText = { text: string | null }

/**
 * Registers the editor it wraps while that is mounted. Both editors read their seed once, on mount: a new `key`
 * on this wrapper is what repaints one.
 */
export const SeededEditor = ({
	seed,
	editorRef,
	children
}: {
	seed: string | null
	editorRef: RefObject<EditorText | null>
	children: React.ReactNode
}) => {
	// One object per mounted editor, so a screen frozen and shown again finds what was typed since the mount.
	const [editor] = useState<EditorText>(() => ({ text: seed }))

	useLayoutEffect(() => {
		editorRef.current = editor

		return () => {
			editorRef.current = null
		}
	}, [editor, editorRef])

	return children
}

/**
 * When to repaint the mounted editor: `version` belongs in the wrapper's `key` and advances only once a new
 * `revision` of the content brings a body the editor does not already hold, or a blank editor's first body
 * arrives. A revision that lands while `paused` is looked at once that ends. A pause that starts on another text than
 * the editor holds, unsynced edits merged in under it, repaints as well: typing would replace them otherwise.
 */
export function useEditorReseed({ seed, revision, paused }: { seed: string | null; revision: number; paused: boolean }): {
	version: number
	editorRef: RefObject<EditorText | null>
} {
	const [version, setVersion] = useState<number>(0)
	const editorRef = useRef<EditorText | null>(null)
	const takenRevisionRef = useRef<number>(revision)
	const wasPausedRef = useRef<boolean>(paused)

	useLayoutEffect(() => {
		const pauseStarted = paused && !wasPausedRef.current

		wasPausedRef.current = paused

		const editor = editorRef.current

		// None mounted: the next one mounts on the newest body.
		if (!editor) {
			return
		}

		if (editor.text !== null && !pauseStarted && (paused || takenRevisionRef.current === revision)) {
			return
		}

		if (!paused) {
			takenRevisionRef.current = revision
		}

		if (seed !== null && seed !== editor.text) {
			setVersion(current => current + 1)
		}
	}, [seed, revision, paused])

	return {
		version,
		editorRef
	}
}
