import { useSdkClients } from "@/lib/auth"
import type { JsClientInterface, HttpProviderHandle, AnyFile } from "@filen/sdk-rs"
import { type AppStateStatus, AppState } from "react-native"
import useEffectOnce from "@/hooks/useEffectOnce"
import { useEffect, useCallback } from "react"
import { runEffect, run, Semaphore } from "@filen/shared"
import useHttpStore from "@/stores/useHttp.store"
import usePipStore from "@/stores/usePip.store"
import alerts from "@/lib/alerts"
import { queryClient } from "@/queries/client"
import { BASE_QUERY_KEY as FILE_URL_QUERY_KEY } from "@/queries/useFileUrl.query"
import logger from "@/lib/logger"
import { HTTP_PROVIDER_PRIMARY_PORT } from "@/constants"
import { probeHttpProvider } from "@/lib/httpProviderUrl"

const mutex = new Semaphore(1)

// Grace window before a background teardown. The relative
// order of the PiP-start event vs the AppState "background" event is platform- and path-dependent,
// so the destroy is deferred and cancellable by PiP-start (and by a quick return to "active")
// instead of firing immediately. On iOS pending JS timers run in background via RCTTiming; on
// Android JS timers FREEZE while the activity is paused and thaw-fire on resume — the callback
// re-checks state under the mutex, which makes the thaw-fire a benign no-op there (documented
// consequence: on Android a non-PiP background tears the provider down at the next resume).
export const PROVIDER_GRACE_DESTROY_MS = 2500

// First-bind candidate ladder vs same-port priority: once a port is bound for this session, restarts
// retry the SAME port and never walk the ladder, which only handles an external squatter on the
// session's FIRST bind. The port alone keeps no URL alive: tokens live in the provider instance, so a
// restart kills every URL issued before it, and the invalidated useFileUrlQuery hands out new ones.
const FIRST_BIND_LADDER: (number | undefined)[] = [
	HTTP_PROVIDER_PRIMARY_PORT,
	HTTP_PROVIDER_PRIMARY_PORT + 1,
	HTTP_PROVIDER_PRIMARY_PORT + 2,
	undefined
]
const FIRST_BIND_ATTEMPTS_PER_CANDIDATE = 3
const BIND_RETRY_DELAY_MS = 200
// Bound for same-port retries: the previous instance frees the port at its cancel signal, but a
// wedged drain is force-aborted only after 10s (Rust side) — retry until just past that.
const SAME_PORT_RETRY_DEADLINE_MS = 11_000

// Module-level so ensureHttpProviderHealthy() (called from the video preview during a backgrounded
// PiP session) can operate on the same state the component manages. InnerHttp is a singleton shell
// mount, so this is single-owner state with the mutex serializing every transition.
let httpHandle: HttpProviderHandle | null = null
let currentSdkClient: JsClientInterface | null = null
let sessionPort: number | null = null
let graceDestroyTimer: ReturnType<typeof setTimeout> | null = null

function sleep(ms: number): Promise<void> {
	return new Promise<void>(resolve => setTimeout(resolve, ms))
}

// Mutex must be held. Publishes port + getFileUrl on success and re-resolves mounted
// useFileUrlQuerys (defense-in-depth: previews that resolved during the boot window pick up the
// live URL; pairs with the readiness-wait in useFileUrl.query.ts). After a restart this is what
// replaces the dead URLs: session video players swap to the new one (galleryVideoPlayers.refreshSource).
async function startProviderLocked(sdkClient: JsClientInterface): Promise<void> {
	if (httpHandle) {
		return
	}

	let handle: HttpProviderHandle | null = null

	if (sessionPort !== null) {
		// Same-port priority: retry the session port until the deadline.
		const deadline = Date.now() + SAME_PORT_RETRY_DEADLINE_MS
		let lastError: unknown = null

		for (;;) {
			try {
				handle = (await sdkClient.startHttpProvider(sessionPort)) as HttpProviderHandle

				console.log("http", "HTTP provider started", { port: handle.port() })

				break
			} catch (e) {
				lastError = e

				if (Date.now() >= deadline) {
					throw lastError
				}

				await sleep(BIND_RETRY_DELAY_MS)
			}
		}
	} else {
		let lastError: unknown = null

		for (const candidate of FIRST_BIND_LADDER) {
			for (let attempt = 0; attempt < FIRST_BIND_ATTEMPTS_PER_CANDIDATE && !handle; attempt++) {
				try {
					handle = (await sdkClient.startHttpProvider(candidate)) as HttpProviderHandle

					console.log("http", "HTTP provider started", { port: handle.port() })
				} catch (e) {
					lastError = e

					await sleep(BIND_RETRY_DELAY_MS)
				}
			}

			if (handle) {
				break
			}

			logger.warn("http", "HTTP provider candidate port unavailable, falling through", { candidate })
		}

		if (!handle) {
			throw lastError
		}
	}

	if (!handle) {
		throw new Error("HTTP provider start failed")
	}

	const boundHandle = handle

	sessionPort = boundHandle.port()
	httpHandle = boundHandle

	useHttpStore.getState().setPort(boundHandle.port())
	useHttpStore.getState().setGetFileUrl((file: AnyFile): string => {
		return boundHandle.getFileUrl(file)
	})

	queryClient.invalidateQueries({
		queryKey: [FILE_URL_QUERY_KEY]
	})
}

