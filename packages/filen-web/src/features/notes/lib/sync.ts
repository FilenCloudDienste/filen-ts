import {
	run,
	Semaphore,
	createExecutableTimeout,
	isPermanentRejection,
	resendDelay,
	hashNoteContent,
	buildInflightEntries,
	mergeInflight,
	MAX_NON_RETRYABLE_REJECTIONS,
	newestEntry,
	pruneAndRebaseNoteOutboxAfterPush,
	reconcileNoteOutboxAgainstCloud
} from "@filen/shared"
import { onlineManager } from "@tanstack/react-query"
import type { Note } from "@filen/sdk-rs"
import { sdkApi } from "@/lib/sdk/client"
import { warnIfSlow } from "@/lib/sdk/slowCall"
import { cancelCached, invalidateCached } from "@/queries/patch"
import { i18n } from "@/lib/i18n"
import { forgetNotePushes, rememberNotePush } from "@/features/notes/lib/pushEchoes"
import { heldNotes, releaseAllNoteHolds, whenNoteHoldReleased } from "@/features/notes/lib/remoteEditHolds"
import {
	forgetTabEditors,
	tabEditorAdopts,
	tabEditorBuffer,
	tabEditorHasPush,
	tabEditorLanded,
	tabEditorPushed,
	tabEditorSynced
} from "@/features/notes/lib/tabEditors"
import { followContent, writeContentKeepingRemountKey } from "@/features/notes/lib/remoteContent"
import { followShowableDrafts } from "@/features/notes/lib/showableDrafts"
import { log } from "@/lib/log"
import { withoutKey } from "@/lib/utils"
import { toast } from "sonner"
import { asErrorDTO } from "@/lib/sdk/errors"
import { kvGetJson, kvSetJson, kvDelete } from "@/lib/storage/adapter"
import { signOutWritesHeld } from "@/lib/signOutPending"
import { decodeOutboxPayload, type OutboxChannelTransport, type OutboxRole, type PushDetail } from "@/lib/storage/outboxChannel"
import { noteContentQueryKey, readNoteContent } from "@/features/notes/queries/noteContent"
import { noteSearchIndex } from "@/features/notes/lib/searchIndex"
import { fetchNotes, notesQueryFind, notesQueryUpdate } from "@/features/notes/queries/notes"
import {
	useNotesInflightStore,
	TAB_ID,
	setOutboxHydrated,
	setFailedNotes,
	clearEditingSessions,
	type InflightContent,
	type InflightEntry
} from "@/features/notes/store/useNotesInflight"
import {
	continuesEntryOf,
	INFLIGHT_NOTE_CONTENT_KV_KEY,
	inflightContentSchema,
	noteFailedStateSchema,
	notePreviewFor,
	reconcileFollower,
	remoteEnqueueToPatch,
	typedOnPushed,
	type NoteFailedState,
	type PushedEntry,
	type RemoteEnqueue,
	type UnansweredPush
} from "@/features/notes/lib/sync.logic"

// A failed push is re-sent on its own only while online. Not gated on this tab being visible: the leader is
// whichever tab took the lock first, so the user is often typing in a visible follower while it is hidden.
function resendMayRun(): boolean {
	return onlineManager.isOnline()
}
// Held by every tab while it lives (released with the tab): whether the tab a push came from is still there
// to tell its user.
const TAB_LOCK_PREFIX = "filen-web-notes-tab:"

async function tabIsLive(tabId: string): Promise<boolean> {
	const snapshot = await navigator.locks.query()

	return snapshot.held?.some(lock => lock.name === `${TAB_LOCK_PREFIX}${tabId}`) === true
}

// The name a toast about the note uses.
function noteName(note: Note): string {
	return note.title !== undefined && note.title.length > 0 ? note.title : i18n.t("notes:noteUntitled")
}

// One tab tells the user of an edit the outbox gave up on, not every window: a visible tab claims the note's toast
// at once (an exclusive lock named by the announcement's id, held a while so the others find it taken); a hidden
// leader tries after a short wait, so a visible tab wins and the leader still tells a user with none visible.
// Hidden followers stay quiet. Fixed names and a lock, no cross-tab messages beyond the failed-state broadcast.
const GAVE_UP_CLAIM_PREFIX = "filen-web-notes-gave-up:"
const GAVE_UP_CLAIM_HOLD_MS = 10_000
const HIDDEN_LEADER_WAIT_MS = 1000

function tabVisible(): boolean {
	return typeof document === "undefined" || document.visibilityState === "visible"
}

function toastGaveUp({
	claim,
	noteUuid,
	leader,
	wanted,
	fallback
}: {
	claim: string
	noteUuid: string
	leader: boolean
	wanted: () => boolean
	fallback?: Note
}): void {
	const visible = tabVisible()

	if (!visible && !leader) {
		return
	}

	const show = () => {
		if (!wanted()) {
			return
		}

		navigator.locks
			.request(`${GAVE_UP_CLAIM_PREFIX}${claim}:${noteUuid}`, { ifAvailable: true }, lock => {
				if (lock === null) {
					return
				}

				const note = notesQueryFind(noteUuid) ?? fallback

				toast.error(i18n.t("notes:noteSaveGaveUp", { name: note === undefined ? i18n.t("notes:noteUntitled") : noteName(note) }))

				return new Promise<void>(resolve => {
					AbortSignal.timeout(GAVE_UP_CLAIM_HOLD_MS).addEventListener(
						"abort",
						() => {
							resolve()
						},
						{ once: true }
					)
				})
			})
			.catch((error: unknown) => {
				log.warn("notes-sync", "gave-up toast claim failed", error)
			})
	}

	if (visible) {
		show()
	} else {
		setTimeout(show, HIDDEN_LEADER_WAIT_MS)
	}
}

const SYNC_DEBOUNCE_MS = 3000

// Per note, how many pushes without an answer are kept.
const MAX_UNANSWERED = 8

// The sidebar row reads the pushed preview and edited time (its text, sort position and date group), and
// the socket echo of this tab's own push leaves the row alone. Only those two fields: the Note the push
// returns carries the metadata of the pre-push snapshot, which a socket patch may have moved on since.
// Never rolls a row back past a newer edit it already shows.
function patchRowAfterPush(pushed: Note): void {
	const row = notesQueryFind(pushed.uuid)

	if (row === undefined || pushed.editedTimestamp <= row.editedTimestamp) {
		return
	}

	notesQueryUpdate(prev =>
		prev.map(n =>
			n.uuid === pushed.uuid && pushed.editedTimestamp > n.editedTimestamp
				? {
						...n,
						editedTimestamp: pushed.editedTimestamp,
						...(pushed.preview !== undefined ? { preview: pushed.preview } : {})
					}
				: n
		)
	)
}

// Multi-tab transport: a follower forwards edits to the leader and asks it to flush; the leader
// broadcasts authoritative state + a hello on takeover, and a terminal shutdown closes the channel. The
// seam is the shared one chats rides too — only the payload shapes differ; the wiring over a real
// BroadcastChannel lives in outboxCoordinator.ts and tests mock it. Without an attached transport (unit
// tests) every call below is a guarded no-op; the real one skips full-state broadcasts until a peer tab exists.
export type NotesOutboxTransport = OutboxChannelTransport<RemoteEnqueue, InflightContent, NoteFailedState>

// Read the abort flag through a function boundary so an early `if (signal.aborted) return` guard does
// not narrow later `signal.aborted` reads to a literal `false` (the signal is aborted externally by
// cancel(), mid-pass — the later checks are load-bearing, not redundant).
function isAborted(signal: AbortSignal): boolean {
	return signal.aborted
}

