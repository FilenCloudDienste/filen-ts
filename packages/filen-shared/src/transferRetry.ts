// Where a running transfer stands on the network, as the SDK last reported it: absent while it moves.
export type TransferRetryState = "retrying" | "waitingForNetwork"

// The state an SDK network state (TransferNetState) leaves a transfer in, by its tag in either casing (wasm and napi
// `type`, uniffi `tag`): retrying and waitingForNetwork set one, resumed and ended clear it.
export function transferRetryStateOf(tag: string): TransferRetryState | null {
	switch (tag) {
		case "retrying":
		case "Retrying":
			return "retrying"
		case "waitingForNetwork":
		case "WaitingForNetwork":
			return "waitingForNetwork"
		default:
			return null
	}
}

// Whether the SDK should treat the device as online, from the platform's interface state: only a reported "no
// network" is offline, so an unknown state never holds transfers back.
export function sdkNetworkOnline(interfaceConnected: boolean | null): boolean {
	return interfaceConnected !== false
}
