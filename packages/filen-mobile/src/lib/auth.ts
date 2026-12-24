import {
	type JsClientInterface,
	type StringifiedClient,
	UnauthJsClient,
	type UnauthJsClientInterface,
	type JsClientConfig,
	type ChangePasswordParams,
	ErrorKind
} from "@filen/sdk-rs"
import {
	getResolvedTransferConfig,
	buildJsClientConfig,
	bandwidthKbpsToSdkArg,
	uploadLimitForConfig,
	resolveTransferValues,
	DEFAULT_RESOLVED_TRANSFER_CONFIG
} from "@/features/settings/transferConfig"
import { filesAtOnceOf, type TransferPerformanceChoice, type FilesAtOnceOverride } from "@filen/shared"
import secureStore, { useSecureStore } from "@/lib/secureStore"
import { useEffect, useState } from "react"
import transfers from "@/features/transfers/transfers"
import cameraUpload from "@/features/cameraUpload/cameraUpload"
import cameraUploadState from "@/features/cameraUpload/cameraUploadState"
import { unregisterBackgroundSync } from "@/features/cameraUpload/backgroundTask"
import fileProvider from "@/features/settings/fileProvider"
import transferSidecar from "@/features/settings/transferSidecar"
import homeScreenShortcuts from "@/features/homeScreen/homeScreenShortcuts"
import sqlite from "@/lib/sqlite"
import audio from "@/features/audio/audio"
import offline from "@/features/offline/offline"
import offlineSync from "@/features/offline/offlineSync"
import { sync as chatsSync } from "@/features/chats/components/sync"
import { sync as notesSync } from "@/features/notes/components/sync"
import notesOffline from "@/features/notes/notesOffline"
import cache from "@/lib/cache"
import { clearSortCaches } from "@/lib/sort"
import fileKindVerdicts from "@/lib/fileKindVerdicts"
import fileCache from "@/lib/fileCache"
import rawPreviewCache from "@/lib/rawPreviewCache"
import audioCache from "@/features/audio/audioCache"
import thumbnails from "@/lib/thumbnails"
import sandboxCache from "@/lib/sandboxCache"
import { sweepTmpDir } from "@/lib/tmp"
import { createAbortError } from "@/lib/sharedTask"
import { clearCaptures } from "@/lib/captures"
import logger from "@/lib/logger"
import { queryClientPersisterKv } from "@/queries/client"
import driveSearch from "@/features/drive/driveSearch"
import useDriveClipboardStore from "@/features/drive/store/useDriveClipboard.store"
import socketCreateBatcher from "@/features/drive/socketCreateBatcher"
import events from "@/lib/events"
import { reloadAppAsync } from "expo"
import { isEqual } from "es-toolkit"
import { initTls } from "@/modules/filen-net"
import reachability, { type ProbeOutcome } from "@/lib/reachability"
import { classifyReachabilityProbeError, unwrapSdkError } from "@/lib/sdkErrors"

const RELOAD_RETRY_DELAY = 1000
const RELOAD_MAX_ATTEMPTS = 5
// How long sign-out waits for running copies to hand back their reports.
const COPY_SETTLE_WAIT_MS = 6000
// After an in-app password change settles, its own PasswordChanged socket events are still arriving.
const PASSWORD_CHANGE_GRACE_MS = 15_000
const SESSION_PROBE_TIMEOUT_MS = 15_000

export type SessionProbeOutcome = "valid" | "ended" | "unknown"

class Auth {
	private authedClient: JsClientInterface | null = null
	public readonly stringifiedClientStorageKey: string = "stringifiedClient"
	private unauthedClient: UnauthJsClientInterface | null = null
	// The stringified config the CURRENT clients were built from — setSdkClients' same-input
	// fast path. null whenever the clients were replaced outside setSdkClients (login) or torn
	// down (logout), so the next setSdkClients always reconstructs.
	private lastStringifiedClient: StringifiedClient | null = null
	private logoutPromise: Promise<void> | null = null
	private passwordChangesInFlight = 0
	private passwordChangeSettledAt = 0
	private passwordChangesStarted = 0
	private passwordChangeWaiters: (() => void)[] = []
	private sessionProbe: Promise<SessionProbeOutcome> | null = null
	private clientsReadyResolve: (() => void) | null = null
	private clientsReady: Promise<void> = new Promise(resolve => {
		this.clientsReadyResolve = resolve
	})
	// SDK transfer config from user prefs (More → Advanced). Mutable: defaulted to the `balanced`
	// preset + unlimited bandwidth, refreshed by loadTransferConfig() at boot (setup.ts) so the
	// existing construction sites below read fresh values without change. See transferConfig.ts.
	public maxIoMemoryUsage: number = DEFAULT_RESOLVED_TRANSFER_CONFIG.maxIoMemoryUsage
	public maxParallelRequests: number = DEFAULT_RESOLVED_TRANSFER_CONFIG.maxParallelRequests
	public jsClientBaseConfig: JsClientConfig = buildJsClientConfig(DEFAULT_RESOLVED_TRANSFER_CONFIG)

