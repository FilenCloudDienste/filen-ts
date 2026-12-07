import cache from "@/lib/cache"
import reachability from "@/lib/reachability"
import secureStore from "@/lib/secureStore"

// secureStore keys of the thumbnail settings on the offline settings screen. Booleans; absent/false →
// thumbnails are generated on every connection.
export const THUMBNAILS_NO_MOBILE_DATA_SECURE_STORE_KEY = "thumbnailsNoMobileData"
export const THUMBNAILS_DISABLED_SECURE_STORE_KEY = "thumbnailsDisabled"

// What may be generated right now. Thumbnails already on disk are shown in every mode.
// "localOnly": from bytes already on the device, nothing is downloaded. "none": nothing.
export type ThumbnailMode = "all" | "localOnly" | "none"

// Cellular is blocked; wifi/ethernet/vpn/unknown are not, as for offline sync and camera upload, so a
// misreported type never blocks Wi-Fi. No report yet is blocked too, or a cold start on mobile data would
// download its first screen before the report lands. "none" has nothing to download from.
function canDownload(connectionType: string | null): boolean {
	return connectionType !== null && connectionType !== "cellular" && connectionType !== "none"
}

/**
 * The user's thumbnail settings and the connection, folded into one mode every row reads synchronously.
 * Listeners run only when the mode changes: with both settings off, network changes reach no row.
 */
export class ThumbnailPolicy {
	private disabled = cache.secureStore.get(THUMBNAILS_DISABLED_SECURE_STORE_KEY) === true
	private noMobileData = cache.secureStore.get(THUMBNAILS_NO_MOBILE_DATA_SECURE_STORE_KEY) === true
	private mode: ThumbnailMode = "all"
	private readonly listeners = new Set<() => void>()

	public constructor() {
		this.mode = this.computeMode()

		secureStore.subscribeKey(THUMBNAILS_DISABLED_SECURE_STORE_KEY, change => {
			this.disabled = change.type === "set" && change.value === true

			this.update()
		})

		secureStore.subscribeKey(THUMBNAILS_NO_MOBILE_DATA_SECURE_STORE_KEY, change => {
			this.noMobileData = change.type === "set" && change.value === true

			this.update()
		})

		reachability.subscribeInterface(() => {
			this.update()
		})
	}

	// Arrow properties: useSyncExternalStore takes them as they are, with a stable identity.
	public readonly getMode = (): ThumbnailMode => {
		return this.mode
	}

	public readonly subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	private computeMode(): ThumbnailMode {
		if (this.disabled) {
			return "none"
		}

		return this.noMobileData && !canDownload(reachability.getInterfaceType()) ? "localOnly" : "all"
	}

	private update(): void {
		const mode = this.computeMode()

		if (mode === this.mode) {
			return
		}

		this.mode = mode

		for (const listener of this.listeners) {
			listener()
		}
	}
}

const thumbnailPolicy = new ThumbnailPolicy()

export default thumbnailPolicy
