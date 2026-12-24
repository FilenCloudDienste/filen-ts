import { useEffect, useEffectEvent, useState } from "react"
import type { RedactionMark } from "@filen/office/core/pdfedit/redactVerify"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { mergePageMarks } from "@/features/pdf/redact/redaction.logic"

// The pending marks with their text, kept current. Their text costs a pass over each marked page, so everything is read
// once and after a change only the pages it touched (all of them once pages were added or removed, or a read failed).
// Nothing is read while `paused` (an apply runs, each page of it a change): everything once it ends. `onLost`: a read
// failed (the engine the session belongs to may have closed).
export function useRedactionMarks(session: PdfEditSessionModel | null, paused: boolean, onLost: () => void): readonly RedactionMark[] {
	const [marks, setMarks] = useState<readonly RedactionMark[]>([])
	const lost = useEffectEvent(() => {
		onLost()
	})

	useEffect(() => {
		if (session === null || paused) return

		let live = true
		let shown = session.getSnapshot()
		// The pages to read again; a read that fails puts everything back.
		let dirty: ReadonlySet<number> | "all" = "all"
		let reading = false

		const pending = (): boolean => dirty === "all" || dirty.size > 0

		// One read at a time: changes made meanwhile are read together after it.
		const read = (): void => {
			if (reading || !pending()) return

			const wanted = dirty

			dirty = new Set()
			reading = true
			void session.engine.call("redactMarks", { text: true, ...(wanted === "all" ? {} : { pages: [...wanted] }) }).then(
				found => {
					if (!live) return

					reading = false
					setMarks(held => (wanted === "all" ? found : mergePageMarks(held, wanted, found)))
					read()
				},
				() => {
					if (!live) return

					const changed = pending()

					reading = false
					dirty = "all"
					lost()

					// Tried again only with a change since (a page may have gone while it was asked for), or with the next
					// revision (the engine reads nothing while a save is under way).
					if (changed) read()
				}
			)
		}

		const unsubscribe = session.subscribe(() => {
			const snapshot = session.getSnapshot()
			const before = shown

			shown = snapshot

			if (snapshot.document === before.document) {
				// No page changed (a save has ended, new protection was chosen): only what a failed read left is read.
				if (snapshot.state.revision !== before.state.revision) read()

				return
			}

			if (dirty !== "all") {
				dirty = snapshot.state.pageCount === before.state.pageCount ? new Set([...dirty, ...snapshot.touched]) : "all"
			}

			read()
		})

		read()

		return () => {
			live = false
			unsubscribe()
		}
	}, [session, paused])

	return marks
}