// A faithful port of filen-mobile's Sync class: the outbox that guarantees a note edit eventually
// reaches the server even across a window close, a lost connection, or a re-auth — fully fault-tolerant
// and idempotent (every push is a full-content overwrite). This web port adds a durable outbox, replay
// on launch, visibilitychange/reconnect triggers, and leader-owned multi-tab coordination on top of the
// mobile original.
//
// Leader-owned outbox across tabs: exactly one tab (the db-lock leader) runs the push loop and
// owns all disk persistence. A `role` of "leader" is the DEFAULT and its every code path is unchanged
// from the single-tab outbox, so a lone tab (and the whole unit battery, which never attaches a
// transport) behaves byte-identically. A follower tab flips `role` to "follower": its enqueue applies
// optimistically to the local store AND forwards to the leader, its executeNow forwards a flush
// request, and it never touches disk or runs the loop. On leader death the db lock hands leadership to
// a follower, which calls promoteToLeader() and runs the SAME replay-on-launch machinery.
export class Sync {
	// Serializes restore/flush/push so a reconcile write never races a push prune. mutex(1) === mobile.
	private readonly mutex: Semaphore = new Semaphore(1)
	private syncTimeout: ReturnType<typeof createExecutableTimeout> | null = null
	private readonly initPromise: Promise<void>
	private resolveInit!: () => void
	// The outbox never cancels a push in flight (no AbortSignal on the wasm note ops) — this signal
	// only gates the LOOP: it stops new pushes from starting and suppresses any post-abort disk write,
	// so a logout wipe is never resurrected by a late flush.
	private abortController: AbortController = new AbortController()
	// Per-note count of CONSECUTIVE non-network, non-auth SDK rejections. In-memory only (never
	// persisted), reset on any successful push or when the note's inflight is dropped/drained. Bounds
	// how quickly a note's inflight entries get dropped (MAX_NON_RETRYABLE_REJECTIONS) so a one-off
	// transient error never loses the first edit, while a genuine permission rejection still
	// un-wedges the content query after N attempts.
	private readonly nonRetryableRejections: Map<string, number> = new Map<string, number>()
	// LEADER: the notes whose last push failed (on the network, or a rejection still under the drop bound), and
	// the one timer that sends them again (scheduleResend), with how many waits of the backoff it has used.
	private readonly failedNotes: Set<string> = new Set<string>()
	// LEADER: the notes held by the remote-edit dialog that a pass skipped, each with a wait for its release.
	private readonly holdWaits = new Map<string, AbortController>()
	private resendTimer: ReturnType<typeof setTimeout> | null = null
	private resendStep = 0
	// Per note, the hash of the content this tab last pushed. For an answer to the remote-edit dialog
	// (answeredNotes), the cloud still holding it is no newer work to warn about: a "Load theirs" queues
	// their content over a push of the local edits that landed after their save. For any other edit it is:
	// another tab's push is news to a tab that typed on the version before it.
	private readonly lastPushedHashes: Map<string, string> = new Map<string, string>()
	// Notes whose queued edit answers the remote-edit dialog, until it is pushed. A follower keeps its own
	// (and hears the leader's pushes into lastPushedHashes), so a promoted leader still knows them.
	private readonly answeredNotes: Set<string> = new Set<string>()
	// Per note, the last push that landed: its entry's origin, base and stamp, and the hash it landed as. A
	// follower's keystroke typed before it heard the push carries the pushed entry's base; ingested after
	// the prune, it is rebased here as the prune would have (only the same tab's: another tab's entry on
	// that base never saw the push, and its overwrite must still be told).
	private readonly landed = new Map<string, PushedEntry>()
	// Per note, the pushes sent since one last landed, oldest first: any of them may have reached the cloud with
	// its answer lost, and what was typed on it since still carries the base from before it (typedOnPush). A
	// follower keeps what the leader told it. One that buried a newer version leaves telling it to the next push that
	// lands. Dropped with the note's queue.
	private readonly unanswered = new Map<string, UnansweredPush[]>()
	// This tab's id, the origin of every entry it queues: which push is this tab's own, exactly, whatever
	// else it or another tab typed meanwhile, in whichever millisecond. The app's outbox is TAB_ID's.
	private readonly tabId: string
	private releaseTabLock: (() => void) | null = null
	// LEADER: per other tab with entries queued here, a request for that tab's lock, granted when the tab is
	// gone (closed, reloaded): its entries become orphans then, which every tab may show. One per origin,
	// withdrawn once its entries drain.
	private readonly tabWaits = new Map<string, AbortController>()

	// Multi-tab state. `role` defaults to "leader" so a lone tab and every unit test are the unchanged
	// single-tab path. `transport` is null until the coordinator wires a channel (single-tab: stays null,
	// every broadcast/forward below is a no-op). `unacked` is FOLLOWER-only: the edits this tab has
	// applied optimistically + forwarded but the leader has not yet confirmed via a state broadcast —
	// they win the follower's merge (so the optimistic edit is never lost) and are re-sent on takeover.
	private role: OutboxRole = "leader"
	private transport: NotesOutboxTransport | null = null
	private unacked: InflightContent = {}
	// flushToDisk's single write in flight, and the one follow-up write the flushes asked for meanwhile share.
	private writingOutbox = false
	private queuedWrite: {
		content: InflightContent
		signal: AbortSignal
		result: Promise<boolean>
		resolve: (success: boolean) => void
	} | null = null

	public constructor(tabId: string = crypto.randomUUID()) {
		this.tabId = tabId
		this.initPromise = new Promise(resolve => {
			this.resolveInit = resolve
		})
	}

	// The coordinator reads this to route incoming channel messages by CURRENT role (role flips live on
	// promotion), so a single dispatcher stays correct across a takeover.
	public get outboxRole(): OutboxRole {
		return this.role
	}

	// Wire the multi-tab transport (coordinator only). Idempotent-friendly: a single-tab install never
	// calls this, leaving every forward/broadcast a guarded no-op.
	public attachTransport(transport: NotesOutboxTransport): void {
		this.transport = transport
	}

	// Replay-on-launch. Mounted once in the authed shell (SyncHost), never per route. Resolves the role
	// back to "leader" and re-arms a fresh signal: a terminal cancel() deliberately leaves the signal
	// aborted, so re-entering the shell without a reload must re-arm here or the loop stays gated.
	public start(): void {
		this.role = "leader"
		this.abortController = new AbortController()
		this.holdTabLock()

		void this.restoreFromDisk()
	}

	// TERMINAL shutdown — wired into the logout path BEFORE the local wipe. Flip out of leader so no
	// forwarded edit is ingested, cancel the armed debounce, abort the loop, and close the cross-tab
	// channel so no late peer message reaches a tearing-down tab. Deliberately NO fresh controller: the
	// signal must STAY aborted so a straggler flush can never re-write the queue after kv-clear lands.
	public cancel(): void {
		this.role = "shutdown"
		this.syncTimeout?.cancel()
		this.syncTimeout = null
		this.abortController.abort()
		this.transport?.close()
		this.releaseTabLock?.()
		this.releaseTabLock = null
		this.watchOrigins(new Set())
		// The store no longer reflects any account's outbox — an editor still mounted through the teardown
		// must hold its loading state rather than seed from a wiped store, and no note is being edited
		// any more (a session surviving the wipe would gate the next account's content query).
		setOutboxHydrated(false)
		clearEditingSessions()
		forgetNotePushes()
		forgetTabEditors()
		releaseAllNoteHolds()
		this.lastPushedHashes.clear()
		this.answeredNotes.clear()
		this.landed.clear()
		this.unanswered.clear()
		this.unacked = {}
		this.pauseResend()
		this.failedNotes.clear()
		this.resendStep = 0
		setFailedNotes([])

		for (const wait of this.holdWaits.values()) {
			wait.abort()
		}

		this.holdWaits.clear()
	}

