import { useQuery, type Query, type UseQueryResult } from "@tanstack/react-query"
import type { UserAccountSubs, UserAccountSubsInvoices, UserInfo } from "@filen/sdk-rs"
import { compareIds } from "@filen/shared"
import { sdkApi } from "@/lib/sdk/client"
import { queryClient } from "@/queries/client"
import { queryNow } from "@/queries/queryNow"
import { cachedQuery, cancelInFlightIfCached, patchQuery } from "@/queries/patch"
import { desktopBridge } from "@/lib/desktop"
import { noteAccountReadForLegacyImport } from "@/lib/legacyWebMigration.logic"

// Query key taxonomy per client.ts ([domain, entity, params?]): this resource has exactly one
// entity per session (there is no per-account param to key on — the worker only ever holds a
// single authed client), so the bare domain tuple IS the whole key. Every consumer (rail account
// menu, export-keys reminder, every security card) imports this constant rather than re-literaling
// ["account"], so a future shape change can never let one call site drift onto a different key.
export const ACCOUNT_QUERY_KEY = ["account"] as const

// Narrowed success-state alias, mirrors filen-mobile's `useAccount.query.ts` consumers: every
// security card takes this exact type as a prop instead of re-deriving its own narrowing or
// re-subscribing with its own `useAccountQuery()` call for data it can receive from the page that
// already gated on the account being loaded. A failed background refresh keeps the account it had, so
// it counts too: a row must never unmount over a transient read error.
export type AccountQuerySuccess = Extract<UseQueryResult<UserInfo>, { data: UserInfo }>

// A persisted account restores with its original read time, and nothing on the socket reports a
// change made elsewhere while the app was closed.
let readThisSession = false

// Newer bigint first; a missing one (a start the backend has not recorded) last.
function newestFirst(a: bigint | undefined, b: bigint | undefined): number {
	if (a === b) {
		return 0
	}

	if (a === undefined || b === undefined) {
		return a === undefined ? 1 : -1
	}

	return a > b ? -1 : 1
}

// The billing lists' order, set once per server read (local patches map in place): newest first, then id, never
// the server's order.
export function compareSubsNewestFirst(a: UserAccountSubs, b: UserAccountSubs): number {
	return newestFirst(a.startTimestamp, b.startTimestamp) || compareIds(a.id, b.id)
}

export function compareInvoicesNewestFirst(a: UserAccountSubsInvoices, b: UserAccountSubsInvoices): number {
	return newestFirst(a.timestamp, b.timestamp) || compareIds(a.id, b.id)
}

// The one server read every account path goes through; it notes the session as verified on its first success.
async function readUserInfo(): Promise<UserInfo> {
	const info = await sdkApi.getUserInfo()

	// Fresh arrays from the worker: sorted in place, once per read.
	info.subs.sort(compareSubsNewestFirst)
	info.subsInvoices.sort(compareInvoicesNewestFirst)

	// The first authed request of the page that succeeded: the stored session works.
	if (!readThisSession) {
		desktopBridge()?.session.markVerified()
		// A previous-app session imported while offline counts as verified from here.
		noteAccountReadForLegacyImport()
	}

	readThisSession = true

	return info
}

// When the cached account last took a server read this page. Kept apart from the query's
// dataUpdatedAt, which every local patch (one per uploaded file) moves to now.
let lastServerReadAt: number | undefined

// Counts this tab's writes to the cached account, patches and stale marks alike.
let accountWrites = 0

// Plain, testable query function. `useAccountQuery` itself is a one-line hook wrapper this
// project's node-environment unit tests cannot exercise (no DOM/React renderer — see
// vitest.config.ts), so the fetch itself is exported and unit-tested against a mocked `sdkApi`
// instead, mirroring how session.test.ts mocks the same module boundary. A write during the read
// cancels it and keeps the cached account, so only a read no write overlapped counts as recent.
export async function fetchAccount(): Promise<UserInfo> {
	const writes = accountWrites
	const info = await readUserInfo()

	if (accountWrites === writes) {
		lastServerReadAt = Date.now()
	}

	return info
}

// How long upload pre-flights answer from the cached account, local patches on top included.
export const ACCOUNT_QUOTA_TRUST_MS = 10 * 60 * 1000

// A persisted account restored at boot is never recent, however recent its stored read time.
export function isAccountReadRecent(): boolean {
	return lastServerReadAt !== undefined && Date.now() - lastServerReadAt < ACCOUNT_QUOTA_TRUST_MS
}

// No socket event covers the account, so a change made on another device (plan, storage used,
// settings) shows on the next focus or mount after this window. This tab's own writes patch it
// (accountQueryUpdate) or mark it stale (markAccountStale), so they never wait on the window.
export const ACCOUNT_STALE_TIME = 60 * 1000

