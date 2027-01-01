import type { JsClientConfig, StringifiedClient } from "@filen/sdk-rs"
import type { TransferPerformanceChoice } from "@filen/shared"
import { sdkApi, threadCount } from "@/lib/sdk/client"
import { asErrorDTO, plainErrorDTO } from "@/lib/sdk/errors"
import {
	broadcastAuth,
	clearSessionOutsideKv,
	deferPendingSignOut,
	discardUnreadableSession,
	persistSession,
	resumeSession,
	SessionUnreadableError
} from "@/lib/sdk/session"
import { hasSessionOwner, setAccountDataWipe } from "@/lib/sdk/sessionOwner"
import { sweepSearchCaches } from "@/lib/sdk/searchCacheSweep"
import { parseEnvelope } from "@filen/shared/session"
import { takeSeededSession } from "@/e2e-hooks/sessionSeed"
import { kvClear, storage } from "@/lib/storage/adapter"
import { keepKeymapsAcrossWipe } from "@/lib/keymap/storage"
import { keepAnalyticsConsentAcrossWipe, loadAnalyticsConsent } from "@/lib/analytics"
import { readSignOutPending, writeSignOutPending } from "@/lib/signOutPending"
import { runLegacyWebMigration, wipeLegacyWebOnSignOut } from "@/lib/legacyWebMigration"
import { withSessionCheckHeld } from "@/lib/sdk/sessionHealth"
import { wipeImageCaches } from "@/features/shell/lib/wipeImageCaches"
import { wipePendingWatch } from "@/features/videos/lib/watchState.logic"
import { wipeSwClient } from "@/features/drive/lib/saveDownload"
import { isOpfsApiAvailable } from "@/lib/storage/capability"
import { isOpfsUnavailableError } from "@/lib/storage/errors"
import { rereadPreloadedPreferences } from "@/lib/storage/preloadedPreference"
import { useBootStore } from "@/stores/boot"
import { queryClient } from "@/queries/client"
import { restorePersistedQueries, purgePersistedQueries } from "@/queries/persist"
import { keepPatchesOnDisk } from "@/queries/persistPatched"
import { warmDriveRootUuid } from "@/queries/driveRoot"
import { log } from "@/lib/log"
import { advanceBootSplash } from "@/lib/bootSplash"
import { releaseInheritedOwedLocks, takeInheritedOwedLocks } from "@/lib/sdk/owedLocks"
import {
	getTransferPreferences,
	buildJsClientConfig,
	DEFAULT_TRANSFER_PREFERENCES,
	rememberAppliedTransferConfig
} from "@/features/settings/lib/transferConfig"
import { getArchivePreferences, buildArchiveClientConfig, DEFAULT_ARCHIVE_PREFERENCES } from "@/features/settings/lib/archiveConfig"
import { desktopBridge, isDesktopApp } from "@/lib/desktop"
import { installDesktopFileTurns } from "@/features/desktop/lib/fileTurns"
import { loadDesktopPrefs, useDesktopPrefs } from "@/features/desktop/lib/prefs"
import { desktopBootTransferConfig } from "@/features/desktop/lib/transferPrefs"
import { loadOfficeViewSettings } from "@/features/office/lib/officeViewSettings"
import { loadRibbonCollapsed } from "@/features/office/lib/ribbonSettings"
import { loadDocxFormattingMarks } from "@/features/preview/lib/docxFormattingMarks"
import { loadCodeViewSettings } from "@/features/preview/lib/codeViewSettings"
import { loadMarkdownView } from "@/features/preview/lib/markdownView"
import { loadPresentationNotesLayout } from "@/features/presentation/components/commentsPane.logic"
import { loadSidebarHidden } from "@/features/shell/lib/sidebarHidden"
import { loadOcrLanguages } from "@/features/pdf/ocr/ocrLanguagePreference"
import { loadPdfPagesRailOpen } from "@/features/pdf/pages/railOpen"
import { loadPdfOutlinePreferences } from "@/features/preview/lib/pdfOutlineOpen"
import { loadEbookTextSize } from "@/features/preview/lib/ebookTextSize"
import { loadVideoRepeat } from "@/lib/media/videoRepeat"
import { loadVideoResume } from "@/lib/media/videoResume"
import { loadSlideshowPrefs } from "@/features/preview/lib/slideshowPrefs"
import { loadComicPreferences } from "@/features/comics/lib/comicPreferences"
import { loadCollapsedChatSections } from "@/features/chats/lib/sidebarSections"
import { clearDirectoryTreeState, loadDirectoryTreeOpen } from "@/features/drive/store/useDirectoryTreeStore"
import { loadDefaultNoteType } from "@/features/notes/lib/preferences"
import { loadHistoryRetention, withHistoryWritesHeld } from "@/features/assistant/store/conversationHistory"
import { loadAssistantHidden } from "@/features/assistant/store/assistantHidden"
import { loadDriveDetailsPanelOpen } from "@/features/drive/store/useDriveDetailsPanel"