	// Drop a note's consecutive-rejection strike count. For the editor's use when it clears a
	// note's inflight OUTSIDE a push pass (a remote-edit reload / history restore) — those paths never
	// kick a pass, so the start-of-pass cleanup below would otherwise carry a stale count into the
	// next editing session and drop a fresh edit after a single failure.
	public clearRejections(noteUuid: string): void {
		this.nonRetryableRejections.delete(noteUuid)
	}

	// Drop a note's entire outbox entry OUTSIDE a push pass — the realtime remote-edit "reload" action
	// (the editor discards its unsynced local content to take the server's version). Dropping the entry
	// re-enables the note's content query (enabled: !inflight), so its remount key can advance and the
	// editor reseeds with fresh server content. The caller pairs this with clearRejections + flushToDisk
	// so the discard is durable and the next session starts with a clean strike count. Functional update:
	// a no-op when the note has no entry.
	public dropEntry(noteUuid: string): void {
		// A follower's store only mirrors the leader's queue: the leader must drop it, or it pushes it.
		if (this.role === "follower") {
			this.unacked = withoutKey(this.unacked, noteUuid)
			this.transport?.sendDrop?.(noteUuid)
		}

		this.unanswered.delete(noteUuid)
		useNotesInflightStore.getState().setInflightContent(prev => withoutKey(prev, noteUuid))

		if (this.role === "leader" && this.failedNotes.delete(noteUuid)) {
			this.publishFailed()
		}
	}

	// LEADER: a follower dropped the note's queued edits (a history restore, a reload of theirs there).
	public ingestDrop(noteUuid: string): void {
		if (this.role !== "leader" || isAborted(this.abortController.signal)) {
			return
		}

		this.dropEntry(noteUuid)
		void this.flushToDisk(useNotesInflightStore.getState().inflightContent).then(() => {
			this.broadcastState()
		})
	}

	// Marks the entries whose tab is gone (an earlier page load, a closed leader, an older build's with no
	// origin) as orphans, which any tab may show and continue. Read once per restore, before the editors'
	// hydration gate opens.
	private async orphanMarker(): Promise<(content: InflightContent) => InflightContent> {
		const snapshot = await run(async () => navigator.locks.query())
		const live = new Set((snapshot.success ? (snapshot.data.held ?? []) : []).map(lock => lock.name))
		const gone = (entry: InflightEntry): boolean =>
			entry.orphan !== true &&
			entry.origin !== this.tabId &&
			(entry.origin === undefined || !live.has(`${TAB_LOCK_PREFIX}${entry.origin}`))

		return content => {
			if (!Object.values(content).some(entries => entries.some(gone))) {
				return content
			}

			return Object.fromEntries(
				Object.entries(content).map(([noteUuid, entries]) => [
					noteUuid,
					entries.map(entry => (gone(entry) ? { ...entry, orphan: true as const } : entry))
				])
			)
		}
	}

	// LEADER: waits on the lock of every other live tab with entries queued here (`origins`, all of them
	// when omitted), and withdraws the waits of tabs with none left.
	private watchOrigins(origins?: Set<string>): void {
		const queued =
			origins ??
			new Set(
				Object.values(useNotesInflightStore.getState().inflightContent).flatMap(entries =>
					entries.flatMap(entry =>
						entry.origin !== undefined && entry.origin !== this.tabId && entry.orphan !== true ? [entry.origin] : []
					)
				)
			)

		for (const [origin, wait] of this.tabWaits) {
			if (!queued.has(origin)) {
				wait.abort()
				this.tabWaits.delete(origin)
			}
		}

		if (this.role !== "leader") {
			return
		}

		for (const origin of queued) {
			if (this.tabWaits.has(origin)) {
				continue
			}

			const wait = new AbortController()

			this.tabWaits.set(origin, wait)
			navigator.locks
				.request(`${TAB_LOCK_PREFIX}${origin}`, { signal: wait.signal }, () => {
					this.tabWaits.delete(origin)
					this.orphanOrigin(origin)
				})
				.catch(() => undefined)
		}
	}

	// LEADER: the tab `origin` is gone. Its entries become orphans, told to every tab.
	private orphanOrigin(origin: string): void {
		if (this.role !== "leader" || isAborted(this.abortController.signal)) {
			return
		}

		useNotesInflightStore
			.getState()
			.setInflightContent(prev =>
				Object.fromEntries(
					Object.entries(prev).map(([noteUuid, entries]) => [
						noteUuid,
						entries.map(entry =>
							entry.origin === origin && entry.orphan !== true ? { ...entry, orphan: true as const } : entry
						)
					])
				)
			)

		void this.flushToDisk(useNotesInflightStore.getState().inflightContent).then(() => {
			this.broadcastState()
		})
	}

	private holdTabLock(): void {
		if (this.releaseTabLock !== null) {
			return
		}

		const held = new Promise<void>(resolve => {
			this.releaseTabLock = resolve
		})

		void navigator.locks.request(`${TAB_LOCK_PREFIX}${this.tabId}`, () => held)
	}

	// Edit intake. Writes the outbox entry AND persists the WHOLE outbox to disk IMMEDIATELY, before
	// arming the debounce — the immediate-persist is THE survives-window-close guarantee (if the tab
	// dies during the 3s debounce, the edit is already durable and replays on next launch). Returns
	// the persist result so the editor can surface a failed disk write (an edit that survives in
	// memory only). `sessionBaseHash` is the hash of the editor's mount seed for a FRESH session;
	// omitting it takes the legacy no-conflict-check grace (see buildInflightEntries).
	public enqueue(note: Note, content: string, sessionBaseHash?: string | null): Promise<boolean> {
		return this.enqueueEdit(note, content, sessionBaseHash ?? null, false)
	}

	// The remote-edit dialog's answer: `content` over their version (hashed `theirsHash`), the user's choice,
	// so the push warns of no overwrite of this browser's own earlier push either.
	public enqueueAnswer(note: Note, content: string, theirsHash: string | null): Promise<boolean> {
		return this.enqueueEdit(note, content, theirsHash, true)
	}

	private enqueueEdit(note: Note, content: string, sessionBaseHash: string | null, answer: boolean): Promise<boolean> {
		if (this.role === "follower") {
			return this.followerEnqueue(note, content, sessionBaseHash, answer)
		}

		if (answer) {
			this.answeredNotes.add(note.uuid)
		}

		const entries = this.buildOwnEntries(note, content, sessionBaseHash)

		useNotesInflightStore.getState().setInflightContent(prev => ({
			...prev,
			[note.uuid]: entries
		}))

		// Persist FIRST (durability), then arm the debounce.
		const flushed = this.flushToDisk(useNotesInflightStore.getState().inflightContent)

		// Broadcast to followers only AFTER the persist lands (single-tab: no-op) — a follower must
		// never treat an edit as confirmed before it is durable on the leader's disk (bounds the loss
		// window on a leader crash to "forwarded but not yet persisted", which the follower still holds).
		void flushed.then(() => {
			this.broadcastState()
		})

		this.syncDebounced()

		return flushed
	}

	// FOLLOWER enqueue: apply the edit to THIS tab's store optimistically (UI gating must not wait a
	// round trip), track it as unacked, and forward the newest entry to the leader. No disk write and no
	// debounce here — the leader owns both. Returns true: the optimistic apply cannot fail locally, and
	// durability is the leader's immediate-persist (a lost forward is re-sent on the next takeover).
	private followerEnqueue(note: Note, content: string, sessionBaseHash: string | null, answer: boolean): Promise<boolean> {
		const entries = this.buildOwnEntries(note, content, sessionBaseHash)

		useNotesInflightStore.getState().setInflightContent(prev => ({
			...prev,
			[note.uuid]: entries
		}))

		this.unacked = {
			...this.unacked,
			[note.uuid]: entries
		}

		if (answer) {
			this.answeredNotes.add(note.uuid)
		}

		const latest = newestEntry(entries)

		if (latest !== undefined) {
			this.transport?.sendEnqueue(this.toRemoteEnqueue(latest))
		}

		return Promise.resolve(true)
	}