// Mutex must be held.
function destroyProviderLocked(): void {
	if (!httpHandle) {
		return
	}

	httpHandle.uniffiDestroy()
	httpHandle = null

	useHttpStore.getState().setPort(null)
	useHttpStore.getState().setGetFileUrl(null)

	console.log("http", "HTTP provider destroyed")
}

// A PiP video or a playing audio preview streams from the provider while the app is in the background.
function isStreamingInBackground(): boolean {
	return usePipStore.getState().activeKey !== null || useHttpStore.getState().activeAudioStreams > 0
}

function cancelGraceDestroy(): void {
	if (graceDestroyTimer !== null) {
		clearTimeout(graceDestroyTimer)

		graceDestroyTimer = null
	}
}

function scheduleGraceDestroy(): void {
	cancelGraceDestroy()

	graceDestroyTimer = setTimeout(() => {
		graceDestroyTimer = null

		run(() =>
			mutex.withPermit(() => {
				// Re-check under the mutex: the timer may thaw-fire on Android resume (timers freeze
				// while the activity is paused), or a stream may have started since scheduling.
				if (AppState.currentState === "active" || isStreamingInBackground()) {
					return
				}

				destroyProviderLocked()
			})
		).then(result => {
			if (!result.success) {
				logger.error("http", "HTTP provider grace teardown failed", { error: result.error })
			}
		})
	}, PROVIDER_GRACE_DESTROY_MS)
}

// Coalesces overlapping health checks: two concurrent callers must not both observe "dead" and
// serially destroy+restart (the second would kill a freshly-healthy provider).
let healthCheckInFlight: Promise<void> | null = null

// Probe + recover the provider during a backgrounded PiP session, or for an audio preview iOS resumes in the
// background after an interruption (a call), when the pause already tore the provider down. iOS may suspend
// the process while the video is PAUSED in PiP, killing the listening socket; when the user resumes,
// the player's range requests would fail against a dead port. Any HTTP response (even the 400 the
// Rust handler returns for a request without a token) proves liveness; connection refusal means dead —
// restart. The new instance knows none of the old tokens: the URL query re-resolves, and players take
// the new URL from it.
export async function ensureHttpProviderHealthy(): Promise<void> {
	if (healthCheckInFlight) {
		return healthCheckInFlight
	}

	healthCheckInFlight = run(async defer => {
		defer(() => {
			healthCheckInFlight = null
		})

		const port = useHttpStore.getState().port
		const checkedHandle = httpHandle

		if (port !== null && (await probeHttpProvider(`http://127.0.0.1:${port}/file?file=x`, "GET")) !== null) {
			return
		}

		const sdkClient = currentSdkClient

		if (!sdkClient) {
			return
		}

		await mutex.acquire()

		defer(() => {
			mutex.release()
		})

		// Restarted while this waited, by the return to the foreground.
		if (httpHandle && httpHandle !== checkedHandle) {
			return
		}

		destroyProviderLocked()

		await startProviderLocked(sdkClient)
	}).then(result => {
		if (!result.success) {
			logger.error("http", "HTTP provider health recovery failed", { error: result.error })
		}
	})

	return healthCheckInFlight
}

