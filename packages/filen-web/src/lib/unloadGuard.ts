import { desktopBridge } from "@/lib/desktop"

// Navigations the app starts on purpose — a service-worker download (a plain navigation the SW turns
// into a file save without leaving the page) and the reloads that end a session — must not trip the
// leave-page prompt that guards running transfers. Consumed by the first prompt it covers and bounded
// in time, so it can never excuse a later, real close of the tab.
const ALLOWANCE_MS = 2_000

let allowedUntil = 0

export function allowNextUnload(): void {
	allowedUntil = Date.now() + ALLOWANCE_MS
}

export function consumeUnloadAllowance(): boolean {
	const allowed = Date.now() <= allowedUntil

	allowedUntil = 0

	return allowed
}

// The beforeunload listener while something must not be dropped by closing the tab. preventDefault()
// alone raises the prompt in every engine that can run this app; the deprecated returnValue isn't needed.
export function blockUnloadUnlessAllowed(event: Pick<BeforeUnloadEvent, "preventDefault">): void {
	if (consumeUnloadAllowance()) {
		return
	}

	event.preventDefault()
}

let holds = 0

// Code taking a hold also runs in DOM-less tests, where there is no page to leave.
const page = typeof window === "undefined" ? undefined : window

// The desktop shell keeps a hidden window's page alive and confirms quitting while anything holds.
function setHolds(count: number): void {
	holds = count
	desktopBridge()?.app.setUnloadHolds(count)
}

// Arms the leave-page prompt until the returned release is called. Every reason to keep the tab (running
// transfers, a dirty editor) takes a hold on this ONE listener, never its own: an allowance is consumed by
// the first listener that asks, so a second listener would still prompt on an allowed download.
export function holdUnload(): () => void {
	let released = false

	setHolds(holds + 1)

	if (holds === 1) {
		page?.addEventListener("beforeunload", blockUnloadUnlessAllowed)
	}

	return () => {
		if (released) {
			return
		}

		released = true
		setHolds(holds - 1)

		if (holds === 0) {
			page?.removeEventListener("beforeunload", blockUnloadUnlessAllowed)
		}
	}
}

// Whether anything currently holds the tab open — what an automatic reload must not cut short.
export function hasUnloadHold(): boolean {
	return holds > 0
}
