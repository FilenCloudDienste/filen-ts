import * as Comlink from "comlink"
import SdkWorker from "@/workers/sdk.worker.ts?worker"
import type { SdkWorkerApi } from "@/workers/sdk.worker"
import { trackSdkCalls } from "@/e2e-hooks/sdkCalls"
import { installOwedLocksHandoff, onLockEvent } from "@/lib/sdk/owedLocks"
import { installCachePageState } from "@/lib/sdk/cachePageState"
import { watchSessionHealth } from "@/lib/sdk/sessionHealth"
import { trackSessionEpoch } from "@/lib/sdk/sessionEpoch"
import { onSdkNetworkChange } from "@/lib/sdk/sdkNetwork"
import { log } from "@/lib/log"

// rayon pool sizing: every core but two, which stay free for the UI thread and the SDK's single
// coordinator thread (rayon only runs chunk crypto and hashing). Capped at 8, as each worker holds
// about 3 MB of the page's memory.
export function threadCount(): number {
	const cores = navigator.hardwareConcurrency || 4

	return Math.min(Math.max(cores - 2, 2), 8)
}

// Exactly one dedicated worker owns the SDK Client for the app's lifetime — the Client never
// touches the main thread. Comlink turns the worker's `api` into an awaitable remote.
// E2E builds count the calls in flight (e2e-hooks/sdkCalls.ts); a normal build drops the branch.
const worker = new SdkWorker()

// A worker that fails (a load error, an uncaught throw) or a message that cannot be cloned leaves Comlink
// calls unsettled: logged, so such a hang has a trace.
worker.addEventListener("error", event => {
	log.error("sdk-worker", "worker error", event.message, `${event.filename}:${String(event.lineno)}`)
})
worker.addEventListener("messageerror", () => {
	log.error("sdk-worker", "worker message could not be deserialized")
})

const remote = Comlink.wrap<SdkWorkerApi>(worker)

// The lock mirror (owedLocks.ts) hears every client the worker makes live, so it is registered before any exists, and
// hands its locks to the next page on pagehide.
void remote.setLockSink(Comlink.proxy(onLockEvent))
installOwedLocksHandoff()
// The page's lifecycle, for the SDK's search cache shared by the account's tabs (lib/sdk/cachePageState.ts).
installCachePageState(state => {
	void remote.setCachePageState(state)
})
// The SDK starts online: only changes are sent.
onSdkNetworkChange(online => {
	void remote.setNetworkOnline(online)
})

// Every call's rejection also reaches the session check (lib/sdk/sessionHealth.ts), so an API key the server no
// longer accepts signs the user out wherever it first shows. A session change bumps the epoch (lib/sdk/sessionEpoch.ts),
// so no copy of the session outlives it.
export const sdkApi: Comlink.Remote<SdkWorkerApi> = trackSessionEpoch(
	watchSessionHealth(import.meta.env.VITE_E2E === "1" ? trackSdkCalls(remote) : remote)
)
