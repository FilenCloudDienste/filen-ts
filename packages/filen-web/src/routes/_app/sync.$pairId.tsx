import { useEffect } from "react"
import { createFileRoute, useNavigate, useParams } from "@tanstack/react-router"
import { rememberLastOpened } from "@/features/shell/lib/lastOpened"
import { syncTab } from "@/features/sync/lib/syncTabs"
import { useFollowedPairId, useSyncPair } from "@/features/sync/lib/syncStore"
import { SyncPairDetail } from "@/features/sync/components/syncPairDetail"
import { SyncPlaceholder } from "@/features/sync/components/syncPlaceholder"

// One sync pair's detail; `pairId` is the engine's decimal id, or the shell's stand-in ("legacy:<uuid>",
// "remote:<uuid>") while the engine does not hold the pair. A layout: sync.$pairId.index (/sync/$pairId, the
// activity tab) and sync.$pairId.$tab (/sync/$pairId/$tab) only select the tab, this renders the detail for both, so
// switching tabs keeps the page's state.
export const Route = createFileRoute("/_app/sync/$pairId")({ component: SyncPairPage })

// Resolved from the one overview the shell pushes, never a per-pair read. A pair whose id changed is followed to its
// new address, on the same tab. Any other id the overview does not hold (a removed pair, a stale notification) shows
// the placeholder. A resolved pair becomes the one bare /sync reopens.
function SyncPairPage() {
	const navigate = useNavigate()
	const { pairId } = Route.useParams()
	const tab = useParams({ from: "/_app/sync/$pairId/$tab", shouldThrow: false, select: params => params.tab })
	const pair = useSyncPair(pairId)
	const resolvedId = pair?.id
	const followedId = useFollowedPairId(pairId)
	const movedTo = pair === undefined ? followedId : undefined

	useEffect(() => {
		if (resolvedId !== undefined) {
			rememberLastOpened("sync", resolvedId)
		}
	}, [resolvedId])

	useEffect(() => {
		if (movedTo === undefined) {
			return
		}

		if (tab === undefined) {
			void navigate({ to: "/sync/$pairId", params: { pairId: movedTo }, replace: true })
		} else {
			void navigate({ to: "/sync/$pairId/$tab", params: { pairId: movedTo, tab }, replace: true })
		}
	}, [movedTo, tab, navigate])

	if (pair === undefined) {
		return (
			<SyncPlaceholder
				missing
				loading={movedTo !== undefined}
			/>
		)
	}

	return (
		// Keyed: nothing one pair's page holds (its activity, resolved rows, drafts) carries over to the next.
		<SyncPairDetail
			key={pair.id}
			pair={pair}
			tab={syncTab.allows(tab) ? tab : "activity"}
		/>
	)
}