	// Every SDK client is built here, so the platform TLS verifier is initialized before the first
	// connection on every path (launch, sign-in, register, password reset). A no-op after the first
	// success; a failure is logged once and left to the SDK, which then fails its connections closed.
	private tlsInitFailureLogged = false

	private createUnauthedClient(): UnauthJsClientInterface {
		if (!initTls() && !this.tlsInitFailureLogged) {
			this.tlsInitFailureLogged = true

			logger.error("auth", "platform TLS verifier init failed")
		}

		return UnauthJsClient.fromConfig(this.jsClientBaseConfig)
	}

	public async isAuthed(): Promise<
		| {
				isAuthed: false
		  }
		| {
				isAuthed: true
				stringifiedClient: StringifiedClient
		  }
	> {
		const stringifiedClient = await secureStore.get<StringifiedClient>(this.stringifiedClientStorageKey)

		return stringifiedClient !== null
			? {
					isAuthed: true,
					stringifiedClient
				}
			: {
					isAuthed: false
				}
	}

	private notifyClientsReady(): void {
		if (!this.clientsReadyResolve) {
			return
		}

		this.clientsReadyResolve()

		this.clientsReadyResolve = null
	}

	/**
	 * Re-arm clientsReady with a fresh unresolved promise + resolver, so a getSdkClients() after the
	 * clients are gone waits for the next setSdkClients()/login(). While a logout runs it rejects instead.
	 */
	private armClientsReady(): void {
		this.clientsReady = new Promise(resolve => {
			this.clientsReadyResolve = resolve
		})
	}

	/**
	 * Best-effort uniffiDestroy of an SDK client handle. The exported interfaces don't declare
	 * uniffiDestroy (only the concrete JsClient/UnauthJsClient classes do, via UniffiAbstractObject),
	 * so cast to the structural shape and swallow failures — a destroy error must not abort teardown.
	 */
	private destroyClient(client: JsClientInterface | UnauthJsClientInterface | null): void {
		if (!client) {
			return
		}

		try {
			;(client as unknown as { uniffiDestroy: () => void }).uniffiDestroy()
		} catch (e) {
			logger.warn("auth", "uniffiDestroy failed — native handle leaked", { err: e })
		}
	}

	/**
	 * Quiesce the SDK clients right before an intentional JS reload (login flow's
	 * reloadAppAsync). uniffi handles have no GC — the reload kills the JS proxies but
	 * leaks the Rust Arcs (reqwest pool, rate limiter, tokio resources) unless they are
	 * destroyed first; the post-reload boot constructs fresh clients from the persisted
	 * config. clientsReady is re-armed so any straggler getSdkClients() in the doomed
	 * pre-reload window parks quietly instead of throwing. Mirrors doLogout's teardown.
	 */
	public prepareForReload(): void {
		// Login-flow reload — no drive search is open yet, so this is a no-op in practice; fired
		// (not awaited) for robustness so a live search's worker is released before the reload.
		void driveSearch.closeActive()

		this.destroyClient(this.authedClient)
		this.destroyClient(this.unauthedClient)

		this.authedClient = null
		this.unauthedClient = null
		this.lastStringifiedClient = null

		this.armClientsReady()
	}

	/**
	 * Undo prepareForReload after reloadAppAsync itself threw: the process keeps running with
	 * the credentials already persisted, so rebuild the destroyed clients and resolve the
	 * re-armed clientsReady — otherwise every getSdkClients() parks on the latch forever and
	 * the authenticated UI hangs until a manual restart.
	 */
	public async recoverAfterFailedReload(): Promise<void> {
		const authed = await this.isAuthed()

		if (!authed.isAuthed || !authed.stringifiedClient) {
			return
		}

		await this.setSdkClients(authed.stringifiedClient)
	}

