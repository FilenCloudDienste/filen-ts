import {
	run,
	Semaphore,
	mergeInflightQueuesByUnion,
	isPermanentRejection,
	resendDelay,
	MAX_NON_RETRYABLE_REJECTIONS,
	newestMessage
} from "@filen/shared"
import { onlineManager } from "@tanstack/react-query"
import type { Chat, ChatMessagePartial } from "@filen/sdk-rs"
import { sdkApi } from "@/lib/sdk/client"
import { warnIfSlow } from "@/lib/sdk/slowCall"
import { log } from "@/lib/log"
import { withoutKey } from "@/lib/utils"
import { asErrorDTO } from "@/lib/sdk/errors"
import { kvGetJson, kvSetJson, kvDelete } from "@/lib/storage/adapter"
import { signOutWritesHeld } from "@/lib/signOutPending"
import { decodeOutboxPayload, type OutboxChannelTransport, type OutboxRole } from "@/lib/storage/outboxChannel"
import { chatsQueryUpdate, chatsQueryGet, chatsQueryFetch, chatsQueryAdvanceFocus } from "@/features/chats/queries/chats"
import { chatMessagesQueryUpdate, chatMessagesQueryAppend } from "@/features/chats/queries/chatMessages"
import { compareBySentTimestamp } from "@/features/chats/lib/sort"
import { deleteDraft } from "@/features/chats/lib/drafts"
import {
	useChatsInflightStore,
	dropChatSendState,
	enqueueInflightMessage,
	dequeueInflightMessage,
	clearInflightError,
	type ChatMessageWithInflightId,
	type InflightChatMessageError,
	type InflightChatMessages
} from "@/features/chats/store/useChatsInflight"
import {
	reconcileChatFollower,
	buildOptimisticMessage,
	CommittedIdLedger,
	droppedChatSendSchema,
	INFLIGHT_CHAT_MESSAGES_KV_KEY,
	inflightChatMessagesSchema,
	type OptimisticSender,
	type RemoteChatEnqueue
} from "@/features/chats/lib/sync.logic"

// The multi-tab transport (leader-owned outbox): a follower forwards a send to the leader and asks it to
// flush; the leader broadcasts the authoritative per-chat queue + a hello on takeover, and each send it drops
// at the rejection bound. `E` is one forwarded send, `S` the whole queue, `F` one dropped send. Without an
// attached transport (unit tests) every forward/broadcast is a guarded no-op; the real one skips full-state
// and failed broadcasts until a peer tab exists.
export type ChatOutboxTransport = OutboxChannelTransport<RemoteChatEnqueue, InflightChatMessages, InflightChatMessageError>

// Read the abort flag through a function boundary so an early guard does not narrow later reads to a
// literal `false` — the signal is aborted externally by cancel(), mid-pass; the later checks are
// load-bearing.
function isAborted(signal: AbortSignal): boolean {
	return signal.aborted
}

function isQueued(chatUuid: string, inflightId: string): boolean {
	return useChatsInflightStore.getState().inflightMessages[chatUuid]?.messages.some(m => m.inflightId === inflightId) ?? false
}