// Settled when bootSdk() finishes — on success OR failure, and never rejected. Auth-sensitive route
// guards await this before reading hasClient(): the boot kick runs before the router mounts, but
// wasm init + session resume complete asynchronously, so a guard that read hasClient() during the
// router's initial load would resolve `false` mid-boot and bounce an authed reload to /login. Guards
// must also not hang on a boot failure — the BootGate error screen owns that path, so a failed boot
// still settles this and the guard proceeds (hasClient() is false → redirect to sign-in).
let signalBootReady: () => void = () => undefined
const bootReady = new Promise<void>(resolve => {
	signalBootReady = resolve
})

export function whenBootReady(): Promise<void> {
	return bootReady
}

// The desktop shell signed out a session the server rejected with no page there to wipe its data: that sign-out becomes
// this page's to finish (true). An unreadable session, or a read that fails, is the resume's to tell.
async function takeOverRevokedSignOut(): Promise<boolean> {
	try {
		const read = await desktopBridge()?.session.get()

		if (read?.status === "absent" && read.revoked === true) {
			log.info("boot", "the session was revoked with no page open; finishing the sign-out")
			writeSignOutPending(true)

			return true
		}
	} catch (e) {
		log.warn("boot", "failed to ask for a revoked session", e)
	}

	return false
}

// Wipes what this page and its storage hold of an account, from a page that signs in or opens signed out next and is not
// reloaded in between: the rows, the caches, and what boot had read of them. Every wipe runs to the end; rejects with
// the first failure.
async function wipeAccountData(more: readonly (() => Promise<void>)[] = []): Promise<void> {
	wipePendingWatch(() => localStorage)

	const outcomes = await Promise.allSettled([
		// The accounts' keyboard shortcuts and the analytics choice survive, as in the sign-out itself.
		withHistoryWritesHeld(() => keepAnalyticsConsentAcrossWipe(() => keepKeymapsAcrossWipe(kvClear))),
		wipeImageCaches(),
		// The sign-out this may finish armed its own refusal already.
		wipeSwClient({ refuse: false }),
		...more.map(wipe => wipe())
	])

	clearDirectoryTreeState()
	await rereadPreloadedPreferences()

	const failed = outcomes.find(outcome => outcome.status === "rejected")

	if (failed !== undefined) {
		throw failed.reason
	}
}

// A sign-in as another account than the one whose data is here (sessionOwner.ts). Neither the desktop vault's clear,
// which runs the shell's sign-out, nor the previous app's data, which the sign-in may be importing.
setAccountDataWipe(() => wipeAccountData([sweepSearchCaches]))

// Finishes a sign-out the previous page did not live to complete (see signOutPending.ts): every wipe again,
// before any session could be resumed from what it left. After a sign-out that did complete, each of these
// finds next to nothing to do. The flag clears only once all of them succeeded, so a failure retries on the
// next boot, or on the next sign-in (session.ts), rather than being forgotten. False while the sign-out is still pending: whatever session a failed wipe
// left behind is the one the user signed out of, so this boot must not resume it.
// `tellOtherTabs`: the page that died never told them, and one that saw its sign-out start still runs that account
// with its writes held (signOutPending.ts) until it reloads. Never while the flag is set: each reloaded tab would
// redo the wipes and tell the others again. A sign-in's redo leaves them to its login broadcast, since the service
// worker's wipe they send would refuse the new session's handover.
async function finishPendingSignOut({ tellOtherTabs = false }: { tellOtherTabs?: boolean } = {}): Promise<boolean> {
	// Not one of the wipes that keep the flag: a cache another tab still uses stays for a later boot.
	void sweepSearchCaches()

	try {
		await wipeAccountData([clearSessionOutsideKv, wipeLegacyWebOnSignOut])
	} catch (e) {
		log.error("boot", "finishing a pending sign-out failed", asErrorDTO(e))

		return false
	}

	// Tabs restored together each get here; only the first one tells.
	const first = readSignOutPending()

	writeSignOutPending(false)

	if (tellOtherTabs && first) {
		broadcastAuth("logout", { byBoot: true })
	}

	return true
}