	public async setSdkClients(stringifiedClient: StringifiedClient): Promise<{
		authedClient: JsClientInterface
		unauthedClient: UnauthJsClientInterface
	}> {
		// Same-input fast path: a second setup() in the same process
		// (an iOS cold background launch runs the task body's setup AND RootLayout's; a warm
		// Android process re-runs setup per WorkManager fire) re-reads the SAME stored blob.
		// Reconstructing would uniffiDestroy handles that in-flight work captured via
		// getSdkClients() mid-call. Reconstruction is only needed when the credentials
		// actually changed (login / changePassword persist a new blob).
		if (
			this.authedClient &&
			this.unauthedClient &&
			this.lastStringifiedClient !== null &&
			isEqual(this.lastStringifiedClient, stringifiedClient)
		) {
			return {
				authedClient: this.authedClient,
				unauthedClient: this.unauthedClient
			}
		}

		// Destroy any handles we are about to orphan so the native Arcs (reqwest pool,
		// rate limiter, tokio resources, socket) are reclaimed deterministically instead
		// of leaning on GC finalization. Mirrors the guarded pattern register() uses.
		this.destroyClient(this.authedClient)
		this.destroyClient(this.unauthedClient)

		this.unauthedClient = this.createUnauthedClient()
		this.authedClient = this.unauthedClient.fromStringified({
			...stringifiedClient,
			maxIoMemoryUsage: this.maxIoMemoryUsage,
			maxParallelRequests: this.maxParallelRequests
		})
		this.lastStringifiedClient = stringifiedClient

		// On launch this runs with the value just read from secureStore, and the only fields this write
		// would change are the two overrides below — which nothing reads back from disk (the SDK re-injects
		// the in-memory constants above). Skip the redundant AES-GCM encrypt + atomic file rewrite unless a
		// migration is actually needed: the stored overrides are absent (old install) or differ from the
		// current constants. login()/changePassword persist new credentials via their own paths.
		if (
			stringifiedClient.maxIoMemoryUsage !== this.maxIoMemoryUsage ||
			stringifiedClient.maxParallelRequests !== this.maxParallelRequests
		) {
			await this.saveStringifiedClientToSecureStorage(stringifiedClient)
		}

		this.notifyClientsReady()

		return {
			authedClient: this.authedClient,
			unauthedClient: this.unauthedClient
		}
	}

	/**
	 * The live clients, waiting for them at launch and around the login reload. Rejects with an AbortError
	 * once a running logout has taken them: nothing brings them back before its reload, and a caller waiting
	 * inside a store's clear barrier would block the wipe forever.
	 */
	public async getSdkClients(): Promise<{
		authedSdkClient: JsClientInterface
		unauthedSdkClient: UnauthJsClientInterface
	}> {
		if (this.authedClient && this.unauthedClient) {
			return {
				authedSdkClient: this.authedClient,
				unauthedSdkClient: this.unauthedClient
			}
		}

		if (this.logoutPromise) {
			throw createAbortError()
		}

		await this.clientsReady

		if (!this.authedClient || !this.unauthedClient) {
			if (this.logoutPromise) {
				throw createAbortError()
			}

			logger.error("auth", "SDK clients null after clientsReady resolved — invariant violation", {
				hasAuthed: !!this.authedClient,
				hasUnauthed: !!this.unauthedClient
			})

			throw new Error("SDK clients not initialized after clientsReady resolved")
		}

		return {
			authedSdkClient: this.authedClient,
			unauthedSdkClient: this.unauthedClient
		}
	}

	/**
	 * Re-read the persisted transfer prefs and refresh the in-memory SDK config. Called at boot
	 * (setup.ts) before the client is built, and on a fresh login. A change while signed in goes
	 * through applyTransferPerformance instead.
	 */
	public async loadTransferConfig(): Promise<void> {
		const resolved = await getResolvedTransferConfig()

		this.jsClientBaseConfig = buildJsClientConfig(resolved)
		this.maxIoMemoryUsage = resolved.maxIoMemoryUsage
		this.maxParallelRequests = resolved.maxParallelRequests
	}

	/**
	 * Apply upload/download bandwidth caps (KB/s; null/undefined = unlimited) to the LIVE authed
	 * client immediately, and mirror them into jsClientBaseConfig so a same-session rebuild keeps
	 * them. No-op (config-only) when logged out. Never throws — a failure just means it applies on
	 * the next launch (the value is already persisted by the caller).
	 */
	public async applyBandwidthLimits(uploadKbps: number | null | undefined, downloadKbps: number | null | undefined): Promise<void> {
		this.jsClientBaseConfig = {
			...this.jsClientBaseConfig,
			uploadBandwidthKilobytesPerSec: uploadLimitForConfig(uploadKbps),
			downloadBandwidthKilobytesPerSec: downloadKbps ?? undefined
		}

		if (!this.authedClient) {
			return
		}

		try {
			await this.authedClient.setBandwidthLimits(bandwidthKbpsToSdkArg(uploadKbps), bandwidthKbpsToSdkArg(downloadKbps))
		} catch (e) {
			logger.warn("auth", "applyBandwidthLimits failed — will apply on next launch", { err: e })
		}
	}