// A faithful port of filen-mobile's chats Sync class (features/chats/components/sync.tsx): the durable
// outbox that guarantees a chat message eventually reaches the server across a window close, a lost
// connection or a re-auth. Chat sends are APPEND-only and NOT idempotent (sendChatMessage takes no
// client id), so — unlike the notes outbox's overwrite-idempotent full-content push — fault tolerance
// rests on TEMPORAL commit-boundary discipline: sendChatMessage's resolution is the single commit
// point, and everything after it is best-effort/never-rethrow so the retry path never re-fires a
// committed send. The documented residual (same as mobile ships): a crash in the window between
// server-commit and outbox-dequeue replays as a duplicate on relaunch — rare, bounded, accepted; there
// is no server dedupe token in this SDK to close it.
//
// Leader-owned outbox across tabs: exactly one tab (the db-lock leader) runs the sequential push loop and
// owns all disk persistence. A `role` of "leader" is the DEFAULT and its every code path is unchanged from
// the single-tab outbox, so a lone tab (and the whole unit battery, which never attaches a transport) behaves
// byte-identically. A follower tab flips `role` to "follower": its send applies OPTIMISTICALLY to the local
// store AND forwards to the leader, its executeNow forwards a flush request, and it never touches disk or runs
// the loop (duplicate wire-sends are peer-visible — chat sends carry no client id — so only ONE loop may ever
// run). On leader death the db lock hands leadership to a follower, which calls promoteToLeader() and runs the
// SAME replay-on-launch machinery. The coordinator (outboxCoordinator.ts) wires the channel + db-lock signal.
export class Sync {
	// Serializes restore/flush/push so a reconcile write never races a push prune. mutex(1) === mobile.
	private readonly mutex: Semaphore = new Semaphore(1)
	private readonly initPromise: Promise<void>
	private resolveInit!: () => void
	// The outbox never cancels a push in flight (no AbortSignal on the wasm chat ops). This signal only
	// gates the LOOP: it stops new sends from starting and suppresses any post-abort disk write, so a
	// logout wipe is never resurrected by a late flush.
	private abortController: AbortController = new AbortController()
	// Multi-tab state as a role state machine: unresolved -> leader|follower -> shutdown. A tab starts
	// "unresolved" — leadership is not yet decided (the coordinator wires the channel BEFORE `await storage()`
	// resolves the real role), so leader-branch ingestion MUST no-op until start()/startAsFollower()/
	// promoteToLeader() resolves it, or a forward arriving in that window would paint a phantom optimistic
	// copy. start() resolves to "leader" (the single-tab default: a lone tab and every unit test call it),
	// startAsFollower() to "follower", and a terminal cancel() (logout) flips to "shutdown". `transport` is
	// null until the coordinator wires a channel (single-tab: stays null, every broadcast/forward is a no-op).
	// `unacked` is FOLLOWER-only: the sends this tab has applied optimistically + forwarded but the leader has
	// not yet confirmed via a state broadcast — they win the follower's union (so the optimistic bubble is
	// never lost) and are re-sent on takeover.
	private role: OutboxRole = "unresolved"
	private transport: ChatOutboxTransport | null = null
	private unacked: InflightChatMessages = {}
	// Recently-committed inflightIds (leader-only). A late re-forward on a takeover whose id the leader already
	// committed + dequeued is dropped here instead of re-sent — chat sends carry no client id, so a second push
	// is a peer-visible duplicate. Bounded (FIFO past capacity), so it never grows without limit.
	private readonly committedIds: CommittedIdLedger = new CommittedIdLedger()
	// The queue as last written to disk (leader-only), or as last refused for a sign-out, which drops it anyway.
	// Broadcasts carry this, never the live store: a follower treats what a broadcast lists as confirmed, and a
	// promoted leader rebuilds from disk plus its own unconfirmed sends, so a send broadcast before its write
	// landed would die with the leader.
	private durable: InflightChatMessages = {}
	// LEADER: the chats whose pass stopped at a send that stays queued (a failed send, or a chat it could not
	// resolve), and the one timer that runs the pass again for them (scheduleResend), with how many waits of
	// the backoff it has used. A stopped chat's later messages wait behind its head, so they go out too.
	private readonly failedChats: Set<string> = new Set<string>()
	private resendTimer: ReturnType<typeof setTimeout> | null = null
	private resendStep = 0

	public constructor() {
		this.initPromise = new Promise(resolve => {
			this.resolveInit = resolve
		})
	}

	// The coordinator reads this to route incoming channel messages by CURRENT role (role flips live on
	// promotion), so a single dispatcher stays correct across a takeover.
	public get outboxRole(): OutboxRole {
		return this.role
	}

	// Wire the multi-tab transport (coordinator only). A single-tab install never calls this, leaving every
	// forward/broadcast a guarded no-op.
	public attachTransport(transport: ChatOutboxTransport): void {
		this.transport = transport
	}

	// Replay-on-launch. Mounted once in the authed shell (syncHost), never per route. Resolves the role to
	// "leader" and re-arms a fresh, non-aborted signal: a terminal cancel() deliberately leaves the signal
	// aborted (so no post-wipe flush resurrects the queue), so re-entering the shell without a reload must
	// re-arm here or the loop would stay permanently gated.
	public start(): void {
		this.role = "leader"
		this.abortController = new AbortController()
		this.durable = {}
		this.resetResend()

		void this.restoreFromDisk()
	}

	// Follower start: adopt the follower role and ask the leader for its current state so a chat another tab
	// already has pending renders its bubble here too. Never touches disk and never runs the loop.
	public startAsFollower(): void {
		this.role = "follower"
		this.transport?.requestState()
	}

	// Promotion (this follower just won the db lock after the leader died). Flip to leader, announce so any
	// OTHER followers re-send their unacked, then run the EXISTING replay-on-launch machinery: restoreFromDisk
	// merges our own unconfirmed sends with whatever the dead leader persisted (mergeInflightQueuesByUnion),
	// prunes gone chats, and sends. restoreFromDisk only kicks a pass when DISK had content, so force one when
	// the store holds carried-over optimistic work the dead leader never persisted.
	//
	// The rest of the store is only a mirror of the dead leader's last broadcast, which can still list a send
	// it committed after that broadcast; adopting it would re-send that message. Disk holds everything the
	// dead leader confirmed (a broadcast only ever lists what was written), so the mirror is dropped.
	//
	// Handoff window (documented, mobile-parity residual): the dead leader dequeues a committed send from the
	// in-memory store and THEN persists (sync() flushes per commit). A crash BETWEEN server-commit and
	// that flush leaves the committed send still on disk → the promoted leader replays it → a duplicate. This
	// is the same server-commit↔dequeue race the single-tab outbox already documents; leadership handoff adds
	// no NEW double-send because only one loop ever runs — the promoted tab starts its loop only after the old
	// one is gone (the db lock is released on death), never concurrently.
	public promoteToLeader(): void {
		this.role = "leader"
		// Keep only our own unconfirmed sends; the restore unions disk back in. Clear the follower ledger.
		useChatsInflightStore.getState().setInflightMessages(() => this.unacked)
		this.unacked = {}
		this.transport?.broadcastLeaderHello()

		void run(async () => {
			await this.restoreFromDisk()

			if (Object.keys(useChatsInflightStore.getState().inflightMessages).length > 0) {
				this.syncNow()
			}

			this.broadcastState()
		})
	}