// A preference that can't be read applies its own default without dropping the other's, never wasm's
// built-in values: those match no preset (its transfer knobs sit far below the default one).
function readClientConfig<P, R = JsClientConfig>(name: string, read: () => Promise<P>, build: (prefs: P) => R, fallback: P): Promise<R> {
	return read().then(build, (e: unknown) => {
		log.warn("boot", `failed to read ${name} config; using defaults`, e)

		return build(fallback)
	})
}

// The page client's transfer config. In the desktop app it is the shell's Transfers card (Settings › Desktop), read
// once here into the prefs mirror the Desktop page then reuses; the web's own record is the browser's and is not read.
// Unreadable prefs apply the default preset.
function readTransferClientConfig(): Promise<{ config: JsClientConfig; preset: TransferPerformanceChoice }> {
	if (isDesktopApp()) {
		// Before any upload can start: they take their turns among the host's files at once.
		installDesktopFileTurns()

		return loadDesktopPrefs().then(() => desktopBootTransferConfig(useDesktopPrefs.getState().prefs))
	}

	return readClientConfig(
		"transfer",
		getTransferPreferences,
		prefs => ({ config: buildJsClientConfig(prefs), preset: prefs.preset }),
		DEFAULT_TRANSFER_PREFERENCES
	)
}

// A sign-out took the data's owner along, so any search cache still here is one its purge left. While an owner is
// recorded, the session ended without a sign-out (a desktop vault that only lasts one run starts every launch so): the
// cache stays with the account's other data, or the next sign-in would list the whole drive again.
async function sweepSignedOutSearchCaches(): Promise<void> {
	if (!(await hasSessionOwner())) {
		await sweepSearchCaches()
	}
}

// Resumes the persisted session into the worker and marks boot ready. Guards observe readiness via whenBootReady() and
// then read hasClient(), so the client must already be injected. Self-heals an invalid blob; a missing one just leaves
// the tab unauthed. Runs before the query-cache restore, which is gated on whether this boot is authed. False when
// the desktop vault cannot read its session: BootGate shows the recovery screen instead of the routes until a retry
// gets through. `injected`: the previous web app's session import already injected (and saved) the session.
// `signedOut`: a sign-out is still pending (its wipes failed again), so no saved session is read at all and the boot
// opens signed out.
async function resumeAndOpen(injected = false, signedOut = false): Promise<boolean> {
	let resumed: boolean

	try {
		resumed = injected || (!signedOut && (await resumeSession()))
	} catch (e) {
		if (!(e instanceof SessionUnreadableError)) {
			throw e
		}

		log.warn("boot", "the saved session is unreadable; waiting on recovery")
		useBootStore.getState().setSessionUnreadable()

		return false
	}

	// The shell may have signed the session out since the boot asked, or behind the recovery screen.
	if (!resumed && !signedOut && (await takeOverRevokedSignOut()) && !(await finishPendingSignOut({ tellOtherTabs: true }))) {
		deferPendingSignOut(() => finishPendingSignOut())
	}

	// Consumed whether or not a session resumed: the locks belong to the session the page before held, and no later
	// boot of this tab may release them with another.
	const inheritedLocks = takeInheritedOwedLocks()

	if (resumed) {
		await Promise.all([
			// Before setReady, so before the first write: a lock the page before still owed would make that write wait out
			// the server lease. Bounded; runs beside the reads below.
			releaseInheritedOwedLocks(inheritedLocks, locks => sdkApi.releaseLocks(locks)),
			(async () => {
				// Warm the query cache from disk once per boot, before the first render that reads it
				// (best-effort — never rejects; a failed restore just means an empty cache).
				await restorePersistedQueries(queryClient)
				// The drive root from the client just injected, so no listing renders before it (the root `.filen` filter).
				await warmDriveRootUuid()
			})()
		])
	} else {
		// An unauthed boot must not resurrect a leftover `<PERSIST_PREFIX>-*` row (e.g. a cross-tab
		// logout/persister-write race) into the cache, where it would flash under whatever
		// account signs in next — wipe instead of restoring.
		await purgePersistedQueries()
		// Nothing waits for it.
		void sweepSignedOutSearchCaches()
	}

	keepPatchesOnDisk()
	advanceBootSplash("session")
	useBootStore.getState().setReady()

	return true
}