	// The note's entries after a keystroke of this tab's, the new one tagged with this tab's id.
	private buildOwnEntries(note: Note, content: string, sessionBaseHash: string | null): InflightEntry[] {
		const entries: InflightEntry[] = buildInflightEntries({
			previous: useNotesInflightStore.getState().inflightContent[note.uuid],
			note,
			content,
			now: Date.now(),
			sessionBaseHash
		})
		const own = newestEntry(entries)
		const previous = newestEntry(useNotesInflightStore.getState().inflightContent[note.uuid])
		// Typed on this tab's own previous entry, or on the orphan draft its editor showed: it carries that
		// entry's base, and every later keystroke the draft's origin.
		const continues = previous !== undefined && (previous.origin === this.tabId || tabEditorAdopts(note.uuid, previous.content))
		// Typed over another tab's draft this tab never showed: it replaces that draft, so it is based on it
		// (not on that draft's own base, as buildInflightEntries carries). Its push then warns unless the
		// cloud already holds the draft: the text it discards is told, never lost unseen.
		const tag: Pick<InflightEntry, "origin" | "carriedFrom" | "baseContentHash"> = continues
			? {
					origin: this.tabId,
					carriedFrom: (previous.origin === this.tabId ? previous.carriedFrom : undefined) ?? previous.origin ?? ""
				}
			: previous !== undefined
				? { origin: this.tabId, baseContentHash: hashNoteContent(previous.content) }
				: { origin: this.tabId }

		return entries.map(entry => (entry === own ? { ...entry, ...tag } : entry))
	}

	// exactOptionalPropertyTypes: omit the optional keys entirely when unset.
	private toRemoteEnqueue(entry: InflightEntry): RemoteEnqueue {
		const msg: RemoteEnqueue = { note: entry.note, content: entry.content, timestamp: entry.timestamp }

		if (entry.baseContentHash !== undefined) {
			msg.baseContentHash = entry.baseContentHash
		}

		if (entry.origin !== undefined) {
			msg.origin = entry.origin
		}

		if (entry.carriedFrom !== undefined) {
			msg.carriedFrom = entry.carriedFrom
		}

		if (this.answeredNotes.has(entry.note.uuid)) {
			msg.answer = true
		}

		return msg
	}

	// ANY ROLE: the leader announced a push of `hash` for the note, from the entry `detail.stamp` of the tab
	// `detail.origin`. Kept as this note's last push, and told to this tab's editor when the entry was this
	// tab's own, or the orphan draft it showed.
	public heardPush(noteUuid: string, hash: string, detail: PushDetail = {}): void {
		this.lastPushedHashes.set(noteUuid, hash)

		if (detail.stamp !== undefined) {
			this.recordUnanswered(noteUuid, hash, detail.stamp, detail)
		}

		if (detail.stamp !== undefined && (detail.origin === this.tabId || tabEditorAdopts(noteUuid, undefined, hash))) {
			tabEditorPushed(noteUuid, hash, detail.stamp)
		}
	}

	// ANY ROLE: the cloud holds `hash` for the note, pushed (or found there) by the leader from the entry
	// `detail.stamp` of the tab `detail.origin`. When that tab is this one, or this tab's editor showed that
	// entry as an orphan draft: its text is synced, echo or not, its content cache follows it (no editor
	// needed, no read: this tab has the text), its entries typed on top of it build on it (the leader's prune
	// rebased its copies the same way), and an overwrite it made is told here.
	public heardLanded(noteUuid: string, hash: string, detail: PushDetail): void {
		this.lastPushedHashes.set(noteUuid, hash)
		this.unanswered.delete(noteUuid)

		const stamp = detail.stamp

		if (
			stamp === undefined ||
			(detail.origin !== this.tabId && !tabEditorHasPush(noteUuid, stamp) && !tabEditorAdopts(noteUuid, undefined, hash))
		) {
			return
		}

		const origin = detail.origin ?? ""
		const isPushed = (entry: InflightEntry): boolean => (entry.origin ?? "") === origin && entry.timestamp === stamp
		const pushed = this.unacked[noteUuid]?.find(isPushed) ?? useNotesInflightStore.getState().inflightContent[noteUuid]?.find(isPushed)

		if (pushed !== undefined) {
			followContent(noteUuid, pushed.content)
		}

		tabEditorLanded(noteUuid, hash, stamp, pushed?.content)

		// The landed entry itself, too: a keystroke typed after this, before the leader's pruned state
		// arrives, carries its base, and a leader promoted meanwhile pushes it as it stands.
		const rebase = (entries: InflightEntry[] | undefined): InflightEntry[] | undefined =>
			entries?.map(entry =>
				isPushed(entry) || (entry.timestamp > stamp && continuesEntryOf(entry, origin))
					? { ...entry, baseContentHash: hash }
					: entry
			)
		const unacked = rebase(this.unacked[noteUuid])

		if (unacked !== undefined) {
			this.unacked = { ...this.unacked, [noteUuid]: unacked }
		}

		useNotesInflightStore.getState().setInflightContent(prev => {
			const entries = rebase(prev[noteUuid])

			return entries === undefined ? prev : { ...prev, [noteUuid]: entries }
		})

		if (detail.overwrote === true) {
			const note = notesQueryFind(noteUuid) ?? pushed?.note

			toast(
				i18n.t("notes:noteOverwroteNewerRemoteChanges", {
					name: note === undefined ? i18n.t("notes:noteUntitled") : noteName(note)
				})
			)
		}
	}

	// Whether `entry` was typed on a push hashed `hash` that was never answered: the cloud holding that is no
	// news to it.
	public typedOnPush(noteUuid: string, entry: InflightEntry, hash: string): boolean {
		return this.unanswered.get(noteUuid)?.some(pushed => pushed.to === hash && typedOnPushed(entry, pushed)) === true
	}

	// Once per entry, however often it is sent. One queued without a base is pushed unchecked, and so is what is
	// typed on it.
	private recordUnanswered(noteUuid: string, hash: string, stamp: number, { origin, base, overwrote }: PushDetail): void {
		const sent = this.unanswered.get(noteUuid) ?? []
		const known = sent.find(pushed => pushed.upTo === stamp && pushed.origin === origin)
		const buried = overwrote === true

		if (known !== undefined) {
			// Sent again over a version that came since.
			known.buried ||= buried
		} else if (base !== undefined) {
			this.unanswered.set(noteUuid, [...sent, { origin, from: base, to: hash, upTo: stamp, buried }].slice(-MAX_UNANSWERED))
		}
	}

	private recordLanded(noteUuid: string, landed: InflightEntry, hash: string): void {
		this.unanswered.delete(noteUuid)

		if (landed.baseContentHash !== undefined) {
			this.landed.set(noteUuid, {
				origin: landed.origin,
				from: landed.baseContentHash,
				to: hash,
				upTo: landed.timestamp
			})
		}
	}