	// LEADER: ingest a send a follower forwarded. Union it into the queue by inflightId (idempotent — a
	// re-forward on takeover of a STILL-QUEUED id collapses), paint the leader's own message cache, persist and
	// broadcast once durable, then kick a pass — exactly the leader-side of a local send. No-ops unless resolved
	// to leader (an "unresolved" tab must not paint a phantom before its role is decided).
	public ingestRemoteEnqueue(msg: RemoteChatEnqueue): void {
		if (this.role !== "leader") {
			return
		}

		// A terminal shutdown aborts the loop then wipes kv; ingesting after that would re-queue + re-persist a
		// send onto a wiping tab. Never ingest once aborted.
		if (isAborted(this.abortController.signal)) {
			return
		}

		// Drop a re-forward of an already-committed id: past dequeue there is nothing to collapse into, so
		// applying it would re-queue a phantom and push a duplicate (no server dedup token for chat sends).
		if (this.committedIds.has(msg.message.inflightId)) {
			return
		}

		// A forward of a send this leader dropped (no longer queued, error record kept) is a follower's retry:
		// clear the record so the send gets a fresh rejection budget, as a retry in this tab does. A still-queued
		// id is a takeover re-forward and keeps its strike count.
		const queued = useChatsInflightStore
			.getState()
			.inflightMessages[msg.chat.uuid]?.messages.some(m => m.inflightId === msg.message.inflightId)

		if (queued !== true) {
			clearInflightError(msg.message.inflightId)
		}

		this.applyLeaderOptimistic(msg.chat, msg.message)

		// The broadcast carries the queue this write persisted: a fast send can commit and dequeue the forwarded
		// message before the write lands, and a broadcast without it would never confirm the follower's copy.
		void this.flushToDisk(useChatsInflightStore.getState().inflightMessages).then(() => {
			this.broadcastState()
		})

		this.syncNow()
	}

	// FOLLOWER: reconcile against the leader's authoritative queue broadcast. Drops unacked sends the leader
	// has confirmed (present by inflightId), keeps the ones it has not (they win the union), and replaces the
	// store with the reconciled view so a leader-side commit + drain clears this tab's pending bubble too.
	public applyLeaderState(state: InflightChatMessages): void {
		if (this.role !== "follower") {
			return
		}

		const reconciled = reconcileChatFollower(state, this.unacked)

		this.unacked = reconciled.unacked
		useChatsInflightStore.getState().setInflightMessages(() => reconciled.store)

		// A failed send the leader queued again (a retry in the leader tab) is pending, not failed, here too.
		useChatsInflightStore.getState().setInflightErrors(prev => {
			if (Object.keys(prev).length === 0) {
				return prev
			}

			const remaining = Object.entries(prev).filter(
				([inflightId, entry]) => !(state[entry.message.chat]?.messages.some(m => m.inflightId === inflightId) ?? false)
			)

			return remaining.length === Object.keys(prev).length ? prev : Object.fromEntries(remaining)
		})
	}

	// FOLLOWER: the leader dropped a send at the rejection bound. Show it as failed here too, holding its text,
	// instead of letting the next state broadcast silently remove the bubble. A send this tab still tracks as
	// unacked is settled: it must not be re-forwarded on a takeover.
	public applyLeaderFailed(payload: unknown): void {
		if (this.role !== "follower") {
			return
		}

		const failed = decodeOutboxPayload(payload, droppedChatSendSchema, "dropped send")

		if (failed === null) {
			return
		}

		const { chat: chatUuid, inflightId } = failed.message
		const unackedGroup = this.unacked[chatUuid]

		if (unackedGroup?.messages.some(m => m.inflightId === inflightId)) {
			const remaining = unackedGroup.messages.filter(m => m.inflightId !== inflightId)

			this.unacked =
				remaining.length === 0
					? withoutKey(this.unacked, chatUuid)
					: { ...this.unacked, [chatUuid]: { ...unackedGroup, messages: remaining } }
		}

		dequeueInflightMessage(chatUuid, inflightId)

		useChatsInflightStore.getState().setInflightErrors(prev => ({
			...prev,
			[inflightId]: failed
		}))
	}

	// FOLLOWER: retry a failed send by forwarding it to the leader again, which owns the loop. Returns false
	// unless this tab is a follower, so the caller runs the leader's own retry instead.
	public forwardRetry(chat: Chat, message: ChatMessageWithInflightId): boolean {
		if (this.role !== "follower") {
			return false
		}

		void this.followerEnqueue(chat, message)

		return true
	}

	// FOLLOWER: on a new leader announcing itself, re-forward every still-unacked send so a send that was in
	// flight to (or lost by) the dead leader reaches the new one. Idempotent by inflightId at the leader.
	public resendUnacked(): void {
		if (this.role !== "follower") {
			return
		}

		for (const group of Object.values(this.unacked)) {
			for (const message of group.messages) {
				this.transport?.sendEnqueue({ chat: group.chat, message })
			}
		}
	}

