import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { Note } from "@filen/sdk-rs"
import type { FetchStatus } from "@tanstack/react-query"
import { useNoteContentQuery, isUndecryptableContentError, noteContentQueryKey } from "@/features/notes/queries/noteContent"
import {
	useNotesInflightStore,
	useNoteInflight,
	useOutboxHydrated,
	beginEditingSession,
	endEditingSession,
	forgetEditorReseeds,
	useEditorReseeds
} from "@/features/notes/store/useNotesInflight"
import { holdShownNoteForDrop } from "@/features/notes/lib/dropHolds"
import { releaseNoteHold } from "@/features/notes/lib/remoteEditHolds"
import { sync } from "@/features/notes/lib/sync"
import {
	forgetTabEditor,
	seedTabEditor,
	tabEditorBaseHash,
	tabEditorChanged,
	tabEditorSynced,
	unseedTabEditor
} from "@/features/notes/lib/tabEditors"
import { cancelCached } from "@/queries/patch"
import { signOutWritesHeld } from "@/lib/signOutPending"
import { asErrorDTO, type ErrorDTO } from "@/lib/sdk/errors"
import {
	deriveEditorSeed,
	advanceEditorSurface,
	deriveEditorReadOnly,
	deriveEditorLoadState,
	deriveSessionBaseHash,
	reducePersistFailureNotice,
	latestShowableContent,
	exceedsNoteSizeCap,
	type EditorLoadState,
	type QueryLoadState
} from "@/features/notes/hooks/useNoteEditor.logic"

export interface NoteEditorController {
	status: EditorLoadState
	// The content query's, so a pending editor that waits for the connection says so.
	fetchStatus: FetchStatus
	errorDto: ErrorDTO | undefined
	// The frozen mount seed (inflight-first). The editor freezes this at mount; consume it keyed on
	// `remountKey` so a re-render can never re-paste it into a live editor and revert typed text.
	seed: string
	// note.uuid + dataUpdatedAt + reseeds — the editor's remount key. Cannot advance mid-edit (the content query
	// is disabled for the whole editing session), so a keyed editor never remounts and wipes the cursor
	// mid-session. Nor does a read of the text already on screen move it (advanceEditorSurface).
	remountKey: string
	readOnly: boolean
	// True while the text on screen is past MAX_NOTE_SIZE — the over-cap change was NOT enqueued.
	sizeReached: boolean
	onChange: (value: string) => void
}