	// LEADER: applies the restore's cloud reads to the queue. A restored entry the cloud already holds has
	// landed (its push reached the server, the disk never heard): it is dropped like a pushed one, and the
	// editors and entries that build on it follow. Tells whether the queue changed.
	private settleRestored(
		fromDisk: InflightContent,
		cloudNoteUuids: ReadonlySet<string>,
		cloudContentByUuid: ReadonlyMap<string, string>
	): boolean {
		const landed = new Map<string, { entry: InflightEntry; hash: string }>()

		for (const [noteUuid, content] of cloudContentByUuid) {
			const entry = newestEntry(fromDisk[noteUuid]?.filter(restored => restored.content === content) ?? [])

			if (entry === undefined) {
				continue
			}

			const hash = hashNoteContent(content)
			const buffer = tabEditorBuffer(noteUuid)

			landed.set(noteUuid, { entry, hash })
			this.recordLanded(noteUuid, entry, hash)

			// Before the queue drops the entry, which re-enables the content query. An editor showing another
			// text does not build on this one.
			if (buffer === content || tabEditorAdopts(noteUuid, content)) {
				tabEditorSynced(noteUuid, content, hash)
				writeContentKeepingRemountKey(noteUuid, content)
			} else if (buffer === undefined) {
				invalidateCached(noteContentQueryKey(noteUuid))
			}

			const detail: PushDetail = { stamp: entry.timestamp, landed: true }

			if (entry.origin !== undefined) {
				detail.origin = entry.origin
			}

			this.transport?.broadcastPushed(noteUuid, hash, detail)
		}

		const before = useNotesInflightStore.getState().inflightContent

		// Applied as a functional update so any edit made during the reads is preserved.
		useNotesInflightStore.getState().setInflightContent(prev => {
			const settled: InflightContent = reconcileNoteOutboxAgainstCloud(
				prev,
				Object.keys(fromDisk),
				cloudNoteUuids,
				cloudContentByUuid
			)

			for (const [noteUuid, { entry, hash }] of landed) {
				const remaining = pruneAndRebaseNoteOutboxAfterPush(settled[noteUuid], entry.timestamp, hash, survivor =>
					continuesEntryOf(survivor, entry.origin)
				)

				if (remaining !== undefined) {
					settled[noteUuid] = remaining
				}
			}

			return settled
		})

		const after = useNotesInflightStore.getState().inflightContent

		return landed.size > 0 || Object.keys(fromDisk).some(noteUuid => after[noteUuid]?.length !== before[noteUuid]?.length)
	}

	// LEADER: ingest an edit a follower forwarded. Merge it by its (follower-local) timestamp —
	// last-enqueue-wins per note, reusing mergeInflight — then persist and arm the debounce exactly like
	// a local enqueue, and broadcast the new authoritative state once it is durable. Two tabs editing the
	// same note collapse to the newest timestamp here; content is never merged (out of scope).
	public ingestRemoteEnqueue(msg: RemoteEnqueue): void {
		if (this.role !== "leader") {
			return
		}

		// A terminal shutdown aborts the loop then wipes kv; ingesting after that would re-queue and
		// re-persist an edit onto a wiping tab. Never ingest once aborted.
		if (isAborted(this.abortController.signal)) {
			return
		}

		if (msg.answer === true) {
			this.answeredNotes.add(msg.note.uuid)
		}

		const landed = this.landed.get(msg.note.uuid)
		const rebased = landed !== undefined && typedOnPushed(msg, landed) ? { ...msg, baseContentHash: landed.to } : msg

		useNotesInflightStore.getState().setInflightContent(prev => mergeInflight(prev, remoteEnqueueToPatch(rebased)))

		void this.flushToDisk(useNotesInflightStore.getState().inflightContent).then(() => {
			this.broadcastState()
		})

		this.syncDebounced()
	}

	// FOLLOWER: reconcile against the leader's authoritative state broadcast. Drops unacked entries the
	// leader has confirmed, keeps the ones it has not (they win the merge), and replaces the store with
	// the reconciled view so a leader-side drain (push landed) clears this tab's spinner too.
	public applyLeaderState(state: InflightContent): void {
		if (this.role !== "follower") {
			return
		}

		const reconciled = reconcileFollower(state, this.unacked)

		this.unacked = reconciled.unacked
		useNotesInflightStore.getState().setInflightContent(() => reconciled.store)

		for (const noteUuid of [...this.unanswered.keys()]) {
			if ((reconciled.store[noteUuid] ?? []).length === 0) {
				this.unanswered.delete(noteUuid)
			}
		}

		// A drained note's answer went out with it.
		for (const noteUuid of [...this.answeredNotes]) {
			if ((reconciled.store[noteUuid] ?? []).length === 0) {
				this.answeredNotes.delete(noteUuid)
			}
		}

		// A follower owns no disk: the leader's first broadcast IS its hydration, and any content read a
		// note in that state has in flight would land on top of the edit it just learned about.
		this.markHydrated(Object.keys(reconciled.store))
	}

	// FOLLOWER: on a new leader announcing itself, re-forward every still-unacked edit so an edit that
	// was in flight to (or lost by) the dead leader reaches the new one. Idempotent by timestamp.
	public resendUnacked(): void {
		if (this.role !== "follower") {
			return
		}

		for (const entries of Object.values(this.unacked)) {
			const latest = newestEntry(entries)

			if (latest !== undefined) {
				this.transport?.sendEnqueue(this.toRemoteEnqueue(latest))
			}
		}
	}

	// Broadcast the leader's current authoritative outbox to followers (no-op unless leader with a
	// transport). Called after every durable state change and on a follower's state request.
	public broadcastState(): void {
		if (this.role !== "leader") {
			return
		}

		// Every durable change of the leader's queue passes here: keep one wait per other tab queued.
		this.watchOrigins()

		this.transport?.broadcastState(useNotesInflightStore.getState().inflightContent)

		// A follower that just asked for state learns the failed pushes too; nothing to tell while none failed.
		if (this.failedNotes.size > 0) {
			this.transport?.broadcastFailed?.({ failed: [...this.failedNotes], gaveUp: [], claim: "" })
		}
	}

	// FOLLOWER: the leader's failed pushes, shown in this tab's header too, and the edits it gave up on, told here.
	public applyLeaderFailed(payload: unknown): void {
		if (this.role !== "follower") {
			return
		}

		const state = decodeOutboxPayload(payload, noteFailedStateSchema, "failed pushes")

		if (state === null) {
			return
		}

		setFailedNotes(state.failed)

		for (const noteUuid of state.gaveUp) {
			toastGaveUp({ claim: state.claim, noteUuid, leader: false, wanted: () => !isAborted(this.abortController.signal) })
		}
	}

	// LEADER: the failed pushes into this tab's store, and to the other tabs when they changed or `gaveUp` has
	// news.
	private publishFailed(gaveUp: string[] = [], claim = ""): void {
		const failed = [...this.failedNotes]
		const before = useNotesInflightStore.getState().failedNotes

		setFailedNotes(failed)

		if (gaveUp.length > 0 || before !== useNotesInflightStore.getState().failedNotes) {
			this.transport?.broadcastFailed?.({ failed, gaveUp, claim: gaveUp.length > 0 ? claim : "" })
		}
	}

	// Follower start: adopt the follower role and ask the leader for its current state so a note another
	// tab already has pending shows its inflight (editor gate, spinner) here too. Never touches disk and
	// never runs the loop — the leader owns both.
	public startAsFollower(): void {
		this.role = "follower"
		this.holdTabLock()

		if (this.transport === null) {
			// No channel attached: nobody can ever answer, so this tab is as hydrated as it will get —
			// never leave the editor waiting on a broadcast that cannot arrive.
			this.markHydrated([])

			return
		}

		this.transport.requestState()
	}

	// Promotion (this follower just won the db lock after the leader died). Flip to leader, announce so
	// any OTHER followers re-send their unacked, then run the EXISTING replay-on-launch machinery: our
	// optimistic edits already live in the store, and restoreFromDisk merges them with whatever the dead
	// leader persisted (mergeInflight), reconciles against the cloud, and pushes. restoreFromDisk only
	// kicks a push when DISK had content, so force one when the store holds carried-over optimistic work.
	public promoteToLeader(): void {
		this.role = "leader"
		// Our optimistic edits are authoritative now (they live in the store); clear the follower ledger.
		this.unacked = {}
		this.transport?.broadcastLeaderHello()

		void run(async () => {
			await this.restoreFromDisk()

			if (Object.keys(useNotesInflightStore.getState().inflightContent).length > 0) {
				this.executeNow()
			}

			// The mirror of the dead leader's failed pushes: this leader has tried none of them yet.
			this.publishFailed()
			this.broadcastState()
		})
	}