	// Broadcast the leader's queue as last written to disk to followers (no-op unless leader with a
	// transport). Called after every durable state change and on a follower's state request.
	public broadcastState(): void {
		if (this.role !== "leader") {
			return
		}

		this.transport?.broadcastState(this.durable)
	}

	// Paint the optimistic bubble into the leader's own message cache (belt-and-braces — composeMessageList
	// re-injects from the store) AND union it into the durable queue by inflightId. Shared by a local leader
	// send and a follower forward the leader ingests.
	private applyLeaderOptimistic(chat: Chat, message: ChatMessageWithInflightId): void {
		chatMessagesQueryUpdate(chat.uuid, prev => [...prev.filter(m => m.uuid !== message.uuid), message])

		enqueueInflightMessage(chat, message)
	}

	// The send intake, routed by role. A leader paints + persists + kicks the loop (returns the persist
	// result so the composer can surface a failed disk write); a follower applies optimistically to its own
	// store, tracks the send as unacked and forwards it to the leader (returns true — the optimistic apply
	// cannot fail locally, and durability is the leader's immediate-persist; a lost forward re-sends on the
	// next takeover). Mints the client-side inflightId (never wire-sent) and builds the optimistic message.
	public async enqueue({
		chat,
		content,
		replyTo,
		sender
	}: {
		chat: Chat
		content: string
		replyTo?: ChatMessagePartial
		sender: OptimisticSender
	}): Promise<boolean> {
		const inflightId = crypto.randomUUID()
		const optimistic = buildOptimisticMessage({
			chatUuid: chat.uuid,
			inflightId,
			content,
			replyTo,
			sentTimestamp: BigInt(Date.now()),
			sender
		})

		if (this.role === "follower") {
			return this.followerEnqueue(chat, optimistic)
		}

		this.applyLeaderOptimistic(chat, optimistic)

		// Persist FIRST (durability), then broadcast (no-op single-tab) and kick the push.
		const flushed = await this.flushToDisk(useChatsInflightStore.getState().inflightMessages)

		this.broadcastState()
		this.syncNow()

		return flushed
	}

	// FOLLOWER send: apply the optimistic bubble to THIS tab's store (composeMessageList re-injects it as a
	// pending bubble — no query-cache paint, the leader owns the commit swap + the realtime echo delivers the
	// committed copy), track it as unacked, and forward it to the leader. No disk write and no loop here.
	private followerEnqueue(chat: Chat, optimistic: ChatMessageWithInflightId): Promise<boolean> {
		enqueueInflightMessage(chat, optimistic)

		this.unacked = mergeInflightQueuesByUnion(this.unacked, {
			[chat.uuid]: {
				chat,
				messages: [optimistic]
			}
		})

		this.transport?.sendEnqueue({ chat, message: optimistic })

		return Promise.resolve(true)
	}

	// TERMINAL shutdown — wired into the logout path BEFORE the local wipe. Three moves, all load-bearing for
	// the "no plaintext queue survives logout" invariant: flip out of leader ("shutdown") so no forwarded send
	// is ingested; abort the loop so no in-flight pass flushes after the wipe; close the cross-tab channel so no
	// late peer message can reach this tearing-down tab. Deliberately NO fresh controller (unlike a pass-cancel)
	// — the signal must STAY aborted so a straggler flush can never re-write the queue after kv-clear lands;
	// start() re-arms a fresh signal if the tab ever re-enters the authed shell without a reload.
	public cancel(): void {
		this.role = "shutdown"
		this.abortController.abort()
		this.durable = {}
		this.transport?.close()
		this.resetResend()
	}

	// Reports persistence failure as `false` instead of throwing (it never throws). Sync-internal
	// callers ignore the return (the next pass re-flushes); the enqueue call site surfaces a `false` —
	// a failed disk write means the message survives in memory only and would otherwise die with zero
	// signal.
	public async flushToDisk(inflightChatMessages: InflightChatMessages): Promise<boolean> {
		// The leader owns the disk. A follower NEVER persists (two tabs writing the one kv key is exactly the
		// clobber the leader/follower election exists to prevent) — and its initPromise never resolves
		// (restoreFromDisk is leader-only), so an
		// await here would hang. Report success so a follower-side purge/retry (in-memory only) still completes;
		// the leader's own copy of that event flushes the real disk state.
		if (this.role === "follower") {
			return true
		}

		// A terminal shutdown (logout) aborts the loop then wipes kv; a flush landing after the wipe would
		// re-write this account's plaintext queue onto disk. Refuse to persist once aborted — the callers'
		// own abort guards are the first line, this is the defense-in-depth backstop at the disk boundary.
		const signal = this.abortController.signal

		if (isAborted(signal)) {
			return false
		}

		await this.initPromise

		if (isAborted(signal)) {
			return false
		}

		const filtered = Object.fromEntries(Object.entries(inflightChatMessages).filter(([, { messages }]) => messages.length > 0))
		const empty = Object.keys(filtered).length === 0

		// Another tab's sign-out aborts nothing here, but its wipe must not be followed by a write of the queue either.
		// The loop still sends: broadcast what it holds as confirmed, or a follower would keep a sent message as its own
		// and send it again on a takeover.
		if (!empty && signOutWritesHeld()) {
			this.durable = inflightChatMessages

			return false
		}

		const result = await run(async () => {
			if (empty) {
				await kvDelete(INFLIGHT_CHAT_MESSAGES_KV_KEY)

				return
			}

			await kvSetJson(INFLIGHT_CHAT_MESSAGES_KV_KEY, filtered)
		})

		if (!result.success) {
			log.error("chats-sync", "flushToDisk failed; queued message not persisted", result.error)

			return false
		}

		// db-worker writes land in order, so the last to resolve is what disk holds. A write that straddled a
		// logout must not hand the wiped queue back to memory.
		if (!isAborted(signal)) {
			this.durable = inflightChatMessages
		}

		return true
	}