// The shared editing controller for every note-type editor (text, code, md, rich and checklist). It never calls the SDK: onChange writes to the fault-tolerant outbox (sync.enqueue), the only
// thing that pushes. Derivations are the pure functions in useNoteEditor.logic.ts (unit-tested); this
// hook only wires them to the live query + outbox store. A faithful port of mobile's content/index.tsx
// editor coordination (editorSeed, sessionBaseHashRef, the read-only/size enqueue guards).
export function useNoteEditor(note: Note, currentUserId: bigint | undefined): NoteEditorController {
	const { t } = useTranslation("notes")
	const query = useNoteContentQuery(note)
	const isInflight = useNoteInflight(note.uuid)
	// The outbox's async hydration edge — the editor stays on its loading state until the inflight view
	// is truthful, so a seed frozen here can never be the server's pre-edit content over a queued edit.
	const outboxHydrated = useOutboxHydrated()

	// Reactive read of the freshest inflight content for the seed — a zustand selector (not a plain
	// getState() read during render) so React Compiler treats its return value as always-fresh and a
	// disk-restored edit that hydrates AFTER first render still reaches the seed. Collapsed to the
	// content string, so a keystroke on ANOTHER note never re-renders this one; a keystroke on THIS note
	// does, but the editor freezes `seed` at mount (remountKey) and ignores the churn.
	// Only an entry this tab may show seeds it: another live tab's may be on its way out (entryIsShowable).
	const inflightLatest = useNotesInflightStore(state => latestShowableContent(state.inflightContent[note.uuid]))
	const showsInflight = inflightLatest !== null
	const queryStatus: QueryLoadState = query.isPending ? "pending" : query.isError ? "error" : "ready"
	const status = deriveEditorLoadState({
		hasInflight: showsInflight,
		outboxHydrated,
		queryStatus,
		isUndecryptable: query.isError && isUndecryptableContentError(query.error)
	})
	const readOnly = deriveEditorReadOnly(note, currentUserId)

	const syncableSeed = deriveEditorSeed({ inflightLatest, queryContent: query.data })
	const reseeds = useEditorReseeds(note.uuid)
	const surfaceInput = {
		uuid: note.uuid,
		dataUpdatedAt: query.dataUpdatedAt,
		reseeds,
		shown: status === "ready",
		seed: syncableSeed,
		queryContent: query.data
	}
	const [heldSurface, setHeldSurface] = useState(() => advanceEditorSurface(null, surfaceInput))
	const surface = advanceEditorSurface(heldSurface, surfaceInput)

	if (surface !== heldSurface) {
		setHeldSurface(surface)
	}

	const remountKey = surface.key
	const seed = surface.overCap ?? syncableSeed
	const sizeReached = surface.overCap !== null
	const errorDto = query.isError ? asErrorDTO(query.error) : undefined

	// Session base hash: the hash of the content THIS editing session was seeded from, stamped onto
	// the first outbox entry of a session (buildInflightEntries) for overwrite-conflict detection. The
	// ref renews when a fresh seed arrives with no session ongoing (no inflight for this note) AND on the
	// drain edge — keying the effect on `isInflight` is load-bearing because a full drain writes the
	// just-synced content back into the cache, so the seed string is unchanged across the boundary and a
	// seed-only trigger would leave the base frozen at the mount seed. Mobile's sessionBaseHashRef.
	const sessionBaseHashRef = useRef<string | null>(null)

	useEffect(() => {
		sessionBaseHashRef.current = deriveSessionBaseHash({
			seed: syncableSeed,
			hasInflight: isInflight,
			current: sessionBaseHashRef.current
		})
	}, [note.uuid, syncableSeed, isInflight])

	// The editing session this controller owns: opened by the first local change below, closed when the
	// editor unmounts (switching notes, leaving the route). It is what keeps the content query — and so
	// the remount key — frozen across a debounce flush, which empties the outbox entry that used to
	// stand in for "the user is editing this note".
	useEffect(() => {
		return () => {
			endEditingSession(note.uuid)
			forgetTabEditor(note.uuid)
			forgetEditorReseeds(note.uuid)
			// One taken for the editor on screen during a socket drop goes with it.
			releaseNoteHold(note.uuid, "drop")
		}
	}, [note.uuid])

	// What this tab's editor shows, told apart from other tabs' edits (tabEditors.ts). A no-op until the
	// remount key moves, so the per-keystroke seed churn costs a string compare.
	const shownContent = query.data

	useEffect(() => {
		if (status === "ready") {
			seedTabEditor(note.uuid, remountKey, syncableSeed, shownContent)
			holdShownNoteForDrop(note.uuid)
		} else {
			unseedTabEditor(note.uuid)
		}
	}, [note.uuid, status, remountKey, syncableSeed, shownContent])

	// A read that left the key as it was moves no seed above: the text, a restored draft's too, builds on it.
	const confirmedText = surface.confirmed ? surface.untouched : null

	useEffect(() => {
		if (confirmedText !== null) {
			tabEditorSynced(note.uuid, confirmedText, undefined)
		}
	}, [note.uuid, confirmedText, surface.dataUpdatedAt])

	// Coalesced per-note warning that a durable persist failed (the edit lives in memory + is still
	// pushed when online, but is not safely on this device's disk). One warning per failure streak;
	// re-arms after a persist succeeds. Instance state in a ref so React Compiler cannot memoize it away.
	const persistFailureNotifiedRef = useRef(false)

	function onChange(value: string): void {
		// Defense-in-depth (as on mobile): never enqueue a read-only edit — its push is rejected
		// server-side and the entry never drains, permanently disabling the content query and wedging
		// the note. The editor is rendered read-only here anyway; this is the belt-and-braces layer.
		if (readOnly) {
			return
		}

		// From here until this editor unmounts, nothing may reseed the surface out from under the caret.
		// Ahead of the size-cap return below, because over-cap text stays on screen and needs the same
		// protection. On the OPENING edge only, cancel any content fetch already running: `enabled: false`
		// gates future fetches but never touches a running retryer, and a mount refetch that resolves now
		// would advance `dataUpdatedAt` (the remount key) under the caret. `revert: true` (the default)
		// restores the pre-fetch state, so the key does not move — the cancel-before-patch idiom sync.ts
		// already uses around its own cache writes.
		if (beginEditingSession(note.uuid)) {
			cancelCached(noteContentQueryKey(note.uuid))
		}

		const overCap = exceedsNoteSizeCap(value) ? value : null

		// Every change counts as this tab's unsaved typing, an over-cap one too: a version saved elsewhere
		// asks before it replaces the text.
		tabEditorChanged(note.uuid, value)

		if (surface.untouched !== null || surface.overCap !== overCap) {
			setHeldSurface(current => ({ ...current, untouched: null, overCap }))
		}

		// Block the ENQUEUE past the cap, never the keystroke — CodeMirror keeps the text on screen, but
		// a push of it would be server-rejected. The last under-cap content stays the outbox truth.
		if (overCap !== null) {
			return
		}

		// The outbox persists immediately (survives-window-close) and arms the 3s debounce. Surface a
		// coalesced warning if that disk write failed — mirrors the chat composer's persist-failure toast,
		// debounced across keystrokes so a sustained failure warns once, not per character. A write refused for
		// another tab's sign-out is no failure: this page is about to reload signed out.
		void sync.enqueue(note, value, tabEditorBaseHash(note.uuid) ?? sessionBaseHashRef.current).then(persisted => {
			const notice = reducePersistFailureNotice({
				persisted: persisted || signOutWritesHeld(),
				alreadyNotified: persistFailureNotifiedRef.current
			})

			persistFailureNotifiedRef.current = notice.notified

			if (notice.warn) {
				toast.error(t("noteNotSavedToDevice"))
			}
		})
	}

	return { status, fetchStatus: query.fetchStatus, errorDto, seed, remountKey, readOnly, sizeReached, onChange }
}
