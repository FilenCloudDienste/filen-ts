import { type Query, type QueryCache, type QueryKey } from "@tanstack/react-query"
import useSocketStore from "@/stores/useSocket.store"

/**
 * "Read in the current socket session": the read began while the socket was up, and it has been up
 * ever since, so every change after the read's snapshot reached the cache as a socket patch. Anything
 * older may have missed events: a persisted row, a read from before a background (which tears the
 * socket listener down) or from before a reconnect.
 */
export function readStartedInCurrentSocketSession(startedAt: number): boolean {
	const socket = useSocketStore.getState()

	return socket.state === "connected" && startedAt >= socket.connectedAt
}

type FinishedRead = {
	startedAt: number
	// A patch or a socket event landed during it.
	overlapped: boolean
}

// Each query's last server read. dataUpdatedAt can't tell when it began: every setQueryData patch and
// restored row restamps it. Keyed by the Query object, so an entry goes with its query.
const finishedReads = new WeakMap<object, FinishedRead>()

// When the read the cached data can be trusted by began.
function trustedReadStartedAt(query: object): number | undefined {
	const read = finishedReads.get(query)

	return read?.overlapped === false ? read.startedAt : undefined
}

type PendingRead = {
	startedAt: number
	socketEventSeq: number
	// A patch landed while the read was in flight: its result replaces the patched data.
	patched: boolean
}

const pendingReads = new WeakMap<object, PendingRead>()
// Counts socket data events. A read in flight when one arrives can come back without that change,
// whether the patch was overwritten by its result or had nothing to patch yet (a first read).
let socketEventSeq = 0

export function noteSocketDataEvent(): void {
	socketEventSeq++
}

export type OutsideRead = Readonly<Pick<PendingRead, "startedAt" | "socketEventSeq">>

// A server read made outside any query, whose result is then written into one: begun before its request, recorded
// after the write.
export function beginOutsideRead(): OutsideRead {
	return { startedAt: Date.now(), socketEventSeq }
}

export function recordOutsideRead(query: object, read: OutsideRead): void {
	finishedReads.set(query, {
		startedAt: read.startedAt,
		overlapped: read.socketEventSeq !== socketEventSeq
	})
}

/**
 * Records server reads from the cache's own events: a fetch start, then its non-manual success. The
 * persister answering a fetch from storage restores the stored dataUpdatedAt (a setState) on the way,
 * which marks that fetch as no read. A read that a patch or a socket event overlapped is kept as such:
 * its result may lack that change, and the one before it no longer describes the data. Returns the
 * unsubscribe.
 */
export function trackServerReads(queryCache: QueryCache): () => void {
	return queryCache.subscribe(event => {
		if (event.type !== "updated") {
			return
		}

		switch (event.action.type) {
			case "fetch": {
				pendingReads.set(event.query, {
					startedAt: Date.now(),
					socketEventSeq,
					patched: false
				})

				break
			}

			case "setState":
			case "error": {
				pendingReads.delete(event.query)

				break
			}

			case "success": {
				const pending = pendingReads.get(event.query)

				if (event.action.manual) {
					if (pending) {
						pending.patched = true
					}

					break
				}

				if (!pending) {
					break
				}

				pendingReads.delete(event.query)

				finishedReads.set(event.query, {
					startedAt: pending.startedAt,
					overlapped: pending.patched || pending.socketEventSeq !== socketEventSeq
				})

				break
			}
		}
	})
}

// A cached value a mount can trust as-is: read by its query during the current socket session, not
// invalidated since, not errored, and (for data some changes of which no socket event carries) no
// older than maxAgeMs.
export function queryReadInCurrentSocketSession<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
	query: Query<TQueryFnData, TError, TData, TQueryKey>,
	maxAgeMs?: number
): boolean {
	const startedAt = trustedReadStartedAt(query)

	return (
		startedAt !== undefined &&
		!query.state.isInvalidated &&
		query.state.status !== "error" &&
		(maxAgeMs === undefined || Date.now() - startedAt < maxAgeMs) &&
		readStartedInCurrentSocketSession(startedAt)
	)
}

// A read of the query began since the socket last connected, finished or still under way: it reflects every
// change a gap before the connection hid. A read begun during the gap does not: a version saved between it
// and the reconnect reached neither it nor the socket. Nor does one invalidated since (a change nothing was
// told of, such as a drive event the socket could not read).
export function queryReadSinceSocketReconnect<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
	query: Query<TQueryFnData, TError, TData, TQueryKey>
): boolean {
	const startedAt = query.state.fetchStatus === "fetching" ? pendingReads.get(query)?.startedAt : trustedReadStartedAt(query)

	return (
		startedAt !== undefined &&
		!query.state.isInvalidated &&
		query.state.status !== "error" &&
		readStartedInCurrentSocketSession(startedAt)
	)
}

// A launch or a returning network starts its reads and the socket's connection together: a read begun
// while the socket was down, this long before it connected at most, is taken for one of those.
const CONNECTING_READ_MS = 10_000

// Whether the query's last read, finished or still under way, makes one for the last socket gap needless.
// Unlike queryReadSinceSocketReconnect it accepts a read the connection was about to follow, and judges one
// under way by its start alone: a failure or an invalidation it is already answering starts no second.
// An overlapped read counts too: the queries read again after a gap keep what lands during a read
// (createReadPatches).
export function queryReadCoversSocketGap<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
	query: Query<TQueryFnData, TError, TData, TQueryKey>
): boolean {
	const fetching = query.state.fetchStatus === "fetching"
	const startedAt = (fetching ? pendingReads : finishedReads).get(query)?.startedAt

	if (startedAt === undefined || (!fetching && (query.state.isInvalidated || query.state.status === "error"))) {
		return false
	}

	const { connectedAt, disconnectedAt } = useSocketStore.getState()

	return startedAt >= connectedAt || (startedAt > disconnectedAt && connectedAt - startedAt <= CONNECTING_READ_MS)
}

// How long ago the query's last finished read began, overlapped or not; undefined when there is none.
export function queryReadAgeMs<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
	query: Query<TQueryFnData, TError, TData, TQueryKey>
): number | undefined {
	const startedAt = finishedReads.get(query)?.startedAt

	return startedAt === undefined ? undefined : Date.now() - startedAt
}

/**
 * refetchOnMount for a query the socket patches: a mount reuses a read from the current socket
 * session and reads otherwise. Reconnect refetches (refetchOnReconnect) are untouched.
 */
export function socketCoveredRefetchOnMount(
	maxAgeMs?: number
): <TQueryFnData, TError, TData, TQueryKey extends QueryKey>(query: Query<TQueryFnData, TError, TData, TQueryKey>) => boolean | "always" {
	return query => (queryReadInCurrentSocketSession(query, maxAgeMs) ? false : "always")
}