	// Replay-on-launch: the ONLY disk→store bridge, so it MUST hydrate the store even with no network.
	// (1) hydrate UNCONDITIONALLY via mergeInflightQueuesByUnion (union-by-inflightId) before any network call —
	// an offline boot must not strand persisted sends. (2) best-effort PRUNE of queued messages for
	// chats that no longer exist, reconciled against the freshly-fetched chats list — mobile's exact
	// restore reconcile (there is no content/time-window match; the temporal dedupe is the commit-
	// boundary discipline in sync(), not a restore-time comparison). A fetch failure keeps the unpruned
	// queue rather than dropping everything. Then kick sync() only when disk had content AND the store
	// still holds pending work.
	private async restoreFromDisk(): Promise<void> {
		// The session this restore belongs to: it may end, and a new one start, during the read below.
		const signal = this.abortController.signal
		const result = await run(async defer => {
			await this.mutex.acquire()

			defer(() => {
				this.mutex.release()
			})

			const fromDisk = await kvGetJson(INFLIGHT_CHAT_MESSAGES_KV_KEY, inflightChatMessagesSchema)

			if (!fromDisk || Object.keys(fromDisk).length === 0) {
				return false
			}

			// Capture the live pre-merge state so the prune below can only ever drop chats seeded PURELY
			// from this disk snapshot — a chat the user messaged during restore must survive the prune.
			const liveBeforeMerge = useChatsInflightStore.getState().inflightMessages

			useChatsInflightStore.getState().setInflightMessages(prev => mergeInflightQueuesByUnion(prev, fromDisk))
			// The store holds everything the disk does, so writes need not wait for the prune (sends do, on the
			// mutex). A flush already waiting holds a snapshot from before the merge: the merged store is written
			// right behind it, and followers told what is on disk then.
			this.resolveInit()
			void this.flushToDisk(useChatsInflightStore.getState().inflightMessages).then(() => {
				this.broadcastState()
			})

			if (!onlineManager.isOnline()) {
				return true
			}

			const prune = await run(async () => {
				// Through the list cache: joins the boot resync's read instead of issuing a second one, and warms
				// the cache with LIVE chats so the push loop resolves a sendable chat WITHOUT a per-pass network
				// read — the send never uses the disk-restored snapshot (resolveSendableChat).
				const chatsList = await chatsQueryFetch()
				const existingChatUuids = new Set<string>(chatsList.map(chat => chat.uuid))

				useChatsInflightStore.getState().setInflightMessages(prev => {
					const updated: InflightChatMessages = {
						...prev
					}

					for (const chatUuid of Object.keys(fromDisk)) {
						if (existingChatUuids.has(chatUuid) || liveBeforeMerge[chatUuid]) {
							continue
						}

						Reflect.deleteProperty(updated, chatUuid)
					}

					return updated
				})
			})

			if (!prune.success) {
				log.error("chats-sync", "failed to prune restored inflight queue", prune.error)
			}

			return true
		})

		if (!result.success) {
			log.error("chats-sync", "restoreFromDisk failed; unsent messages from previous session may be lost", result.error)
		}

		this.resolveInit()

		// Persist what the restore settled on (the prune, and on a promotion this tab's own unconfirmed sends,
		// which only ever lived in its memory) so the broadcast below can list it.
		if (!isAborted(signal) && (result.data === true || Object.keys(useChatsInflightStore.getState().inflightMessages).length > 0)) {
			await this.flushToDisk(useChatsInflightStore.getState().inflightMessages)
		}

		// Publish the restored/reconciled queue so any follower already present reflects it (no-op single-tab).
		// A follower that joins later drives its own catch-up via requestState().
		this.broadcastState()

		// Kick sync() only when disk had content AND the store still holds pending work — driven by the
		// STORE (the source of truth for pending work, including anything merged/sent mid-restore),
		// never the raw disk snapshot. sync() itself gates on isOnline(), so calling it offline is a
		// safe no-op that leaves the queue for the reconnect trigger.
		if (result.data && Object.keys(useChatsInflightStore.getState().inflightMessages).length > 0) {
			void this.sync()
		}
	}