	// Durable outbox via the kv adapter. Reports persistence failure as `false` instead
	// of throwing (it never throws). Sync-internal callers ignore the return (the next pass
	// re-flushes); the enqueue call site surfaces a `false`.
	public async flushToDisk(inflightContent: InflightContent): Promise<boolean> {
		// Defense-in-depth at the disk boundary: the callers' own abort guards are the first line, this
		// refuses to persist at all once a terminal shutdown has landed. Captured before any await: a
		// shutdown plus a fresh start() while init is pending must not hand this snapshot the new session.
		const signal = this.abortController.signal

		if (isAborted(signal)) {
			return false
		}

		// Only the leader owns the durable outbox; a follower's store is a mirror, nothing of it to keep.
		if (this.role === "follower") {
			return true
		}

		await this.initPromise

		if (isAborted(signal)) {
			return false
		}

		return this.writeOutbox(inflightContent, signal)
	}

	// One outbox write at a time. Every write is a full overwrite, so the flushes asked for while one runs
	// share ONE follow-up write of the newest snapshot, and all resolve with its result: a burst of
	// keystrokes costs two writes, not one per keystroke, and each caller still resolves only once its
	// snapshot (or a newer one) is on disk.
	private writeOutbox(inflightContent: InflightContent, signal: AbortSignal): Promise<boolean> {
		if (this.queuedWrite !== null) {
			this.queuedWrite.content = inflightContent
			this.queuedWrite.signal = signal

			return this.queuedWrite.result
		}

		if (!this.writingOutbox) {
			return this.runOutboxWrite(inflightContent, signal)
		}

		const { promise: result, resolve } = Promise.withResolvers<boolean>()

		this.queuedWrite = { content: inflightContent, signal, result, resolve }

		return result
	}

	// `signal`: the session the snapshot belongs to, so a write queued across a shutdown and a fresh start()
	// still sees that shutdown.
	private async runOutboxWrite(inflightContent: InflightContent, signal: AbortSignal): Promise<boolean> {
		this.writingOutbox = true

		try {
			// A write queued behind one in flight may start after a terminal shutdown: never after the wipe.
			if (isAborted(signal)) {
				return false
			}

			const empty = Object.keys(inflightContent).length === 0

			// Nor after the wipe of another tab's sign-out, which aborts nothing here.
			if (!empty && signOutWritesHeld()) {
				return false
			}

			const result = await run(async () => {
				if (empty) {
					await kvDelete(INFLIGHT_NOTE_CONTENT_KV_KEY)

					return
				}

				await kvSetJson(INFLIGHT_NOTE_CONTENT_KV_KEY, inflightContent)
			})

			if (!result.success) {
				log.error("notes-sync", "flushToDisk failed; in-flight edit not persisted", result.error)
			}

			return result.success
		} finally {
			this.writingOutbox = false

			const next = this.queuedWrite

			if (next !== null) {
				this.queuedWrite = null
				void this.runOutboxWrite(next.content, next.signal).then(next.resolve)
			}
		}
	}

	// The hydration edge the editor waits on: the store now reflects this tab's authoritative pending
	// work, so a seed taken from it is truthful. Any content read still in flight for one of these notes
	// was issued while the store looked clean — it would land on top of the restored draft and remount
	// the editor onto server content, so it is cancelled here (notesQueryUpdate's cancel-before-patch
	// discipline). A note with no cached content simply refetches once its outbox entry drains. Only the
	// FIRST hydration can have raced such a read (from then on the store itself keeps the query
	// disabled), so later calls — the leader's own tail, a follower's every subsequent broadcast — only
	// re-assert the flag.
	private markHydrated(pendingNoteUuids: string[]): void {
		if (!useNotesInflightStore.getState().outboxHydrated) {
			for (const noteUuid of pendingNoteUuids) {
				cancelCached(noteContentQueryKey(noteUuid))
			}
		}

		setOutboxHydrated(true)
	}

	// The ONLY disk→store bridge, so it MUST hydrate the store even with no network.
	// (1) hydrate UNCONDITIONALLY via a functional merge before any network call — an offline boot
	// must not strand persisted edits. (2) reconcile against the cloud best-effort only when online;
	// a failure there must NOT undo the hydration. Then kick sync() if the STORE still holds pending
	// work (driven by the store, never the fetch result, so offline-restored inflight is queued for
	// the reconnect trigger).
	private async restoreFromDisk(): Promise<void> {
		// The session this restore belongs to: it may end, and a new one start, during the reads below.
		const signal = this.abortController.signal
		const result = await run(async defer => {
			await this.mutex.acquire()

			defer(() => {
				this.mutex.release()
			})

			const read = await kvGetJson(INFLIGHT_NOTE_CONTENT_KV_KEY, inflightContentSchema)
			const orphan = await this.orphanMarker()

			// A promoted leader's store holds the closed leader's entries too.
			useNotesInflightStore.getState().setInflightContent(prev => orphan(prev))

			if (!read || Object.keys(read).length === 0) {
				return null
			}

			const fromDisk = orphan(read)

			// (1) Hydrate before any network call, merging into the current store.
			useNotesInflightStore.getState().setInflightContent(prev => mergeInflight(prev, fromDisk))
			// The store is truthful now — release the editor's gate BEFORE the (network) reconcile below,
			// which must never hold an editor's first paint hostage.
			this.markHydrated(Object.keys(fromDisk))
			// The store holds everything the disk does, so writes need not wait for the reconcile either (pushes
			// do, on the mutex). A flush already waiting holds a snapshot from before the merge: the merged store
			// is written right behind it. Never awaited: this must not hold the reconcile up.
			this.resolveInit()
			void this.flushToDisk(useNotesInflightStore.getState().inflightContent)

			// (2) Reconcile only when online.
			if (!onlineManager.isOnline()) {
				return { settled: false }
			}

			const reconcile = await run(async () => {
				// A read of its own, never through the list query: an entry is dropped as orphaned when its note
				// is missing here, and the query can answer with an older list (a persisted row restored in
				// place of a read, or the data a socket patch's cancel reverts to).
				const cloudNotes = await fetchNotes()
				const cloudByUuid = new Map<string, Note>()

				for (const note of cloudNotes) {
					cloudByUuid.set(note.uuid, note)
				}

				// Drop a disk-seeded entry already synced with the cloud or orphaned (note gone) — see
				// notesOutboxReconcile.ts for the full rule. The web list query carries no content, so cloud
				// content is fetched per inflight note, all at once (the SDK schedules them).
				const cloudContentByUuid = new Map<string, string>()

				await Promise.all(
					Object.keys(fromDisk).map(async noteUuid => {
						const cloudNote = cloudByUuid.get(noteUuid)

						if (!cloudNote) {
							return
						}

						const cloudContent = await readNoteContent(cloudNote)

						if (cloudContent.status === "ok") {
							cloudContentByUuid.set(noteUuid, cloudContent.content)
						}
					})
				)

				return !isAborted(signal) && this.settleRestored(fromDisk, new Set(cloudByUuid.keys()), cloudContentByUuid)
			})

			if (!reconcile.success) {
				log.warn("notes-sync", "cloud reconcile after restore failed; stale inflight entries may persist", reconcile.error)
			}

			return { settled: reconcile.success && reconcile.data }
		})

		if (!result.success) {
			log.error("notes-sync", "restoreFromDisk failed; unsaved edits from previous session may be lost", result.error)
		}

		// Covers the paths the hydrate above never reached: an empty disk, and a failed read — neither
		// leaves pending work to protect, and neither may hold the editor's gate closed.
		this.markHydrated([])
		this.resolveInit()

		// What the reconcile dropped leaves the disk too, or a later start would push it over whatever the
		// cloud holds by then. An empty queue starts no pass that would write it.
		if (result.data?.settled === true && !isAborted(signal)) {
			await this.flushToDisk(useNotesInflightStore.getState().inflightContent)
		}

		// Publish the restored/reconciled outbox so any follower already present reflects it (no-op
		// single-tab). A follower that joins later drives its own catch-up via requestState().
		this.broadcastState()

		// Kick sync() only when disk had content AND the store still holds pending work. sync() itself
		// gates on isOnline(), so calling it offline is a safe no-op that leaves the queue for reconnect.
		if (result.data && Object.keys(useNotesInflightStore.getState().inflightContent).length > 0) {
			void this.sync()
		}
	}