	/**
	 * Apply a transfer performance choice (chunk concurrency + file-IO memory budget, and the files-at-once cap
	 * when it is on Auto) to the LIVE authed client, and mirror it into the config later constructions read. The
	 * authed and unauthed clients share state, so one call covers both. No-op (config-only) when logged out.
	 * Never throws — a failure just means it applies on the next launch (the caller already persisted it).
	 */
	public async applyTransferPerformance(
		choice: TransferPerformanceChoice,
		customConcurrency: number,
		filesAtOnce: FilesAtOnceOverride | undefined
	): Promise<void> {
		const resolved = resolveTransferValues(choice, customConcurrency)

		this.jsClientBaseConfig = {
			...this.jsClientBaseConfig,
			concurrency: resolved.concurrency,
			fileIoMemoryBudget: resolved.fileIoMemoryBudget
		}
		this.maxIoMemoryUsage = resolved.maxIoMemoryUsage
		this.maxParallelRequests = resolved.maxParallelRequests

		const filesAtOnceApplied = this.applyFilesAtOnce(choice, filesAtOnce)

		if (!this.authedClient) {
			await filesAtOnceApplied

			return
		}

		try {
			await Promise.all([
				this.authedClient.setConcurrency(resolved.concurrency),
				this.authedClient.setFileIoMemoryBudget(resolved.fileIoMemoryBudget)
			])
		} catch (e) {
			logger.warn("auth", "applyTransferPerformance failed — will apply on next launch", { err: e, choice, customConcurrency })
		}

		await filesAtOnceApplied
	}

	/**
	 * Apply the files-at-once cap a choice and its override resolve to: mirrored into the config, sent to the LIVE
	 * authed client when it changed, and synced to the providers' transfers.json. Never throws.
	 */
	public async applyFilesAtOnce(choice: TransferPerformanceChoice, filesAtOnce: FilesAtOnceOverride | undefined): Promise<void> {
		const max = filesAtOnceOf(choice, filesAtOnce)
		const changed = max !== this.jsClientBaseConfig.maxConcurrentFiles

		this.jsClientBaseConfig = {
			...this.jsClientBaseConfig,
			maxConcurrentFiles: max
		}

		if (!this.authedClient) {
			return
		}

		// On every call, not only on a change: it skips an unchanged file and retries a write that failed.
		this.syncTransferSidecar()

		if (!changed) {
			return
		}

		try {
			await this.authedClient.setMaxConcurrentFiles(max)
		} catch (e) {
			logger.warn("auth", "applyFilesAtOnce failed — will apply on next launch", { err: e, max })
		}
	}

	/**
	 * Hand the current files-at-once cap to the File/Documents Provider (transfers.json beside auth.json). Writes
	 * only when the file holds another value. Called at boot when signed in and on every change; logout deletes it.
	 */
	public syncTransferSidecar(): void {
		transferSidecar.write(this.jsClientBaseConfig.maxConcurrentFiles ?? 0)
	}

	/**
	 * Synchronous, non-reactive read of the signed-in user's id — for non-React callers (the socket
	 * dispatcher) that need to tell their own writes apart from another device's without awaiting a
	 * secureStore round trip. React callers keep using `useStringifiedClient()`.
	 *
	 * Null until `setSdkClients` has run in this process. Callers must treat null as "unknown", never
	 * as "not me": the safe reading of an unattributable event is that it came from elsewhere.
	 */
	public currentUserId(): StringifiedClient["userId"] | null {
		return this.lastStringifiedClient?.userId ?? null
	}

	public async saveStringifiedClientToSecureStorage(stringifiedClient: StringifiedClient): Promise<void> {
		const payload = {
			...stringifiedClient,
			maxIoMemoryUsage: this.maxIoMemoryUsage,
			maxParallelRequests: this.maxParallelRequests
		}

		await secureStore.set(this.stringifiedClientStorageKey, payload)

		// Keep the setSdkClients fast-path fingerprint in sync with what we just persisted. Otherwise
		// an in-place credential change (changePassword persists a fresh blob HERE without going
		// through setSdkClients) leaves lastStringifiedClient holding the boot-time blob — so the next
		// warm background setup() re-run reads the new blob, sees isEqual=false, and REBUILDS the
		// client, destroying the live handle that socket.tsx / http.tsx still hold via useSdkClients
		// (which does not react to swaps) → "Raw pointer value was null" on the next foreground. The
		// live client was already mutated in place by changePassword, so no rebuild is warranted.
		// Set after the write so a failed persist doesn't desync the fingerprint from disk.
		this.lastStringifiedClient = payload
	}

