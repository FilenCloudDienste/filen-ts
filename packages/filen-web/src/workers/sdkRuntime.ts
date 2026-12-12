import * as Comlink from "comlink"
import init, {
	initThreadPool,
	setNetworkOnline,
	UnauthClient,
	type Client,
	type JsClientConfig,
	type MakeThumbnailInMemoryResult,
	type StringifiedClient
} from "@filen/sdk-rs"
import { runEffect, runTimeout, type Result } from "@filen/shared"
import { asErrorDTO, errorLogText } from "@/lib/sdk/errors"
import { consoleOnly, log } from "@/lib/log"

// What the workers that run the full SDK (sdk.worker.ts, thumbnail.worker.ts) share: the runtime start, a session
// rebuilt from its StringifiedClient, the thumbnail DTO, and the Comlink surface that throws ErrorDTOs.

// initThreadPool HANGS (not rejects) on a snippets 404, so it is raced against this.
export const THREAD_POOL_TIMEOUT_MS = 15_000

export function startThreadPool(threads: number): Promise<Result<unknown>> {
	return runTimeout(() => initThreadPool(threads), THREAD_POOL_TIMEOUT_MS)
}

// Instantiates the SDK on a memory of its own. A compiled module (another worker's, see compiledSdkModule) skips the
// compile; without one the wasm is fetched beside this worker, where the runtime's thread workers fetch it too.
export async function initSdk(module: WebAssembly.Module | null): Promise<void> {
	await init({ module_or_path: module ?? new URL("sdk-rs_bg.wasm", self.location.href) })

	sdkStarted = true

	// The SDK starts online; only a page that reported otherwise before the start needs telling.
	if (!networkOnline) {
		setNetworkOnline(false)
	}
}

let sdkStarted = false
let networkOnline = true

// The page's interface state (lib/sdk/sdkNetwork.ts), kept until the SDK started: transfers that fail while it is
// down wait for the network instead of spending their retries.
export function setSdkNetworkOnline(online: boolean): void {
	networkOnline = online

	if (sdkStarted) {
		setNetworkOnline(online)
	}
}

// The module this worker's SDK was instantiated from (wasm-bindgen keeps it on its init function), null before init.
// Posting it to another worker of the page shares the compiled code rather than copying or recompiling it.
export function compiledSdkModule(): WebAssembly.Module | null {
	const module: unknown = Reflect.get(init, "__wbindgen_wasm_module")

	return module instanceof WebAssembly.Module ? module : null
}

// A signed-in Client rebuilt from a session's StringifiedClient: synchronous, no request. The service worker does the
// same with its own build (sw.ts's adoptSwClient).
export function clientFromStringified(blob: StringifiedClient, config: JsClientConfig): Client {
	const r = runEffect(
		defer => {
			const unauth = UnauthClient.from_config(config)
			defer(() => {
				unauth.free()
			})
			return unauth.fromStringified(blob) // INSTANCE method (verified .d.ts:1486 + glue) — synchronous, zero network
		},
		{ automaticCleanup: true }
	)
	if (!r.success) {
		throw r.error
	}
	return r.data
}

// The plain-object mirror of the SDK's MakeThumbnailInMemoryResult, minus the wasm-side
// InMemoryThumbnail wrapper: `webpData` is lifted to a top-level `bytes` so a caller's transfer list
// is derivable without reaching through a nested object. The three byte-less arms stay DISTINCT
// rather than collapsing to null — each is a SETTLED verdict about the file itself (no decoder for
// this format / past the decode memory budget / these bytes are damaged) that no amount of retrying
// changes, unlike a network or worker failure, which is worth retrying. features/drive/lib/thumbnails.ts
// keys its session-only `unavailable` set off exactly that distinction.
export type SdkThumbnailResult =
	| { type: "thumbnail"; bytes: Uint8Array; width: number; height: number; fromEmbeddedPreview: boolean }
	| { type: "unsupported" }
	| { type: "overBudget" }
	| { type: "corrupt"; message: string }

// Lifts one SDK result into the DTO above. The single arm carrying bytes transfers its buffer out
// rather than cloning it (same rule as downloadFileBytes): Comlink.transfer marks the OUTER object
// with the nested buffer in the transfer list. The byte-less arms are already structurally identical
// to their DTO counterparts, so they pass straight through as ordinary structured clones.
export function asThumbnailResult(result: MakeThumbnailInMemoryResult): SdkThumbnailResult {
	if (result.type !== "thumbnail") {
		return result
	}

	const { webpData, width, height, fromEmbeddedPreview } = result.thumbnail

	return Comlink.transfer({ type: "thumbnail", bytes: webpData, width, height, fromEmbeddedPreview }, [webpData.buffer])
}

// DTO-at-the-boundary: FilenSdkError clones hollow; Comlink re-throws plain thrown objects intact. An
// ErrorWithDTO (a report's error) crosses as its own DTO. `label` names the worker in its logs. `expectedFailures`:
// methods whose failure is an answer the caller reads (the reachability probe), logged at debug.
export function exposeWithErrorDTOs(api: object, label: string, expectedFailures: ReadonlySet<PropertyKey> = new Set()): void {
	Comlink.expose(
		new Proxy(api, {
			get(t, p, r) {
				const v = Reflect.get(t, p, r) as unknown
				if (typeof v !== "function") {
					return v
				}
				return async (...args: unknown[]) => {
					try {
						return await (v as (...a: unknown[]) => unknown).apply(t, args)
					} catch (e) {
						const dto = asErrorDTO(e)
						// The method, so a failure the caller swallows still says which call it was. A cancel is the
						// caller's own doing (a scrolled-away thumbnail, a stopped transfer), not a failure.
						// The ring gets the redacted text (errorLogText), which keeps the cause; the console gets the error itself.
						if (expectedFailures.has(p)) {
							log.debug(label, String(p), errorLogText(dto), consoleOnly(e))
						} else if (dto.kind !== "Cancelled") {
							log.error(label, String(p), errorLogText(dto), consoleOnly(e))
						}
						// eslint-disable-next-line @typescript-eslint/only-throw-error -- deliberate: Comlink structured-clones a plain thrown object intact; an Error subclass would lose the DTO's custom fields to Comlink's lossy Error serializer.
						throw dto
					}
				}
			}
		})
	)
}
