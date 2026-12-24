import { useEffect, useEffectEvent, useState } from "react"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { withPdfSession, type PdfToolContext } from "@/features/pdf/tools/registry"

// The editor session a tool's panel or overlay reads from (starting the editor when it is not open yet: choosing the
// tool is the intent to change the document), and the next one once a save moved the editor to a fresh engine.
// `stale()` drops it after a request failed because the engine it belongs to closed: the current session is fetched
// again.
export function useToolSession(context: PdfToolContext): { readonly session: PdfEditSessionModel | null; readonly stale: () => void } {
	const [session, setSession] = useState<PdfEditSessionModel | null>(null)
	const [generation, setGeneration] = useState(0)
	const acquire = useEffectEvent(() => withPdfSession(context, current => Promise.resolve(current), "read"))

	const { swap } = context

	useEffect(
		() =>
			swap.subscribe(() => {
				const phase = swap.getSnapshot()

				if (phase.kind === "editing") setSession(phase.session)
			}),
		[swap]
	)

	useEffect(() => {
		let live = true

		void acquire().then(
			current => {
				if (live) setSession(current)
			},
			() => undefined
		)

		return () => {
			live = false
		}
	}, [generation])

	return {
		session,
		stale: () => {
			setGeneration(value => value + 1)
		}
	}
}
