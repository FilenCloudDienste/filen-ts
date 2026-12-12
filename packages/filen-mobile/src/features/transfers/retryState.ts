import type { TransferRetryState } from "@filen/shared"

export type TransferRetryLabelKey = "transfers_status_retrying" | "transfers_status_waiting_for_network"

export function retryStateLabelKey(state: TransferRetryState): TransferRetryLabelKey {
	return state === "waitingForNetwork" ? "transfers_status_waiting_for_network" : "transfers_status_retrying"
}

// What the running transfers as a whole wait on, paused ones aside: the network over a retry.
export function transfersRetryState(transfers: readonly { paused: boolean; retryState?: TransferRetryState }[]): TransferRetryState | null {
	let state: TransferRetryState | null = null

	for (const transfer of transfers) {
		if (transfer.paused || transfer.retryState === undefined) {
			continue
		}

		if (transfer.retryState === "waitingForNetwork") {
			return transfer.retryState
		}

		state = transfer.retryState
	}

	return state
}
