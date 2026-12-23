import { useCallback, useEffect, useRef } from "react"
import { useFocusEffect } from "expo-router"
import { type Query } from "@tanstack/react-query"
import { getCachedQuery } from "@/queries/client"
import { queryReadAgeMs, queryReadCoversSocketGap } from "@/queries/socketSession"
import useSocketStore, { onSocketReconnected } from "@/stores/useSocket.store"

export type SocketGapRead = {
	queryKey: unknown[]
	read: () => Promise<unknown>
	// A query read within this long is read again only once that has passed, while the screen stays focused.
	minAgeMs?: number
}

async function readAgain(query: Query, read: SocketGapRead["read"]): Promise<void> {
	// A refetch replaces the read under way, which began too early, only over data: a first one it would join. That
	// one finishes instead, as its answer is all there is to show until then, and is followed by another.
	if (query.state.data === undefined && query.state.fetchStatus === "fetching") {
		await query.fetch().catch(() => {})

		if (!query.isActive() || queryReadCoversSocketGap(query)) {
			return
		}
	}

	await read()
}

/**
 * Re-reads a mounted screen's queries after the socket was down: what it sent meanwhile was missed (a
 * background tears its listener down), and neither a mount nor an online flip follows a return to the app.
 * Only the focused screen reads on the reconnect. One that is covered or in another tab checks when it regains
 * focus, so a return costs one read of what is on screen. Each connection is answered once per screen, and
 * not at all for a query already read, or being read, since the gap.
 *
 * Call it after the hooks that mount the queries, so a mount's own read is seen.
 */
export default function useRefetchAfterSocketGap({ enabled = true, reads }: { enabled?: boolean; reads: SocketGapRead[] }): void {
	const latest = useRef({ enabled, reads })
	const answeredConnectedAt = useRef(0)

	useEffect(() => {
		latest.current = { enabled, reads }
	}, [enabled, reads])

	useFocusEffect(
		useCallback(() => {
			let timer: ReturnType<typeof setTimeout> | undefined

			const check = () => {
				clearTimeout(timer)

				const { state, connectedAt } = useSocketStore.getState()

				if (state !== "connected" || connectedAt === answeredConnectedAt.current || !latest.current.enabled) {
					return
				}

				let postponedMs: number | undefined

				for (const { queryKey, read, minAgeMs } of latest.current.reads) {
					const query = getCachedQuery(queryKey)

					if (query === undefined || queryReadCoversSocketGap(query)) {
						continue
					}

					const ageMs = minAgeMs === undefined ? undefined : queryReadAgeMs(query)

					if (minAgeMs !== undefined && ageMs !== undefined && ageMs < minAgeMs) {
						postponedMs = Math.min(postponedMs ?? Infinity, minAgeMs - ageMs)

						continue
					}

					// The query cache's onError reports a failed read.
					readAgain(query, read).catch(() => {})
				}

				if (postponedMs === undefined) {
					answeredConnectedAt.current = connectedAt
				} else {
					timer = setTimeout(check, postponedMs)
				}
			}

			check()

			const unsubscribe = onSocketReconnected(check)

			return () => {
				clearTimeout(timer)
				unsubscribe()
			}
		}, [])
	)
}