// getUserInfo()'s bigint fields (id, storageUsed, maxStorage, versionedStorage, …) cross the
// Comlink boundary via structured clone — no serializer needed there — and ride the query
// persister's own envelope serialization at rest (queries/persist.ts wraps the whole
// PersistedQuery through stringifyEnvelope). This module must never JSON.stringify the UserInfo
// object itself. Until the first read of the session it refetches like any staleTime-0 query, and a
// reconnect always reads: whatever changed while offline has no other way in.
export function useAccountQuery(): UseQueryResult<UserInfo> {
	return useQuery({
		queryKey: ACCOUNT_QUERY_KEY,
		queryFn: fetchAccount,
		staleTime: accountStaleTime,
		refetchOnReconnect: "always"
	})
}

function accountStaleTime(): number {
	return readThisSession ? ACCOUNT_STALE_TIME : 0
}

// One derived value of the held account, for always-mounted surfaces: the account is patched once per
// uploaded file, and a subscriber re-renders only when its selected value changes. `select` must be a
// module-level function so its identity is stable.
export function useAccountSelect<T>(select: (info: UserInfo) => T): T | undefined {
	return useQuery({
		queryKey: ACCOUNT_QUERY_KEY,
		queryFn: fetchAccount,
		staleTime: accountStaleTime,
		refetchOnReconnect: "always",
		select
	}).data
}

function selectMasterKeysNotExported(info: UserInfo): boolean {
	return !info.didExportMasterKeys
}

// True only once the account is loaded and says the master keys were never exported (or a password
// change reset that), never while it is still unknown.
export function useMasterKeysNotExported(): boolean {
	return useAccountSelect(selectMasterKeysNotExported) === true
}

// By the key's hash (cachedQuery): an upload batch writes once per file.
function accountQuery(): Query<UserInfo> | undefined {
	return cachedQuery<UserInfo>(ACCOUNT_QUERY_KEY)
}

// For code outside React. The account is warm by the time any surface that calls this can render, so a
// miss degrades to undefined: owner gates treat it as "not the owner", the SDK being the final authority.
export function accountQueryGet(): UserInfo | undefined {
	return accountQuery()?.state.data
}

// The held account, else the read the shell starts anyway (shared while in flight), for code outside React that
// must not act on a missing account; offline with nothing held, undefined at once.
export async function accountQueryRead(): Promise<UserInfo | undefined> {
	return (
		accountQueryGet() ??
		(await queryNow({ queryKey: ACCOUNT_QUERY_KEY, queryFn: fetchAccount, staleTime: "static" }).catch(() => undefined))
	)
}

// For a write whose server-side effect is not known locally (storage used after an upload or a
// delete): the next focus or mount reads, as it did before the stale time existed, without a read
// per write during a many-file batch.
export function markAccountStale(): void {
	accountWrites++

	const query = accountQuery()

	if (query === undefined) {
		return
	}

	cancelInFlightIfCached(query)
	query.invalidate()
}

// Confirm-then-patch for a write whose whole effect is known locally. A cache miss is left alone: the
// first read will carry the write. A read the patch cancels, or a refresh it would clear, runs again
// after it, at once unless readNow is false (patchQuery).
export function accountQueryUpdate(updater: (prev: UserInfo) => UserInfo, options?: { readNow?: boolean }): void {
	accountWrites++

	if (accountQuery()?.state.data === undefined) {
		return
	}

	patchQuery<UserInfo>(ACCOUNT_QUERY_KEY, prev => (prev === undefined ? prev : updater(prev)), options)
}

async function readAccountFresh(writes: number): Promise<UserInfo> {
	const info = await readUserInfo()

	if (accountWrites === writes) {
		lastServerReadAt = Date.now()
		queryClient.setQueryData(ACCOUNT_QUERY_KEY, info)
	}

	return info
}

// The fresh read in flight, and the write count it started at.
let freshRead: { promise: Promise<UserInfo>; writes: number } | undefined

// The server's figure, whatever this tab writes meanwhile: a write cancels the query's own read, which
// then resolves with the cached account instead. The cache takes the answer only if nothing was written
// during the read, so it never lands over a patch or clears a stale mark. Callers share a read in flight
// until the next write, whose effect it may predate.
export function fetchAccountFresh(): Promise<UserInfo> {
	if (freshRead?.writes === accountWrites) {
		return freshRead.promise
	}

	const promise = readAccountFresh(accountWrites).finally(() => {
		if (freshRead?.promise === promise) {
			freshRead = undefined
		}
	})

	freshRead = { promise, writes: accountWrites }

	return promise
}