	/**
	 * Changes the password on the live client and persists the rotated credentials. The SDK swaps in the
	 * new API key before its last request (the key pair update), so the live client is persisted even when
	 * that request fails: the old key is revoked by then.
	 */
	public async changePassword(params: ChangePasswordParams): Promise<void> {
		const { authedSdkClient } = await this.getSdkClients()

		this.passwordChangesInFlight++
		this.passwordChangesStarted++

		try {
			let changeError: unknown = null

			try {
				await authedSdkClient.changePassword(params)
			} catch (e) {
				changeError = e
			}

			const next = await authedSdkClient.toStringified()

			if (changeError === null || next.apiKey !== this.lastStringifiedClient?.apiKey) {
				try {
					await this.saveStringifiedClientToSecureStorage(next)
				} catch (e) {
					logger.error("auth", "failed to persist credentials after password change", { err: e })

					throw changeError ?? e
				}

				await this.refreshFileProviderCredentials()
			}

			if (changeError !== null) {
				throw changeError
			}
		} finally {
			this.passwordChangesInFlight--
			this.passwordChangeSettledAt = Date.now()

			if (this.passwordChangesInFlight === 0) {
				for (const resolve of this.passwordChangeWaiters.splice(0)) {
					resolve()
				}
			}
		}
	}

	// The File/Documents Provider holds its own copy of the API key, revoked by a password change.
	private async refreshFileProviderCredentials(): Promise<void> {
		try {
			if (await fileProvider.enabled()) {
				await fileProvider.enable()
			}
		} catch (e) {
			logger.error("auth", "file provider credential refresh after password change failed", { err: e })
		}
	}

	// True while a password change made in this app is running, and briefly after: its own PasswordChanged
	// socket events (sent to the old and the new key) must not end the session.
	public isOwnPasswordChangeRecent(): boolean {
		return this.passwordChangesInFlight > 0 || Date.now() - this.passwordChangeSettledAt < PASSWORD_CHANGE_GRACE_MS
	}

	/**
	 * One cheap authenticated read (a single request, nothing to decrypt) telling whether the server still
	 * accepts this session's API key. "unknown" when it could not tell: offline, timed out, signing out.
	 * One request for everyone asking at the same time.
	 */
	public probeSession(): Promise<SessionProbeOutcome> {
		this.sessionProbe ??= this.probeOutsidePasswordChange().finally(() => {
			this.sessionProbe = null
		})

		return this.sessionProbe
	}

	// The server revokes the old key before a password change made here gets the new one, so a request sent
	// meanwhile is refused although the session goes on. An answer that overlapped a change says nothing about
	// the key held after it, so it is asked for again.
	private async probeOutsidePasswordChange(): Promise<SessionProbeOutcome> {
		for (;;) {
			while (this.passwordChangesInFlight > 0) {
				await new Promise<void>(resolve => this.passwordChangeWaiters.push(resolve))
			}

			const changesStarted = this.passwordChangesStarted
			const outcome = await this.sendSessionProbe()

			if (changesStarted === this.passwordChangesStarted) {
				return outcome
			}
		}
	}

	private async sendSessionProbe(): Promise<SessionProbeOutcome> {
		const client = this.authedClient

		if (this.logoutPromise || !client) {
			return "unknown"
		}

		const controller = new AbortController()
		const timeout = setTimeout(() => controller.abort(), SESSION_PROBE_TIMEOUT_MS)

		try {
			await client.getAllChatsUnreadCount({ signal: controller.signal })

			return "valid"
		} catch (e) {
			return unwrapSdkError(e)?.kind() === ErrorKind.Unauthenticated ? "ended" : "unknown"
		} finally {
			clearTimeout(timeout)
		}
	}

	public async login(...params: Parameters<UnauthJsClientInterface["login"]>): Promise<JsClientInterface> {
		// Destroy the handles we are about to replace (the login screen calls login() repeatedly —
		// wrong-password retries, the second attempt after the 2FA prompt) so each fromConfig() Arc
		// is reclaimed instead of orphaned. Mirrors the guarded pattern register() uses.
		this.destroyClient(this.authedClient)
		this.destroyClient(this.unauthedClient)

		this.authedClient = null
		this.lastStringifiedClient = null

		const unauthedClient = this.createUnauthedClient()

		this.unauthedClient = unauthedClient

		try {
			this.authedClient = await unauthedClient.login(...params)
		} catch (e) {
			logger.error("auth", "login SDK call failed", { err: e })

			this.destroyClient(unauthedClient)

			this.unauthedClient = null

			throw e
		}

		if (!this.authedClient) {
			throw new Error("Login failed, authed client is null")
		}

		try {
			await this.saveStringifiedClientToSecureStorage(await this.authedClient.toStringified())
		} catch (e) {
			logger.error("auth", "failed to persist credentials after login", { err: e })

			throw e
		}

		this.notifyClientsReady()

		return this.authedClient
	}

