import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import * as Comlink from "comlink"
import { sdkApi } from "@/lib/sdk/client"
import { log } from "@/lib/log"
import { type DriveItem } from "@/features/drive/lib/item"
import {
	deriveSearchStatus,
	GRACE_MS,
	WATCHDOG_MS,
	STALL_CEILING_MS,
	SETCONFIG_DEBOUNCE_MS,
	type SearchStatus
} from "@/features/drive/lib/searchStatus.logic"
import { type SearchPush, type SearchHitDTO } from "@/workers/searchEngine"
import { buildSearchResults, resolveSearchTransition } from "@/features/drive/hooks/useDriveSearch.logic"

export interface UseDriveSearchResult {
	input: string
	setInput: (value: string) => void
	active: boolean
	results: DriveItem[]
	parentPaths: ReadonlyMap<string, string>
	total: bigint
	totalIsLowerBound: boolean
	status: SearchStatus
	clear: () => void
}

interface SearchPushState {
	hits: SearchHitDTO[]
	total: bigint
	totalIsLowerBound: boolean
	live: boolean
	resyncing: boolean
	rootDeleted: boolean
	hasSnapshot: boolean
}

const INITIAL_PUSH_STATE: SearchPushState = {
	hits: [],
	total: 0n,
	totalIsLowerBound: false,
	live: true,
	resyncing: false,
	rootDeleted: false,
	hasSnapshot: false
}

// The engine's supersede rejection is expected on every reopen/retune race, never a genuine failure —
// see searchEngine.ts's own SearchSupersededError doc comment. Never `instanceof
// SearchSupersededError` or `.name`: verified live (see the smoke evidence) that no worker-thrown
// value survives to the main thread as a real Error instance for ANY op, superseded or not —
// sdk.worker.ts's Comlink.expose proxy converts every throw to a plain ErrorDTO before Comlink's own
// (separately lossy) error handling ever runs. `kind` is the one identity that DOES survive —
// lib/sdk/errors.ts's toErrorDTO carries a named custom Error subclass's own `.name` through as
// `dto.kind`, which is why searchEngine.ts sets `.name` explicitly on the class.
function isSupersededRejection(e: unknown): boolean {
	return typeof e === "object" && e !== null && "kind" in e && (e as { kind?: unknown }).kind === "SearchSupersededError"
}