const InnerHttp = ({ sdkClient }: { sdkClient: JsClientInterface }) => {
	const onAppStateChange = useCallback(
		async (nextAppState: AppStateStatus) => {
			if (nextAppState !== "active" && nextAppState !== "background") {
				return
			}

			if (nextAppState === "background") {
				// PiP session or audio preview playing → the provider must keep streaming. Otherwise
				// schedule the grace teardown — cancellable by PiP-start (event ordering is
				// platform-dependent) and by a quick bounce back to "active".
				if (!isStreamingInBackground()) {
					scheduleGraceDestroy()
				}

				return
			}

			cancelGraceDestroy()

			// A handle can predate a background stay whose grace-destroy never fired (iOS suspended
			// the process first, killing the socket under a live handle; the thaw-fired timer then
			// no-ops on the "active" re-check). startProviderLocked early-returns on a live handle,
			// so route through the health probe instead: it no-ops when alive and restarts on the
			// same session port when dead.
			if (httpHandle) {
				await ensureHttpProviderHealthy()

				return
			}

			const result = await run(() => mutex.withPermit(() => startProviderLocked(sdkClient)))

			if (!result.success) {
				logger.error("http", "HTTP provider lifecycle failed", { nextAppState, error: result.error })
				alerts.error(result.error)
			}
		},
		[sdkClient]
	)

	useEffect(() => {
		currentSdkClient = sdkClient

		return () => {
			currentSdkClient = null
		}
	}, [sdkClient])

	useEffect(() => {
		const { cleanup } = runEffect(defer => {
			const appStateSubscription = AppState.addEventListener("change", onAppStateChange)

			// PiP transitions drive the teardown state directly: a starting session cancels any
			// pending grace destroy (covers PiP-start arriving AFTER the background event); a
			// session ending while backgrounded is a real background from now on.
			const unsubscribePip = usePipStore.subscribe(
				state => state.activeKey,
				(activeKey, previousActiveKey) => {
					if (activeKey !== null) {
						cancelGraceDestroy()

						return
					}

					if (previousActiveKey !== null && AppState.currentState !== "active") {
						scheduleGraceDestroy()
					}
				}
			)

			// An audio preview that stops while backgrounded (paused, finished, closed) frees the provider. Not
			// while "inactive": Siri or a call pauses it there under a still visible app, and a real background
			// that follows schedules the teardown itself.
			const unsubscribeAudioStreams = useHttpStore.subscribe(
				state => state.activeAudioStreams,
				activeAudioStreams => {
					if (activeAudioStreams > 0) {
						cancelGraceDestroy()
					} else if (AppState.currentState === "background") {
						scheduleGraceDestroy()
					}
				}
			)

			defer(() => {
				appStateSubscription.remove()
				unsubscribePip()
				unsubscribeAudioStreams()
			})

			defer(() => {
				cancelGraceDestroy()

				// Unmount teardown (logout) takes the mutex like every other transition: an
				// in-flight start (the same-port retry loop can run for seconds) completes and
				// publishes first, then this destroys it and nulls the store — instead of racing
				// it and leaving a zombie provider re-published against a destroyed SDK client
				// doLogout's reloadAsync rebuilds the JS
				// realm shortly after, which bounds anything that slips through.
				run(() => mutex.withPermit(destroyProviderLocked)).then(result => {
					if (!result.success) {
						logger.error("http", "HTTP provider unmount teardown failed", { error: result.error })
					}
				})
			})
		})

		return () => {
			cleanup()
		}
	}, [onAppStateChange])

	useEffectOnce(() => {
		// Mount ≠ foreground: an iOS cold background launch (BGProcessingTask) mounts the
		// tree with AppState "background" — starting the HTTP provider there holds a TCP
		// port for nothing during the background window. The AppState listener above
		// starts it on the real "active" transition instead.
		if (AppState.currentState === "active") {
			onAppStateChange("active").catch(e => logger.error("http", "HTTP provider failed on initial mount", { error: e }))
		}
	})

	return null
}

const Http = () => {
	const { authedSdkClient } = useSdkClients()

	if (!authedSdkClient) {
		return null
	}

	return <InnerHttp sdkClient={authedSdkClient} />
}

export default Http