	public async register(params: Parameters<UnauthJsClientInterface["register"]>[0]): Promise<void> {
		if (!this.unauthedClient) {
			this.unauthedClient = this.createUnauthedClient()
		}

		await this.unauthedClient.register(params)
	}

	public async startPasswordReset(email: string): Promise<void> {
		if (!this.unauthedClient) {
			this.unauthedClient = this.createUnauthedClient()
		}

		await this.unauthedClient.startPasswordReset(email)
	}

	public async resendConfirmationEmail(email: string): Promise<void> {
		if (!this.unauthedClient) {
			this.unauthedClient = this.createUnauthedClient()
		}

		await this.unauthedClient.resendRegistrationConfirmation(email)
	}

	/**
	 * Asks the signed-in client's socket to reconnect now instead of waiting out its backoff
	 * (src/lib/reachability.ts calls it when the network may be back). Signed out, signing out or not set
	 * up yet, there is no socket to wake. The SDK call never rejects.
	 */
	public reconnectSocket(): void {
		if (this.logoutPromise || !this.authedClient) {
			return
		}

		this.authedClient.reconnectSocket().catch((e: unknown) => {
			logger.warn("auth", "reconnectSocket failed", { error: e })
		})
	}

	/**
	 * The reachability probe (src/lib/reachability.ts): the SDK's health check, one unauthenticated
	 * request without retries, so Filen's certificate is checked by the same verifier as all real
	 * traffic and the answer is the network's state now. Sent through the session's unauthed client,
	 * whose connections real traffic reuses.
	 * Signed in but not set up yet (launch), it sends nothing rather than build a client setup would
	 * replace at once; signed out, it builds the unauthed client sign-in would build anyway.
	 */
	public async probeReachability(signal: AbortSignal): Promise<ProbeOutcome> {
		// Signing out: the clients are being destroyed and the process reloads next.
		if (this.logoutPromise) {
			return "inconclusive"
		}

		let client = this.unauthedClient

		if (!client) {
			if ((await this.isAuthed()).isAuthed) {
				return "inconclusive"
			}

			// Re-read after the await: setup or sign-in may have built one meanwhile.
			client = this.unauthedClient ?? (this.unauthedClient = this.createUnauthedClient())
		}

		try {
			await client.health({ signal })

			return "reachable"
		} catch (e) {
			return classifyReachabilityProbeError(e)
		}
	}

	/**
	 * Whether this process holds a signed-in session that is not being logged out: false from the first moment of a
	 * logout (before any wipe), so a late settings write cannot outlive it.
	 */
	public isSessionActive(): boolean {
		return this.logoutPromise === null && this.lastStringifiedClient !== null
	}

	public async logout(): Promise<void> {
		if (this.logoutPromise) {
			await this.logoutPromise

			return
		}

		this.logoutPromise = this.doLogout().finally(() => {
			this.logoutPromise = null
		})

		await this.logoutPromise
	}

