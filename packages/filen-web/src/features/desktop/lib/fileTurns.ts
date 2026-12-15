import * as Comlink from "comlink"
import type { DesktopTransfers } from "@filen/shared/desktop"
import type { FileTurnBroker } from "@/workers/fileTurns"
import { desktopBridge } from "@/lib/desktop"
import { log } from "@/lib/log"
import { sdkApi } from "@/lib/sdk/client"
import { setDesktopPageFilesCap } from "@/features/desktop/lib/transferPrefs"

// The SDK worker's file turns (workers/fileTurns.ts) over the desktop bridge: one call per upload start, and one each
// for its release and every pause or resume. A host whose SDK has no turns is logged once; its uploads go on without.
// A turn the host refused rejects, failing that upload: going on without would start every queued upload at once.
//
// While the host has failed no turn can be had: this page's client then holds the Transfers card's files at once
// itself (transferPrefs.ts), set before any waiting upload goes on, and new uploads ask the host nothing. Once the host
// runs again new uploads take turns again; the client's own cap is lifted when the uploads that went on without one
// have all settled, so the ones still in its line never start at once.

// Transfers whose upload waits for its turn now, by transfer (control) id: such a transfer makes no progress by design.
const waiting = new Map<string, number>()

let hostDown = false
// Turns answered while the host had failed, until their uploads settle.
const withoutTurns = new Set<string>()
// Turns asked of the host and not given back: what a release tells main of.
const asked = new Set<string>()
let pageCapped = false
let capping: Promise<void> = Promise.resolve()

export function waitingForFileTurn(control: string): boolean {
	return waiting.has(control)
}

// Settles once the page client's cap is `capped`, one change after the other.
function capPage(capped: boolean): Promise<void> {
	if (capped !== pageCapped) {
		pageCapped = capped
		capping = capping
			.then(() => setDesktopPageFilesCap(capped))
			.catch((error: unknown) => {
				log.warn("desktop", "the page's files at once could not be set", error)
			})
	}

	return capping
}

function liftPageCap(): void {
	if (!hostDown && withoutTurns.size === 0) {
		void capPage(false)
	}
}

// The host failed (true) or runs again (false): main's `turns` event, or a take it answered "hostDown".
export function hostTurnsChanged(down: boolean): void {
	hostDown = down

	if (down) {
		void capPage(true)
	} else {
		liftPageCap()
	}
}

async function goWithoutTurn(id: string): Promise<boolean> {
	withoutTurns.add(id)
	await capPage(true)

	return false
}

export function desktopFileTurnBroker(transfers: DesktopTransfers): FileTurnBroker {
	let warned = false

	return {
		take: async (id, paused, control) => {
			if (hostDown) {
				return goWithoutTurn(id)
			}

			waiting.set(control, (waiting.get(control) ?? 0) + 1)
			asked.add(id)

			let result: Awaited<ReturnType<DesktopTransfers["takeTurn"]>>

			try {
				result = await transfers.takeTurn(id, paused)
			} finally {
				const left = (waiting.get(control) ?? 1) - 1

				if (left === 0) {
					waiting.delete(control)
				} else {
					waiting.set(control, left)
				}
			}

			if (!result.ok) {
				asked.delete(id)

				throw new Error(`no file turn from the host: ${result.error.code}`)
			}

			switch (result.value) {
				case "hostDown":
					hostTurnsChanged(true)

					// Released meanwhile (its upload was aborted in line): nothing goes on, so nothing holds the page cap.
					return asked.delete(id) ? goWithoutTurn(id) : false
				case "unsupported":
					asked.delete(id)

					if (!warned) {
						warned = true
						log.warn("desktop", "the host has no file turns; uploads go on without")
					}

					return false
				default:
					return true
			}
		},
		release: id => {
			if (withoutTurns.delete(id)) {
				liftPageCap()
			} else if (asked.delete(id)) {
				transfers.releaseTurn(id)
			}

			return Promise.resolve()
		},
		pause: (id, paused) => {
			if (asked.has(id)) {
				transfers.pauseTurn(id, paused)
			}

			return Promise.resolve()
		}
	}
}

// Desktop app only, at boot before any upload: hands the SDK worker its broker.
export function installDesktopFileTurns(): void {
	const transfers = desktopBridge()?.transfers

	if (transfers !== undefined) {
		void sdkApi.setFileTurnBroker(Comlink.proxy(desktopFileTurnBroker(transfers)))
	}
}
