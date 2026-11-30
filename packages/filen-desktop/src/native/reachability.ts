// The host's one word on whether the server can be reached again, from the socket, a sync pass and main's nudges:
// its callback runs once per outage, however many of them report the return.
export interface Reachability {
	lost(): void
	// onReturn runs on the first returned() after a lost(); further returns of the same outage do nothing.
	returned(): void
	// Main's nudge (poll flip, page online, resume): counts as a return even with no lost() before it, since a
	// mounts-only host has no socket or pair to report the outage. Always runs onReturn and leaves the outage armed:
	// a nudge can come before the server is reachable (a resume while Wi-Fi associates), so the real return still runs it.
	nudged(): void
}

export function createReachability(onReturn: () => void): Reachability {
	let outage = false

	return {
		lost: () => {
			outage = true
		},
		returned: () => {
			if (outage) {
				outage = false
				onReturn()
			}
		},
		nudged: () => {
			onReturn()
		}
	}
}
