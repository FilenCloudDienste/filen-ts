// Rows whose work is more than their SDK call: a video export encodes and checks the storage before its upload is open,
// when the SDK knows nothing to cancel under the row's id. The work itself takes the row's cancel instead.
const stops = new Map<string, () => void>()

// `stop` ends the work of the row `transferId`, its SDK call included. Returns the removal, for when the work ended.
export function onTransferCancel(transferId: string, stop: () => void): () => void {
	stops.set(transferId, stop)

	return () => {
		stops.delete(transferId)
	}
}

// True when the row's work takes its own cancel, which it now has.
export function stopTransferWork(transferId: string): boolean {
	const stop = stops.get(transferId)

	stop?.()

	return stop !== undefined
}