	private async doLogout(): Promise<void> {
		logger.info("auth", "logout started")

		// Phase 1 — stop background producers. allSettled so one failure never aborts the wipe.
		const phase1 = await Promise.allSettled([
			unregisterBackgroundSync(),
			audio.stop(),
			// Disable the provider (deletes auth.json), then purge its DEK so no key material outlives
			// the session.
			fileProvider.disable().finally(() => fileProvider.purgeKey()),
			// The launcher keeps the shortcuts, so take this account's names off them.
			homeScreenShortcuts.hideLabelsForLogout()
		])

		for (const result of phase1) {
			if (result.status === "rejected") {
				logger.warn("auth", "logout phase-1 teardown failed", { index: phase1.indexOf(result), err: String(result.reason) })
			}
		}

		// Component-land teardown (gallery video players → closes any live PiP window; the shell socket
		// drops its listener) before the clients they use are destroyed. Event-based so lib/auth never
		// imports native-backed component modules.
		events.emit("logout")

		// Phase 2 — cancel in-flight work (synchronous aborts). These trip the abort signals the SDK
		// calls below were issued with, so awaiting them next observes settled cancellations. The session
		// epoch moves first, so a copy settling during the wipe makes no listing, cache or account write.
		try {
			transfers.endSession()
			transfers.cancelAll()
			cameraUpload.cancel()
			chatsSync.cancel()
			notesSync.cancel()
			notesOffline.cancel()
			offlineSync.cancel()
			offline.cancel()
		} catch (e) {
			logger.warn("auth", "logout phase-2 cancel threw", { err: e })
		}

		// A cancelled copy still returns its report (the SDK drops a job that ignores the cancel after
		// 5 s); its handles must be released before the client they belong to is destroyed below.
		await transfers.awaitCopiesSettled(COPY_SETTLE_WAIT_MS)

		// Phase 3 — snapshot the SDK clients, then immediately null the fields and re-arm clientsReady
		// BEFORE any further await. A getSdkClients() from here on must reject rather than be handed a
		// client whose persisted credentials are about to be erased.
		const authedClient = this.authedClient
		const unauthedClient = this.unauthedClient

		this.authedClient = null
		this.unauthedClient = null
		this.lastStringifiedClient = null

		// Wakes callers still waiting from before the logout (a launch or login that never got its clients);
		// they reject.
		this.notifyClientsReady()
		this.armClientsReady()

		// Phase 3.5 — close the cache search BEFORE destroying the client. close() releases the
		// worker's socket listener + read connection (client-bound) and then we delete the cache DB
		// (decrypted names at rest). Must precede Phase 4 — destroyClient tears down the socket the
		// worker shares. allSettled-style isolation: never let a teardown failure abort the wipe.
		try {
			await driveSearch.teardownOnLogout()
		} catch (e) {
			logger.error("auth", "driveSearch teardown failed during logout", { err: e })
		}

		// Phase 4 — destroy the native handles AFTER cancellations settled (avoid use-after-destroy).
		// The socket outlives this: its listener handle holds the connection, and events already queued
		// for JS still arrive. The shell socket drops its listener, and ignores every event, from the
		// "logout" event above.
		this.destroyClient(authedClient)
		this.destroyClient(unauthedClient)

		// Socket creates still queued for a batched write belong to the ended session: dropped before the
		// wipe, and the batcher takes none after it until the reload.
		socketCreateBatcher.discard()

		// Phase 5 — wipe the session-scoped decrypted metadata from memory BEFORE the SQLite wipe.
		// cache.clear() empties the in-memory uuid maps + secureStore mirror and resets rootUuid; the
		// kv rows themselves die in Phase 6's DELETE FROM kv.
		try {
			cache.clear()
		} catch (e) {
			logger.error("auth", "in-memory cache clear failed during logout", { err: e })
		}

		// The drive clipboard holds decrypted items of this account.
		useDriveClipboardStore.getState().clear()

		// File-kind verdicts are this account's: memory forgotten here, kv rows in Phase 6, and no write after.
		fileKindVerdicts.clearForLogout()

		// Sort memo caches key on decrypted names — same session-scoped wipe as cache.clear().
		try {
			clearSortCaches()
		} catch (e) {
			logger.error("auth", "sort cache clear failed during logout", { err: e })
		}

		// Camera-upload ledger is account-scoped; the locked latch stops a worker-tail write from
		// re-inserting into the next account's shield after the wipe.
		try {
			cameraUploadState.clearForLogout()
		} catch (e) {
			logger.error("auth", "camera-upload ledger clear failed during logout", { err: e })
		}

		// Same contract for the offline-notes ledger: account-scoped, and its latch stops a pass
		// still unwinding from re-inserting rows after the kv wipe below.
		try {
			notesOffline.clearForLogout()
		} catch (e) {
			logger.error("auth", "offline-notes ledger clear failed during logout", { err: e })
		}

		// Unsent chat messages and note edits: closed, or a pass started after the cancel above writes them
		// back after the kv wipe.
		try {
			chatsSync.clearForLogout()
			notesSync.clearForLogout()
		} catch (e) {
			logger.error("auth", "outbox close failed during logout", { err: e })
		}

		// Drop the query persister's in-memory buffer and dirty sets BEFORE the kv wipe below, and close it
		// until the reload. Its writes go through executeBatch, which bypasses sqlite's clearGeneration
		// guard, so any later update (a socket event, a copy's trash still running past the wait above, a
		// query settling, the background flush) would otherwise re-insert rows AFTER the DELETE, where the
		// next boot's restore picks them up.
		try {
			queryClientPersisterKv.clearForLogout()
		} catch (e) {
			logger.error("auth", "query persister buffer clear failed during logout", { err: e })
		}

		// Diagnostic logs hold decrypted-at-rest data (file/dir names, paths) by design — wipe them
		// with the rest of the decrypted state. Synchronous + internally guarded, so it never throws.
		logger.purge()

		// Phase 6 — wipe persisted + decrypted-at-rest state. secureStore (auth secret), SQLite (query
		// cache + remaining kv rows), and every decrypted-on-disk store. allSettled so a single failure can't
		// leave the rest of the wipe undone.
		const wipe = await Promise.allSettled([
			secureStore.clear(),
			// The providers fall back to their default cap without it.
			transferSidecar.clear(),
			sqlite.clearAsync(),
			offline.clearAll(),
			fileCache.clear(),
			rawPreviewCache.clear(),
			audioCache.clear(),
			thumbnails.clear(),
			sandboxCache.clear(),
			clearCaptures()
		])

		const WIPE_OPS = [
			"secureStore",
			"transferSidecar",
			"sqlite",
			"offline",
			"fileCache",
			"rawPreviewCache",
			"audioCache",
			"thumbnails",
			"sandboxCache",
			"captures"
		]

		// Logging past this point uses console.error, NOT the logger: logger.purge() above disabled the
		// logger and wiped its dir, so logger.* is a no-op here (and forcing it would recreate the
		// just-wiped dir). console.error stays dev-visible; a post-wipe failure isn't persistable by design.
		for (const result of wipe) {
			if (result.status === "rejected") {
				console.error("logout wipe failed", { store: WIPE_OPS[wipe.indexOf(result)], err: String(result.reason) })
			}
		}

		// Decrypted temporary files (files opened in another app, exports whose share was cut off). After the
		// wipes, not among them: offline.clearAll ends with an index write staged in this directory.
		try {
			sweepTmpDir()
		} catch (e) {
			console.error("logout wipe failed", { store: "tmp", err: String(e) })
		}

		// Phase 7 — reload the JS bundle. The in-memory + native state is now safe, so a failed reload
		// no longer leaves a live authed client behind; retry rather than swallow the rejection.
		await this.reloadWithRetry()
	}