	private async sync(): Promise<void> {
		if (!onlineManager.isOnline()) {
			return
		}

		const signal = this.abortController.signal

		const result = await run(async defer => {
			await Promise.all([this.mutex.acquire(), this.initPromise])

			defer(() => {
				this.mutex.release()
			})

			const inflightContent = useNotesInflightStore.getState().inflightContent

			if (Object.keys(inflightContent).length === 0) {
				this.nonRetryableRejections.clear()

				return
			}

			// Drop stale rejection counters for notes whose inflight is gone, so a fresh edit on a
			// previously-rejected note never inherits a stale count and loses part of its retry budget.
			for (const trackedUuid of this.nonRetryableRejections.keys()) {
				const entries = inflightContent[trackedUuid]

				if (!entries || entries.length === 0) {
					this.nonRetryableRejections.delete(trackedUuid)
				}
			}

			// One overwrite toast per note per pass (belt-and-braces: each note is pushed at most once).
			const toastedConflicts = new Set<string>()
			// Notes whose remote-edit dialog is open in some tab keep their entries until it is answered.
			const held = await heldNotes()

			for (const noteUuid of held) {
				if ((inflightContent[noteUuid] ?? []).length > 0) {
					this.resumeWhenReleased(noteUuid)
				}
			}

			// Given up on in this pass, told to the other tabs once it ends.
			const gaveUp: string[] = []
			const claim = crypto.randomUUID()

			const results = await Promise.allSettled(
				Object.entries(inflightContent).map(async ([noteUuid, contents]) => {
					if (isAborted(signal)) {
						return
					}

					if (contents.length === 0 || held.has(noteUuid)) {
						return
					}

					const mostRecentContent = newestEntry(contents)

					if (!mostRecentContent) {
						return
					}

					// Resolve the LIVE note from the list cache so metadata that arrived via socket/
					// refetch (type, participants, encryption key) between the edit-time snapshot and
					// this flush is reflected in the push. Fall back to the snapshot if the note has
					// left the cache (concurrently deleted).
					const liveNote = notesQueryFind(noteUuid) ?? mostRecentContent.note

					// Capture the LOCAL author-time of the entry we are about to push BEFORE the await.
					// The prune below removes exactly what we sent (and strictly-older entries) by this
					// local clock — never the server's editedTimestamp, which would silently discard
					// every keystroke typed during the in-flight round trip.
					const syncedUpTo = mostRecentContent.timestamp
					const own = mostRecentContent.origin === this.tabId || tabEditorAdopts(noteUuid, mostRecentContent.content)

					// Conflict DETECTION, never prevention — local edits always win and the push is
					// unconditional. When the entry carries its session base hash, peek at the note's
					// current cloud content: if the cloud moved past our base AND past what we are about
					// to write, this push buries newer remote work and the user hears about it once.
					// Entries without a base hash push unchecked (legacy grace); a failed or undecryptable
					// peek also pushes unchecked (availability beats the toast), but for what an unanswered push
					// of this queue buried: landed or not, that version is gone once this one lands.
					const buried = this.unanswered.get(noteUuid)?.filter(sent => sent.buried) ?? []
					let overwritesNewerRemoteContent = buried.length > 0 && !this.answeredNotes.has(noteUuid)
					// The peek found the content already in the cloud: nothing to send.
					let alreadyInCloud = false

					if (mostRecentContent.baseContentHash !== undefined) {
						const peek = await run(async () => readNoteContent(liveNote))

						if (peek.success && peek.data.status === "ok") {
							const remote = peek.data.content
							const remoteHash = hashNoteContent(remote)

							alreadyInCloud = remote === mostRecentContent.content
							overwritesNewerRemoteContent =
								buried.some(sent => sent.to === remoteHash) ||
								(!alreadyInCloud &&
									remoteHash !== mostRecentContent.baseContentHash &&
									!this.typedOnPush(noteUuid, mostRecentContent, remoteHash) &&
									!(this.answeredNotes.has(noteUuid) && remoteHash === this.lastPushedHashes.get(noteUuid)))
						} else {
							log.warn(
								"notes-sync",
								"conflict-detection peek unavailable; pushing without overwrite check",
								noteUuid,
								peek.success ? "undecryptable" : peek.error
							)
						}
					}

					// Recorded before the push goes out, in every tab: its socket echo can beat the response back,
					// and must never read as an edit made elsewhere (pushEchoes.ts).
					const pushedContentHash = hashNoteContent(mostRecentContent.content)

					if (!alreadyInCloud) {
						const sent: PushDetail = { stamp: syncedUpTo }

						if (mostRecentContent.origin !== undefined) {
							sent.origin = mostRecentContent.origin
						}

						if (mostRecentContent.baseContentHash !== undefined) {
							sent.base = mostRecentContent.baseContentHash
						}

						if (overwritesNewerRemoteContent) {
							sent.overwrote = true
						}

						rememberNotePush(noteUuid, pushedContentHash)
						this.recordUnanswered(noteUuid, pushedContentHash, syncedUpTo, sent)
						this.transport?.broadcastPushed(noteUuid, pushedContentHash, sent)

						if (own) {
							tabEditorPushed(noteUuid, pushedContentHash, syncedUpTo)
						}
					}

					const push = alreadyInCloud
						? ({ success: true, data: undefined } as const)
						: await run(async () => {
								const preview = notePreviewFor(liveNote.noteType, mostRecentContent.content)

								// A push that never settles holds the pass (and its mutex): reported, never aborted.
								return warnIfSlow(
									sdkApi.setNoteContent(liveNote, mostRecentContent.content, preview),
									"notes-sync",
									"setNoteContent",
									noteUuid
								)
							})

					if (!push.success) {
						// KEEP-for-retry on a network-class error, a retryable-auth error, a server fault or
						// rate limit (told by the server's code), or any non-SDK throw — re-throw so
						// allSettled records it and the entry survives to the next pass (offline-safe, never
						// counted toward the drop). The SDK owns retries, with one exception: scheduleResend
						// sends such an entry again on a slow timer. For any OTHER SDK error bound the drop:
						// increment a per-note consecutive-rejection counter and only drop once it reaches
						// MAX_NON_RETRYABLE_REJECTIONS — a one-off keeps the edit, a genuine read-only/permission
						// rejection un-wedges the query after N attempts.
						const e = push.error
						const dto = asErrorDTO(e)

						if (
							!isPermanentRejection({
								hasSdkError: dto.species === "sdk",
								kind: dto.species === "sdk" ? dto.kind : undefined,
								serverCode: dto.serverCode
							})
						) {
							this.failedNotes.add(noteUuid)

							throw e
						}

						const rejections = (this.nonRetryableRejections.get(noteUuid) ?? 0) + 1

						if (rejections < MAX_NON_RETRYABLE_REJECTIONS) {
							// Sent again on the resend timer, like a failed push, until the count gives up on it.
							this.failedNotes.add(noteUuid)
							this.nonRetryableRejections.set(noteUuid, rejections)

							log.warn("notes-sync", "non-retryable SDK rejection on setNoteContent; will retry", noteUuid, rejections, e)

							throw e
						}

						this.nonRetryableRejections.delete(noteUuid)
						this.answeredNotes.delete(noteUuid)
						this.failedNotes.delete(noteUuid)
						this.unanswered.delete(noteUuid)

						useNotesInflightStore.getState().setInflightContent(prev => withoutKey(prev, noteUuid))

						log.error("notes-sync", "dropping inflight content after max non-retryable rejections; edit lost", noteUuid, e)

						// Never silent: the edit is queued nowhere any more. A logout stays silent.
						if (!isAborted(signal)) {
							gaveUp.push(noteUuid)
							toastGaveUp({
								claim,
								noteUuid,
								leader: true,
								wanted: () => !isAborted(this.abortController.signal),
								fallback: liveNote
							})
						}

						return
					}

					if (push.data !== undefined) {
						patchRowAfterPush(push.data)

						if (!isAborted(signal)) {
							noteSearchIndex.record(push.data, mostRecentContent.content)
						}
					}

					// A successful push clears any accumulated rejection count for this note.
					this.nonRetryableRejections.delete(noteUuid)
					this.failedNotes.delete(noteUuid)
					this.resendStep = 0
					this.lastPushedHashes.set(noteUuid, pushedContentHash)
					this.answeredNotes.delete(noteUuid)

					this.recordLanded(noteUuid, mostRecentContent, pushedContentHash)

					// This tab's text is in the cloud now, and not before: a push the outbox gives up on
					// leaves it unsaved on screen. The other tabs hear it too, also when nothing was sent.
					if (own) {
						tabEditorLanded(noteUuid, pushedContentHash, syncedUpTo, mostRecentContent.content)
					}

					// An overwrite is told by the tab whose typing was pushed, or here when that is this tab,
					// an earlier page load's (a restored draft), or a tab since closed. Once per note per
					// pass, and never for an aborted pass (logout stays silent).
					const overwrote = overwritesNewerRemoteContent && !isAborted(signal) && !toastedConflicts.has(noteUuid)
					const authorTells =
						overwrote && mostRecentContent.origin !== undefined && mostRecentContent.origin !== this.tabId
							? await tabIsLive(mostRecentContent.origin)
							: false

					if (overwrote) {
						toastedConflicts.add(noteUuid)
					}

					const detail: PushDetail = { stamp: syncedUpTo, landed: true }

					if (mostRecentContent.origin !== undefined) {
						detail.origin = mostRecentContent.origin
					}

					if (authorTells) {
						detail.overwrote = true
					}

					this.transport?.broadcastPushed(noteUuid, pushedContentHash, detail)

					// An editor reseed after the queue drains paints what the user typed. Cancels even when the
					// cache already holds it: a read snapshotted before this push would land after it.
					writeContentKeepingRemountKey(noteUuid, mostRecentContent.content)

					// The content we just pushed IS the cloud content now, so it becomes the base for
					// every entry typed during the round trip (they survive the prune). Without this the
					// next pass would flag our OWN push as a conflict against their stale session base.
					useNotesInflightStore.getState().setInflightContent(prev => {
						const remaining = pruneAndRebaseNoteOutboxAfterPush(prev[noteUuid], syncedUpTo, pushedContentHash, survivor =>
							continuesEntryOf(survivor, mostRecentContent.origin)
						)

						return remaining === undefined ? withoutKey(prev, noteUuid) : { ...prev, [noteUuid]: remaining }
					})

					// Only AFTER the push landed: a failed push overwrites nothing and is retried.
					if (overwrote && !authorTells) {
						toast(i18n.t("notes:noteOverwroteNewerRemoteChanges", { name: noteName(liveNote) }))
					}
				})
			)

			for (const r of results) {
				if (r.status === "rejected") {
					log.error("notes-sync", "failed to sync note in pass", String(r.reason))
				}
			}

			// Never flush after an aborted pass: logout aborts the loop and then wipes kv — a late flush
			// here would resurrect the previous account's plaintext queue onto disk after the wipe.
			if (!isAborted(signal)) {
				await this.flushToDisk(useNotesInflightStore.getState().inflightContent)
				// Followers learn a note drained (spinner clears) only from this post-push broadcast.
				this.broadcastState()
				this.scheduleResend(gaveUp, claim)
			}
		})

		if (!result.success) {
			if (isAborted(signal)) {
				return
			}

			log.error("notes-sync", "sync pass failed unexpectedly", result.error)
		}
	}