// The recovery screen's two ways out of an unreadable desktop session: read it again (an unlocked keychain), or
// discard it first. False while the session is still unreadable; true once the screen is gone, and the caller then
// routes afresh, since the guards already ran as signed out. Rejects only when the discard fails, leaving the screen.
export async function retrySessionResume(discard: boolean): Promise<boolean> {
	if (discard) {
		await discardUnreadableSession()
	}

	try {
		if (!(await resumeAndOpen())) {
			return false
		}

		log.info("boot", "ready after session recovery")
	} catch (e) {
		useBootStore.getState().setError("async-runtime", asErrorDTO(e))
		log.error("boot", "session resume threw", e)
	}

	return true
}

// Drives the worker boot, reflecting each phase into the boot store. There is no separate network
// probe: the first real SDK call (session resume, login) exercises the async runtime, and a runtime
// failure in the steps below lands in the catch as an "async-runtime" boot error.
function preloadDevicePreferences(): Promise<void> {
	return Promise.all([
		loadOfficeViewSettings(),
		loadPresentationNotesLayout(),
		loadRibbonCollapsed(),
		loadDocxFormattingMarks(),
		loadCodeViewSettings(),
		loadMarkdownView(),
		loadSidebarHidden(),
		loadOcrLanguages(),
		loadPdfPagesRailOpen(),
		loadPdfOutlinePreferences(),
		loadEbookTextSize(),
		loadVideoRepeat(),
		loadVideoResume(),
		loadSlideshowPrefs(),
		loadComicPreferences(),
		loadCollapsedChatSections(),
		loadDirectoryTreeOpen(),
		loadHistoryRetention(),
		loadAssistantHidden(),
		loadDriveDetailsPanelOpen()
	]).then(() => undefined)
}

