import { setNetworkOnline } from "@filen/sdk-rs"
import { sdkNetworkOnline } from "@filen/shared"

export interface InterfaceSource {
	getInterfaceConnected(): boolean | null
	subscribeInterface(listener: () => void): () => void
}

// Tells the SDK whether the device has a network, from the interface state only (never the Filen probe), on changes
// only: its transfers wait for the network while offline instead of spending their retries. The SDK starts online.
export function startSdkNetworkFeed(source: InterfaceSource, set: (online: boolean) => void = setNetworkOnline): () => void {
	let online = true

	const apply = (): void => {
		const next = sdkNetworkOnline(source.getInterfaceConnected())

		if (next === online) {
			return
		}

		online = next
		set(next)
	}

	const unsubscribe = source.subscribeInterface(apply)

	apply()

	return unsubscribe
}