	// LEADER: after a pass, sends the notes whose push failed again on one timer for the whole outbox:
	// 30 s, 2 min, 10 min, then every 10 min, from the last attempt. Reset by any push that lands and once
	// nothing has failed; paused while offline (the reconnect trigger carries on). A rejected push is sent
	// again too, until its rejection count gives up on it. Publishes the failed set either way.
	private scheduleResend(gaveUp: string[] = [], claim = ""): void {
		this.pauseResend()

		const queued = useNotesInflightStore.getState().inflightContent

		for (const noteUuid of this.failedNotes) {
			if ((queued[noteUuid] ?? []).length === 0) {
				this.failedNotes.delete(noteUuid)
			}
		}

		this.publishFailed(gaveUp, claim)

		if (this.failedNotes.size === 0) {
			this.resendStep = 0

			return
		}

		if (this.role !== "leader" || !resendMayRun()) {
			return
		}

		const delay = resendDelay(this.resendStep)

		this.resendStep++
		this.resendTimer = setTimeout(() => {
			this.resendTimer = null

			if (this.role === "leader" && resendMayRun()) {
				this.executeNow()
			}
		}, delay)
	}

	// LEADER: a note held by the remote-edit dialog (in any tab) is pushed once every hold on it is gone: the
	// dialog answered or dismissed, or its tab closed.
	private resumeWhenReleased(noteUuid: string): void {
		if (this.holdWaits.has(noteUuid)) {
			return
		}

		const wait = new AbortController()

		this.holdWaits.set(noteUuid, wait)

		void whenNoteHoldReleased(noteUuid, wait.signal).then(released => {
			if (this.holdWaits.get(noteUuid) === wait) {
				this.holdWaits.delete(noteUuid)
			}

			if (released && this.role === "leader" && !isAborted(this.abortController.signal)) {
				this.executeNow()
			}
		})
	}

	// The tab went offline: the schedule waits.
	public pauseResend(): void {
		if (this.resendTimer !== null) {
			clearTimeout(this.resendTimer)
			this.resendTimer = null
		}
	}

	// The 3s debounce trigger, armed on every edit.
	public syncDebounced(): void {
		this.syncTimeout?.cancel()

		this.syncTimeout = createExecutableTimeout(() => {
			this.syncTimeout = null

			void this.sync()
		}, SYNC_DEBOUNCE_MS)
	}

	// Fire any pending debounce now (visibilitychange → hidden, reconnect). Falls through to a
	// direct sync() when no debounce is queued — the cold-start + offline + reconnect case, where
	// restoreFromDisk's boot sync() bailed offline without arming a debounce, so the reconnect trigger
	// would otherwise have nothing to fire.
	public executeNow(): void {
		// Follower: the leader owns the loop — forward the flush request instead of running a pass here.
		if (this.role === "follower") {
			this.transport?.sendExecuteNow()

			return
		}

		if (this.syncTimeout) {
			this.syncTimeout.execute()

			return
		}

		void this.sync()
	}
}

export const sync = new Sync(TAB_ID)

// This tab's editors follow the orphan drafts they may now show (showableDrafts.ts), whoever changed the
// queue: this outbox's own marking, or a state from the leader.
followShowableDrafts()