export async function bootSdk(): Promise<void> {
	const { setBooting, setError } = useBootStore.getState()
	setBooting()
	try {
		const result = await sdkApi.boot({ threads: threadCount() })
		if (!result.ok) {
			setError(result.reason, plainErrorDTO(result.detail))
			log.error("boot", `${result.reason}: ${result.detail}`)
			return
		}
		advanceBootSplash("engine")
		// Cheap capability pre-check BEFORE storage() below joins leader election (@/lib/storage/leader) —
		// catches a browser with no OPFS API at all (Firefox private windows, unsupported/old browsers)
		// uniformly, for EVERY tab, independent of leader/follower role. Without this, only the LEADER
		// tab's open() throwing (the try/catch right below) ever surfaces `opfs`: a FOLLOWER racing
		// during that window has no open() call of its own to fail — it just times out generically 10s
		// later ("no db leader after 10s") and falls through to this function's async-runtime catch
		// instead. Short-circuits (via `return`) before storage() ever runs, so a browser that fails
		// this check can never also hit the open()-throws branch below — no double-error.
		//
		// Does NOT catch a present-but-broken API: the SAH-pool VFS db.worker.ts opens additionally
		// needs createSyncAccessHandle (dedicated-worker-only; see @/lib/storage/capability), which this
		// cheap check can't probe — e.g. Playwright's bundled WebKit still exposes getDirectory but
		// fails to actually open a pool. That case stays the open()-throws branch's job, so a follower
		// racing THAT specific failure still hits the generic 10s timeout — a residual gap, but mostly a
		// test-harness artifact: real browsers are all-or-nothing on the OPFS API itself.
		if (!isOpfsApiAvailable()) {
			setError("opfs", plainErrorDTO("navigator.storage.getDirectory unavailable"))
			log.error("boot", "opfs unavailable (capability pre-check)")
			return
		}
		// OPFS is a hard boot requirement — probed here as its own explicit step so a failure maps to
		// the dedicated `opfs` reason immediately, rather than surfacing later as a generic
		// async-runtime failure the first time resumeSession/restorePersistedQueries below happens to
		// touch storage lazily.
		try {
			await storage()
		} catch (e) {
			if (!isOpfsUnavailableError(e)) {
				throw e
			}
			setError("opfs", asErrorDTO(e))
			log.error("boot", "opfs unavailable", e)
			return
		}
		advanceBootSplash("storage")
		// Before anything reads what the signed-out account left.
		await takeOverRevokedSignOut()
		// A sign-out whose wipes failed again: this boot opens signed out instead of resuming what they left, and the next
		// sign-in redoes them before it saves its session.
		let signedOut = readSignOutPending() && !(await finishPendingSignOut({ tellOtherTabs: true }))

		if (signedOut) {
			deferPendingSignOut(() => finishPendingSignOut())
		}
		// This device's view settings (the editors', the shell's hidden sidebar), read before anything renders (lib/storage/preloadedPreference.ts): a
		// document opens with them from its first render. Alongside the client config below; never fails boot.
		const devicePreferences = preloadDevicePreferences()
		// Apply the persisted transfer config (Advanced settings; the Desktop page's Transfers card in the desktop app) and archive codec memory BEFORE the
		// worker ever builds a client: every client is built from it (see sdk.worker.ts's `clientConfig`), and the
		// archive codec memory has no live setter, so this must land before resumeSession/login's first
		// UnauthClient. A transfer change later reaches the running client through its live setters. Never
		// blocks boot on failure — an unreadable preference applies its default, and a failed apply leaves
		// the worker on wasm's own defaults.
		try {
			const [transfer, archive] = await Promise.all([
				readTransferClientConfig(),
				readClientConfig("archive", getArchivePreferences, buildArchiveClientConfig, DEFAULT_ARCHIVE_PREFERENCES)
			])

			rememberAppliedTransferConfig(transfer.config, transfer.preset)
			await sdkApi.setClientConfig({ ...transfer.config, ...archive })
		} catch (e) {
			log.warn("boot", "failed to apply client config; using defaults", e)
		}
		// The previous web app's session, on the first boot after the switch (after the client config, which the client
		// it injects is built with). Never after a sign-out this boot could not finish. A dead session it finds is its
		// own business, not a sign-out.
		let injected = readSignOutPending() ? false : await withSessionCheckHeld(() => runLegacyWebMigration())
		// The default note type (the notes sidebar's type marks, a new note's type) once the migration above may have
		// imported the previous app's, so the value held for this session is the one it stored.
		const defaultNoteType = loadDefaultNoteType()
		// The analytics choice likewise (the previous app's is imported above), so a visitor who chose is never asked again.
		const analyticsConsent = loadAnalyticsConsent()
		// E2E only: the harness serves the session through a page binding rather than the login form.
		// Persisting it before the resume below makes the very first load already authed, so the route
		// guards never see an unauthed state and no navigation is needed to correct one.
		if (import.meta.env.VITE_E2E === "1") {
			const seeded = await takeSeededSession()
			if (seeded !== null) {
				await persistSession(parseEnvelope(seeded) as StringifiedClient)
				injected = false
				// The session resumed is the one just seeded, never one a sign-out left.
				signedOut = false
			}
		}
		await Promise.all([devicePreferences, defaultNoteType, analyticsConsent])
		// The tree map a failed wipe left is the signed-out account's: the next sign-in navigates without a reload, so
		// it must not start from it (memory only; the deferred sign-out wipes the row).
		if (signedOut) {
			clearDirectoryTreeState()
		}
		if (await resumeAndOpen(injected, signedOut)) {
			log.info("boot", `ready (${String(result.threads)} threads)`)
		}
	} catch (e) {
		setError("async-runtime", asErrorDTO(e))
		log.error("boot", "boot/probe threw", e)
	} finally {
		// Every exit path settles the gate: ready, boot-not-ok, a thrown boot or an unreadable desktop session (whose
		// guards then see no client) — guards never hang.
		signalBootReady()
	}
}