// Main-thread orchestration for the cache-backed drive search: owns the debounced-retune/grace/
// watchdog/stall timers deriveSearchStatus's caller is expected to arm (searchStatus.logic.ts's own
// doc comments), and folds the engine's push stream into hook state. `enabled` gates whether the
// feature is even wired up for the current listing (drive variant only) — `rootUuid` is a real,
// meaningful root (null means "resolve to the account root", not "disabled").
export function useDriveSearch(rootUuid: string | null, enabled: boolean): UseDriveSearchResult {
	const [input, setInputValue] = useState("")
	const [pushState, setPushState] = useState<SearchPushState>(INITIAL_PUSH_STATE)
	const [graceElapsed, setGraceElapsed] = useState(false)
	const [watchdogTripped, setWatchdogTripped] = useState(false)

	// Generation counter, not a single live-flag boolean (useThumbnail.ts's own idiom) — this hook has
	// more than one place that can supersede an in-flight async call (a fresh open, a retune-triggered
	// reopen, an explicit close, a root/enabled change), so every async continuation below compares
	// against the CURRENT value instead of one captured flag. activeRef mirrors whether the user's
	// query currently WANTS search open, read fresh from the retune timer's callback, which — like
	// every timer here — is scheduled fresh per render and so can't go stale itself, but still fires
	// later, after further renders may have closed or superseded it.
	const generationRef = useRef(0)
	// Bumped only by a real teardown (closeSearchEngine), unlike generationRef, which every open bumps
	// too. A retune whose setName round trip outlives a teardown belongs to the old root: it must neither
	// reopen through its closure nor park its query over the new root's.
	const sessionRef = useRef(0)
	const activeRef = useRef(false)
	// True once the current root's engine has been opened at least once — cleared only on a real
	// teardown (closeSearchEngine), never on a mere blank-query edit. resolveSearchTransition reads this
	// (not activeRef) to decide open-vs-retune, which is what keeps the engine warm across a clear —
	// see useDriveSearch.logic.ts's own doc comment.
	const engagedRef = useRef(false)
	// Serializes engine opens: while one openSearch round-trip is in flight, later keystrokes PARK their
	// query here instead of firing another open. Without this, every keystroke typed before the FIRST
	// open resolves reads engagedRef=false and fires a fresh open — and each reopen supersedes the
	// previous one inside the worker, freeing its just-created search handle and killing the convergence
	// resync that handle had started (observed live as one aborted lock acquisition per keystroke). On a
	// cache that already believes this root is covered, the killed revalidation never re-runs — the
	// surviving open takes the zero-resync path over the stale cache and search wedges on empty/stale
	// results until the site data is cleared. One serialized open lets that first resync COMPLETE; the
	// parked (latest) query then retunes the installed handle, which is the cheap refilter path.
	const pendingQueryRef = useRef<string | null>(null)
	const openInFlightRef = useRef(false)
	const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
	const watchdogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
	const retuneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
	// Mirrors whether pushState.hits is non-empty, written at every place the hits change, so a
	// heartbeat can pick the watchdog ceiling without reading state through a (must-be-pure) updater.
	const hasHitsRef = useRef(false)
	// The newest snapshot of the current open applied (its seq; -1 none). Its result and its pushes come over
	// different ports in no set order: an older one that lands later is dropped.
	const snapshotSeqRef = useRef(-1)

	function clearTimers(): void {
		if (graceTimerRef.current !== null) {
			clearTimeout(graceTimerRef.current)
			graceTimerRef.current = null
		}

		if (watchdogTimerRef.current !== null) {
			clearTimeout(watchdogTimerRef.current)
			watchdogTimerRef.current = null
		}

		if (retuneTimerRef.current !== null) {
			clearTimeout(retuneTimerRef.current)
			retuneTimerRef.current = null
		}
	}

	// (Re-)arms on open and on every push (heartbeat/resync-start/snapshot) — a burst of activity keeps
	// pushing this out, so grace only actually elapses once GRACE_MS passes with nothing at all
	// happening, not merely GRACE_MS after the very first open.
	function armGrace(): void {
		if (graceTimerRef.current !== null) {
			clearTimeout(graceTimerRef.current)
		}

		setGraceElapsed(false)
		graceTimerRef.current = setTimeout(() => {
			setGraceElapsed(true)
		}, GRACE_MS)
	}

	// One flag, two durations (searchStatus.logic.ts's own deriveSearchStatus doc comment): the fatal
	// pre-first-result ceiling while nothing has landed yet, the soft post-result stall backstop once
	// it has.
	function armWatchdog(hasResults: boolean): void {
		if (watchdogTimerRef.current !== null) {
			clearTimeout(watchdogTimerRef.current)
		}

		setWatchdogTripped(false)
		watchdogTimerRef.current = setTimeout(
			() => {
				setWatchdogTripped(true)
			},
			hasResults ? STALL_CEILING_MS : WATCHDOG_MS
		)
	}

	function handlePush(generation: number, push: SearchPush): void {
		if (generation !== generationRef.current) {
			return
		}

		if (push.type === "snapshot") {
			if (push.seq <= snapshotSeqRef.current) {
				return
			}

			snapshotSeqRef.current = push.seq
			hasHitsRef.current = push.hits.length > 0
			setPushState(prev => ({
				...prev,
				hits: push.hits,
				total: push.total,
				totalIsLowerBound: push.totalIsLowerBound,
				live: push.live,
				hasSnapshot: true
			}))
			armGrace()
			armWatchdog(push.hits.length > 0)

			return
		}

		if (push.type === "resync") {
			setPushState(prev => ({ ...prev, resyncing: push.resyncing }))

			if (push.resyncing) {
				armGrace()
			}

			return
		}

		if (push.type === "heartbeat") {
			armGrace()
			armWatchdog(hasHitsRef.current)

			return
		}

		// rootDeleted
		setPushState(prev => ({ ...prev, rootDeleted: true }))
	}

	async function openSearch(name: string): Promise<void> {
		openInFlightRef.current = true

		const generation = ++generationRef.current

		hasHitsRef.current = false
		snapshotSeqRef.current = -1
		setPushState(INITIAL_PUSH_STATE)
		armGrace()
		armWatchdog(false)

		try {
			const snapshot = await sdkApi.searchOpen(
				{ rootUuid, name },
				Comlink.proxy((p: SearchPush) => {
					handlePush(generation, p)
				})
			)

			if (generation !== generationRef.current) {
				return
			}

			engagedRef.current = true

			// A newer snapshot the worker pushed may have come in ahead of this one.
			if (snapshot.seq > snapshotSeqRef.current) {
				snapshotSeqRef.current = snapshot.seq
				hasHitsRef.current = snapshot.hits.length > 0
				setPushState(prev => ({
					...prev,
					hits: snapshot.hits,
					total: snapshot.total,
					totalIsLowerBound: snapshot.totalIsLowerBound,
					live: snapshot.live,
					hasSnapshot: true
				}))
			}

			armGrace()
			armWatchdog(hasHitsRef.current)
		} catch (e) {
			if (generation !== generationRef.current) {
				return
			}

			if (!isSupersededRejection(e)) {
				log.warn("drive-search", "searchOpen failed", e)
				setPushState(prev => ({ ...prev, live: false }))
			}
		}

		// Settle-then-drain: whatever the user typed while this open was in flight was parked rather
		// than fired (see pendingQueryRef's doc comment). A successful open installed a live handle, so
		// the parked query retunes it (cheap refilter); a failed one left no handle, so the retune's
		// setName-returns-false path performs the single clean reopen. Guarded on activeRef so a query
		// cleared mid-flight drains to nothing. A superseded open returned above without touching either
		// ref: only a teardown supersedes one, which already reset both, a newer open may own them now,
		// and draining through this render's closures would reopen on the old root.
		openInFlightRef.current = false

		const parked = pendingQueryRef.current

		pendingQueryRef.current = null

		if (parked !== null && parked !== name && activeRef.current) {
			scheduleRetune(parked)
		}
	}

	// Scheduled fresh per call rather than a created-once debounced closure: the callback needs this
	// render's openSearch (closed over the current rootUuid), and pointing a ref at the latest one
	// would mean writing to a ref during render, which the react-hooks/refs lint rule rejects. Each
	// timeout closes over exactly the openSearch/name it was armed with; activeRef (read when it
	// fires) guards against acting on a cleared query, sessionRef on a since-closed session.
	function scheduleRetune(name: string): void {
		if (retuneTimerRef.current !== null) {
			clearTimeout(retuneTimerRef.current)
		}

		const session = sessionRef.current

		retuneTimerRef.current = setTimeout(() => {
			retuneTimerRef.current = null

			sdkApi
				.searchSetName(name)
				.then(ok => {
					if (session !== sessionRef.current) {
						return
					}

					// The user may have cleared/closed search (or navigated away) while this was in flight.
					// The no-live-handle reopen parks like any other request when an open is already mid-
					// flight — this fallback must never be a second concurrent opener.
					if (activeRef.current && !ok) {
						if (openInFlightRef.current) {
							pendingQueryRef.current = name
						} else {
							void openSearch(name)
						}
					}
				})
				.catch((e: unknown) => {
					log.warn("drive-search", "searchSetName failed", e)
				})
		}, SETCONFIG_DEBOUNCE_MS)
	}

	function closeSearchEngine(): void {
		generationRef.current++
		sessionRef.current++
		engagedRef.current = false
		// The superseded open settles later and leaves both alone (see openSearch's drain), so the
		// next keystroke opens on the current root instead of parking behind it.
		openInFlightRef.current = false
		pendingQueryRef.current = null
		clearTimers()
		hasHitsRef.current = false
		setPushState(INITIAL_PUSH_STATE)
		setGraceElapsed(false)
		setWatchdogTripped(false)

		sdkApi.searchClose().catch((e: unknown) => {
			log.warn("drive-search", "searchClose failed", e)
		})
	}

	function setInput(value: string): void {
		const isActive = value.trim() !== ""

		setInputValue(value)
		activeRef.current = isActive

		if (!enabled) {
			return
		}

		// An open is mid-flight: park the keystroke (latest wins) instead of routing it — an "open"
		// transition here would supersede-and-kill the in-flight open's convergence resync (see
		// pendingQueryRef's doc comment), and a "retune" would race a handle that isn't installed yet.
		// The open's own settle drains the park. A blanked query drops any parked one instead: blank is
		// the idle no-op by design, and draining a stale query would resurrect what the user deleted.
		if (openInFlightRef.current) {
			pendingQueryRef.current = isActive ? value : null

			return
		}

		const transition = resolveSearchTransition(engagedRef.current, isActive)

		if (transition === "open") {
			void openSearch(value)

			return
		}

		if (transition === "retune") {
			scheduleRetune(value)
		}

		// "idle" (a blank query): deliberately a no-op — see useDriveSearch.logic.ts's own doc comment.
		// The engine stays open and warm; only `active` (derived from `input` below) flips, which is all
		// the UI needs to stop rendering results.
	}

	// Blanks the box without tearing the engine down — same "idle" no-op setInput("") would take,
	// pulled out only because the X-button/Escape callers have no keystroke event to route through
	// setInput itself. The engine stays warm so the next keystroke retunes instead of
	// reopening. Real teardown only ever happens via closeSearchEngine (root/enabled change, unmount).
	// Memoized by hand (see the useMemo below for why the compiler skips this hook): the listing hands it
	// into its row open handler, and a fresh one each render would re-render every mounted row's menus.
	const clear = useCallback((): void => {
		setInputValue("")
		activeRef.current = false
	}, [])

	// Root/enabled change or unmount: close whatever's active and blank the box — mirrors
	// useThumbnail.ts's live-flag idiom, generalized to the generation counter above (see its own
	// comment) since more than one trigger can supersede the in-flight close here. An effect event, so
	// the effect is keyed on root/enabled alone, never on every keystroke's re-render.
	const teardown = useEffectEvent(() => {
		activeRef.current = false
		setInputValue("")
		closeSearchEngine()
	})

	useEffect(() => {
		return () => {
			teardown()
		}
	}, [rootUuid, enabled])

	const status = deriveSearchStatus({
		query: input,
		hasSnapshot: pushState.hasSnapshot,
		resultCount: pushState.hits.length,
		resyncing: pushState.resyncing,
		live: pushState.live,
		rootDeleted: pushState.rootDeleted,
		graceElapsed,
		watchdogTripped
	})

	// Memoized by hand: openSearch and scheduleRetune call each other, which keeps the React Compiler off
	// this hook, and the listing re-renders on every cursor move and marquee frame. Rebuilding would hand
	// it up to 1,000 fresh items each time, re-sorting them and re-firing the directory-size prefetch.
	const { items, parentPaths } = useMemo(() => buildSearchResults(pushState.hits), [pushState.hits])

	return {
		input,
		setInput,
		// Derived straight from render state (matches activeRef's own value by construction — every
		// write to one is paired with the other — but this reads the actual rendered `input`, not an
		// imperative ref, for the value driving the rest of the render).
		active: input.trim() !== "",
		results: items,
		parentPaths,
		total: pushState.total,
		totalIsLowerBound: pushState.totalIsLowerBound,
		status,
		clear
	}
}