	// Resolve a LIVE, sendable Chat by uuid for the push loop. The durable queue's persisted `chat` is a
	// DISK-REVIVED plain object, NOT a live wasm-backed Chat handle: the web SDK surface (opaque wasm
	// handles) diverges from mobile's plain uniffi records, so the wasm sendChatMessage rejects that
	// revived object as a conversion failure — every replay-on-launch send would fail (mobile can send its
	// snapshot; web must not). So the send ALWAYS resolves a fresh chat here: the warm list cache first
	// (restore + the sidebar both seed it), a targeted getChat on a cache miss. The stored `chat` snapshot
	// survives in the queue only for the conversation-row preview, never to send.
	private async resolveSendableChat(chatUuid: string): Promise<Chat | undefined> {
		const cached = chatsQueryGet()?.find(chat => chat.uuid === chatUuid)

		if (cached) {
			return cached
		}

		return sdkApi.getChat(chatUuid)
	}

	// The single commit boundary. sendChatMessage's resolution IS the point after which the message is
	// irreversibly accepted server-side (carried back on the returned chat's lastMessage). Everything
	// after that resolution is best-effort and MUST NOT re-throw — otherwise the loop below would treat
	// a committed send as failed and retry it, creating a peer-visible duplicate (no client id means
	// each retry is a brand-new message). Throws ONLY when the send itself (the commit) fails. Returns the
	// committed chat so the caller can run the best-effort housekeeping AFTER the durable dequeue.
	private async pushMessage(chat: Chat, message: ChatMessageWithInflightId): Promise<Chat> {
		const inflightId = message.inflightId
		// The commit. A throw here propagates to the loop's catch (a genuine send failure).
		// A send that never settles holds the pass (and its mutex): reported, never aborted.
		const updatedChat = await warnIfSlow(
			sdkApi.sendChatMessage(chat, message.message ?? "", message.replyTo),
			"chats-sync",
			"sendChatMessage",
			inflightId
		)

		// ── Past the commit boundary: never re-throw below this line. ──
		// Record the committed id so a late re-forward of it on a takeover is dropped by ingestRemoteEnqueue
		// rather than pushed a second time (the queue entry itself is dequeued below, losing the collapse key).
		this.committedIds.record(inflightId)

		const lastMessage = updatedChat.lastMessage

		// Reconcile the query caches off the committed chat: refresh the conversation row (new
		// lastMessage/timestamp) and, in the message list, drop the optimistic in-flight copy (uuid ===
		// inflightId) plus any prior copy of the same server uuid, then append the committed message.
		if (lastMessage) {
			// The returned chat is the one this send started from, so a cached row takes only its lastMessage:
			// a reply, or the open chat's read state, that landed during the send stays.
			chatsQueryUpdate(prev =>
				prev.some(c => c.uuid === chat.uuid)
					? prev.map(c => (c.uuid === chat.uuid ? { ...c, lastMessage: newestMessage(c.lastMessage, lastMessage) } : c))
					: [...prev, updatedChat]
			)
			chatMessagesQueryAppend(chat.uuid, prev => [
				...prev.filter(m => m.uuid !== lastMessage.uuid && m.uuid !== inflightId),
				lastMessage
			])
		} else {
			// No committed message on the returned chat (unexpected SDK state) — still drop the
			// optimistic copy so the queue clears and the send is not retried.
			log.error("chats-sync", "sendMessage: no lastMessage on committed chat", chat.uuid, inflightId)
			chatMessagesQueryUpdate(chat.uuid, prev => prev.filter(m => m.uuid !== inflightId))
		}

		return updatedChat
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

			const inflightMessages = useChatsInflightStore.getState().inflightMessages

			if (Object.keys(inflightMessages).length === 0) {
				return
			}

			const results = await Promise.allSettled(
				Object.entries(inflightMessages).map(async ([chatUuid, { messages }]) => {
					if (messages.length === 0) {
						return
					}

					// Sequential per chat, oldest-first — message ORDER is load-bearing for a chat.
					const sorted = [...messages].sort(compareBySentTimestamp)

					// This pass decides afresh whether the chat stops at a send that stays queued.
					this.failedChats.delete(chatUuid)

					// Resolve a LIVE chat for the send — NEVER the disk-restored snapshot (resolveSendableChat).
					const resolved = await run(async () => this.resolveSendableChat(chatUuid))

					if (isAborted(signal)) {
						return
					}

					if (!resolved.success) {
						// A failed read (getChat on a cache miss) sends nothing: the oldest send shows as failed, with
						// Retry, without counting toward the drop, and the resend timer runs the pass again.
						const head = sorted.find(m => m.message !== undefined && isQueued(chatUuid, m.inflightId))

						log.warn("chats-sync", "could not resolve the chat to send to; will retry", chatUuid, resolved.error)

						if (head !== undefined) {
							const previous = useChatsInflightStore.getState().inflightErrors[head.inflightId]

							useChatsInflightStore.getState().setInflightErrors(prev => ({
								...prev,
								[head.inflightId]: {
									error: asErrorDTO(resolved.error),
									permanentRejections: previous?.permanentRejections ?? 0,
									message: head
								}
							}))
						}

						this.failedChats.add(chatUuid)

						return
					}

					const chat = resolved.data

					if (!chat) {
						// getChat answered that the chat does not exist (a failed read throws past this). With the
						// list loaded and lacking it too, the chat was deleted while this tab missed its socket
						// event: nothing else would ever drop its queue, and every pass would read it again.
						// Before the list loads, keep the queue for the resend timer.
						if (chatsQueryGet() !== undefined) {
							this.dropGoneChat(chatUuid)
						} else {
							this.failedChats.add(chatUuid)
						}

						return
					}

					let lastCommitted: Chat | undefined

					try {
						for (const message of sorted) {
							if (isAborted(signal)) {
								return
							}

							if (message.message === undefined) {
								continue
							}

							// Removed since the pass began.
							if (!isQueued(chatUuid, message.inflightId)) {
								continue
							}

							// Mark this inflightId as actually in flight for the whole unrecallable window (the
							// send call is issued below and cannot be cancelled once started) — cleared in
							// `finally` regardless of outcome, so a message that stays queued for a later retry
							// reverts to "pending"/"failed" and one that commits reverts to "confirmed" via dequeue.
							this.setSending(message.inflightId, true)

							let committedChat: Chat | undefined

							try {
								committedChat = await this.pushMessage(chat, message)

								// Success: clear any error record for this send.
								clearInflightError(message.inflightId)
							} catch (e) {
								if (isAborted(signal)) {
									return
								}

								// Removed (or its chat left) while it was being sent: an error record would outlive it.
								if (!isQueued(chatUuid, message.inflightId)) {
									continue
								}

								// Classify the rejection with the shared outbox classifiers (@filen/shared's
								// sdkRetryPolicy). Network-class, re-auth-recoverable Unauthenticated and non-SDK
								// errors, and a server fault or rate limit (told by the server's code), are
								// KEEP-for-retry and never advance the drop bound. Any OTHER SDK error
								// increments the per-message consecutive-rejection counter.
								const dto = asErrorDTO(e)
								const permanent = isPermanentRejection({
									hasSdkError: dto.species === "sdk",
									kind: dto.species === "sdk" ? dto.kind : undefined,
									serverCode: dto.serverCode
								})
								const previousRejections =
									useChatsInflightStore.getState().inflightErrors[message.inflightId]?.permanentRejections ?? 0
								const permanentRejections = permanent ? previousRejections + 1 : previousRejections

								useChatsInflightStore.getState().setInflightErrors(prev => ({
									...prev,
									[message.inflightId]: {
										error: dto,
										permanentRejections,
										message
									}
								}))

								if (permanentRejections >= MAX_NON_RETRYABLE_REJECTIONS) {
									// Drop the doomed message from the queue so it is never retried again. The
									// error record above STAYS (with the snapshot) so the failed bubble remains
									// visible and actionable (retry/remove) in the thread.
									log.error(
										"chats-sync",
										"dropping inflight message after max permanent rejections",
										chatUuid,
										message.inflightId,
										permanentRejections
									)
									dequeueInflightMessage(chatUuid, message.inflightId)

									// Never flush once aborted (logout wipes kv next); the loop's own check ends the pass.
									if (isAborted(signal)) {
										return
									}

									// Durable before it is announced: a state broadcast still listing the send after
									// `failed` would turn the follower's failed bubble back to pending, and the pass-end
									// state would then remove it silently. db-worker writes land in order, so an earlier
									// flush and its broadcast settle before this one.
									await this.flushToDisk(useChatsInflightStore.getState().inflightMessages)

									// Followers would otherwise see the bubble vanish with the next state broadcast.
									this.transport?.broadcastFailed?.({ error: dto, permanentRejections, message })

									continue
								}

								// Keep-for-retry (or transient below the bound): leave the entry queued. Stop
								// this chat's sequential pass so ordering is preserved: a later message never
								// lands before this one. The resend timer runs the pass again, which retries
								// this send first and then the ones queued behind it.
								this.failedChats.add(chatUuid)

								return
							} finally {
								this.setSending(message.inflightId, false)
							}

							// Committed: remove from the queue (drop the chat key when empty) and make that durable
							// immediately. The mark-read housekeeping is two best-effort round trips — running them
							// first would hold a committed send on disk across both, and a tab closed in that
							// window replays it as a peer-visible duplicate.
							dequeueInflightMessage(chatUuid, message.inflightId)

							// A send landed: the next failure waits the shortest time again.
							this.resendStep = 0

							await this.flushToDisk(useChatsInflightStore.getState().inflightMessages)

							// Followers drop the committed send now, not at the end of the pass: until then their mirror
							// lists it, and a follower promoted meanwhile must not mistake it for queued work.
							if (!isAborted(signal)) {
								this.broadcastState()
							}

							// Both calls stamp "now" per chat, so only the pass's last commit needs them (fired below).
							lastCommitted = committedChat
						}
					} finally {
						// Outside the send try so a rejection can never be read as a send failure (which would retry
						// an already-committed message); allSettled keeps it unhandled-safe.
						if (lastCommitted !== undefined) {
							void Promise.allSettled([
								sdkApi.markChatRead(lastCommitted),
								// The row takes the read position the server now has, or its unread badge and the thread's New
								// divider outlive the reply. Nothing after a logout, which wipes the cache.
								sdkApi.updateLastChatFocusTimesNow([lastCommitted]).then(([refreshed]) => {
									if (refreshed !== undefined && !isAborted(signal)) {
										chatsQueryAdvanceFocus(refreshed)
									}
								})
							])
						}
					}
				})
			)

			for (const r of results) {
				if (r.status === "rejected") {
					log.error("chats-sync", "sync pass failed for a chat", String(r.reason))
				}
			}

			// Never flush after an aborted pass: logout aborts the loop and then wipes kv — a late flush
			// here would resurrect the previous account's plaintext queue onto disk after the wipe.
			if (!isAborted(signal)) {
				await this.flushToDisk(useChatsInflightStore.getState().inflightMessages)
				// Followers learn a send committed + drained (pending bubble clears) from this post-pass broadcast.
				this.broadcastState()
				this.scheduleResend()
			}
		})

		if (!result.success) {
			if (isAborted(signal)) {
				return
			}

			log.error("chats-sync", "sync pass threw unexpectedly", result.error)
		}
	}

	// LEADER: after a pass, runs the pass again for the chats it stopped in, on one timer for the whole outbox:
	// 30 s, 2 min, 10 min, then every 10 min, from the last attempt. Reset by any send that lands and once no
	// chat is stopped; paused while offline (the reconnect trigger carries on).
	private scheduleResend(): void {
		this.pauseResend()

		const queued = useChatsInflightStore.getState().inflightMessages

		for (const chatUuid of this.failedChats) {
			if ((queued[chatUuid]?.messages ?? []).length === 0) {
				this.failedChats.delete(chatUuid)
			}
		}

		if (this.failedChats.size === 0) {
			this.resendStep = 0

			return
		}

		if (this.role !== "leader" || !onlineManager.isOnline()) {
			return
		}

		const delay = resendDelay(this.resendStep)

		this.resendStep++
		this.resendTimer = setTimeout(() => {
			this.resendTimer = null

			if (this.role === "leader" && onlineManager.isOnline()) {
				this.syncNow()
			}
		}, delay)
	}

	// The tab went offline: the schedule waits.
	public pauseResend(): void {
		if (this.resendTimer !== null) {
			clearTimeout(this.resendTimer)
			this.resendTimer = null
		}
	}

	private resetResend(): void {
		this.pauseResend()
		this.failedChats.clear()
		this.resendStep = 0
	}

	// A chat deleted while its conversationDeleted event was missed: drop what the removal paths
	// (purgeChatInflightState) would — its queue, its failed sends and its draft. The pass's closing flush
	// persists the queue.
	private dropGoneChat(chatUuid: string): void {
		log.warn("chats-sync", "dropping the queue of a chat that no longer exists", chatUuid)

		dropChatSendState(chatUuid)

		void deleteDraft(chatUuid)
	}

	// Toggles the store's unrecallable-send marker for one inflightId (useChatSendState's "sending" tier —
	// see useChatsInflight.ts). A no-op setState when the flag is already at the target value, matching
	// every other store-patch helper's own cheap-bail convention.
	private setSending(inflightId: string, sending: boolean): void {
		useChatsInflightStore.getState().setSendingInflightIds(prev => {
			if (sending) {
				return prev[inflightId] === true ? prev : { ...prev, [inflightId]: true }
			}

			return withoutKey(prev, inflightId)
		})
	}

	// Fire a sync pass now (visibilitychange, reconnect, boot replay). A follower owns no loop — forward the
	// flush request to the leader instead of running a pass here. Named to match the notes syncHost trigger
	// wiring; the leader delegates straight to the loop (chats has no debounce — mobile kicks a pass on every
	// enqueue + app-state change).
	public executeNow(): void {
		if (this.role === "follower") {
			this.transport?.sendExecuteNow()

			return
		}

		this.syncNow()
	}

	public syncNow(): void {
		this.sync().catch((e: unknown) => {
			log.error("chats-sync", "syncNow threw unexpectedly", e)
		})
	}
}

export const sync = new Sync()

// Optimistic enqueue — the survives-window-close intake, a port of mobile's input send() path, routed
// through the leader-owned outbox (sync.enqueue). On the leader it mints a client-side inflightId (never
// wire-sent), paints the optimistic bubble into the message cache AND appends it to the durable per-chat
// queue, persists the WHOLE outbox to disk IMMEDIATELY (before any send), then kicks a push pass; on a
// follower it applies optimistically to the store and forwards the send to the leader. Returns the persist
// result (leader) / true (follower) so the composer can surface a failed disk write. Both the composer and
// the e2e durability hook drive this.
export async function enqueueChatMessage(params: {
	chat: Chat
	content: string
	replyTo?: ChatMessagePartial
	sender: OptimisticSender
}): Promise<boolean> {
	return sync.enqueue(params)
}