	private async reloadWithRetry(): Promise<void> {
		// Runs after logger.purge() (logout) — the logger is disabled here, so use console.error (see the
		// note in doLogout's wipe loop). Dev-visible; not persistable post-wipe by design.
		for (let attempt = 1; attempt <= RELOAD_MAX_ATTEMPTS; attempt++) {
			try {
				await reloadAppAsync()

				return
			} catch (e) {
				console.error("reloadAppAsync attempt failed", { attempt, maxAttempts: RELOAD_MAX_ATTEMPTS, err: e })

				if (attempt < RELOAD_MAX_ATTEMPTS) {
					await new Promise(resolve => setTimeout(resolve, RELOAD_RETRY_DELAY))
				}
			}
		}

		console.error("all reload attempts exhausted — app is in a torn post-logout state", { maxAttempts: RELOAD_MAX_ATTEMPTS })
	}
}

const auth = new Auth()

reachability.setProbe(signal => auth.probeReachability(signal))
reachability.setSocketReconnect(() => auth.reconnectSocket())

export function useIsAuthed(): boolean {
	const [stringifiedClient] = useSecureStore<StringifiedClient | null>(auth.stringifiedClientStorageKey, null)

	return stringifiedClient !== null
}

export function useStringifiedClient(): StringifiedClient | null {
	const [stringifiedClient] = useSecureStore<StringifiedClient | null>(auth.stringifiedClientStorageKey, null)

	return stringifiedClient
}

export function useSdkClients(): {
	authedSdkClient: JsClientInterface | null
	unauthedSdkClient: UnauthJsClientInterface | null
} {
	const isAuthed = useIsAuthed()
	const [authedSdkClient, setAuthedSdkClient] = useState<JsClientInterface | null>(null)
	const [unauthedSdkClient, setUnauthedSdkClient] = useState<UnauthJsClientInterface | null>(null)
	const [prevIsAuthed, setPrevIsAuthed] = useState(isAuthed)

	// When auth state transitions, reset the stale client refs during render
	// (React 19 recommended pattern — see useState "store info from prev render").
	// This closes the stale-snapshot bug where post-logout the hook would keep
	// returning a destroyed JsClient until the parent unmounted.
	if (prevIsAuthed !== isAuthed) {
		setPrevIsAuthed(isAuthed)
		setAuthedSdkClient(null)
		setUnauthedSdkClient(null)
	}

	useEffect(() => {
		if (!isAuthed) {
			return
		}

		let isMounted = true

		async function fetchSdkClients() {
			const { authedSdkClient, unauthedSdkClient } = await auth.getSdkClients()

			if (isMounted) {
				setAuthedSdkClient(authedSdkClient)
				setUnauthedSdkClient(unauthedSdkClient)
			}
		}

		fetchSdkClients().catch((e: unknown) => {
			logger.warn("auth", "useSdkClients got no clients", { err: e })
		})

		return () => {
			isMounted = false
		}
	}, [isAuthed])

	return {
		authedSdkClient,
		unauthedSdkClient
	}
}

export default auth
