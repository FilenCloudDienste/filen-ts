import { useSyncExternalStore } from "react"
import { type } from "arktype"
import { desktopBridge } from "@/lib/desktop"
import { kvGetJson, kvSetJson } from "@/lib/storage/adapter"
import { preloadedPreference } from "@/lib/storage/preloadedPreference"
import { log } from "@/lib/log"
import {
	ANALYTICS_CONSENT_KV_KEY,
	ANALYTICS_HOST,
	ANALYTICS_SCRIPT_URL,
	analyticsConsentSchema,
	analyticsPageUrl,
	isAnalyticsHost,
	staticRouteSegments,
	type AnalyticsConsent
} from "@/lib/analytics.logic"

// The visitor's analytics choice, per browser (kv is per origin, not per account, and survives a sign-out like the
// previous app's choice did), read during boot after the legacy import (lib/sdk/boot.ts). Page views go out only
// with "full", in a browser on the production host; the desktop app never asks and never reports.

type Plausible = ((event: "pageview", options: { u: string }) => void) & { q?: unknown[][] }

declare global {
	interface Window {
		plausible?: Plausible
	}
}

const consent = preloadedPreference<AnalyticsConsent | null>({
	key: ANALYTICS_CONSENT_KV_KEY,
	schema: analyticsConsentSchema.or("null"),
	fallback: null,
	scope: "analytics",
	same: (a, b) => a === b
})

// Whether this page may ask and report: a browser on the production host. Read once; neither changes mid-session.
const ACTIVE = desktopBridge() === undefined && typeof location !== "undefined" && isAnalyticsHost(location.hostname)

export function analyticsActive(): boolean {
	return ACTIVE
}

export const loadAnalyticsConsent = consent.load

// Null until the visitor chooses.
export function useAnalyticsConsent(): AnalyticsConsent | null {
	return useSyncExternalStore(consent.subscribe, consent.get, consent.get)
}

const CHANNEL_NAME = "filen-analytics-consent"

let channel: BroadcastChannel | null = null

// Another tab's choice applies here at once (its prompt goes, reporting starts or stops); it is stored already.
function openChannel(): void {
	if (channel !== null || typeof BroadcastChannel === "undefined") {
		return
	}

	try {
		channel = new BroadcastChannel(CHANNEL_NAME)
	} catch {
		return
	}

	channel.onmessage = (event: MessageEvent) => {
		const next = analyticsConsentSchema(event.data)

		if (!(next instanceof type.errors)) {
			consent.adopt(next)
		}
	}
}

export function setAnalyticsConsent(next: AnalyticsConsent): void {
	consent.set(next)
	openChannel()
	channel?.postMessage(next)
}

// A sign-out's kv wipe keeps the choice, as the previous app's sign-out did. Never on desktop, which holds none.
export async function keepAnalyticsConsentAcrossWipe(wipe: () => Promise<void>): Promise<void> {
	if (desktopBridge() !== undefined) {
		await wipe()

		return
	}

	let kept: AnalyticsConsent | null = null

	try {
		kept = await kvGetJson(ANALYTICS_CONSENT_KV_KEY, analyticsConsentSchema)
	} catch (error) {
		log.warn("analytics", "failed to read the analytics choice before the wipe", error)
	}

	await wipe()

	if (kept === null) {
		return
	}

	try {
		await kvSetJson(ANALYTICS_CONSENT_KV_KEY, kept)
	} catch (error) {
		log.warn("analytics", "failed to restore the analytics choice after the wipe", error)
	}
}

let scriptAdded = false

// The standard queue stub, so calls made before the script runs are replayed by it; the script is added once, only
// after consent. Plausible keeps no cookie and no storage, so opting out has nothing to remove.
function ensureScript(): void {
	if (window.plausible === undefined) {
		const queue: unknown[][] = []

		window.plausible = Object.assign(
			(event: "pageview", options: { u: string }) => {
				queue.push([event, options])
			},
			{ q: queue }
		)
	}

	if (scriptAdded) {
		return
	}

	scriptAdded = true

	const script = document.createElement("script")

	script.src = ANALYTICS_SCRIPT_URL
	script.defer = true
	script.dataset["domain"] = ANALYTICS_HOST
	// A failed load is retried by the next page view; the queue keeps what it holds.
	script.onerror = () => {
		script.remove()
		scriptAdded = false
	}

	document.head.append(script)
}

export interface AnalyticsRouter {
	routesByPath: object
	state: { location: { pathname: string } }
	subscribe: (event: "onResolved", listener: (info: { toLocation: { pathname: string } }) => void) => () => void
}

// Started once at startup with the app's router. Everywhere but a browser on the production host it only listens for
// another tab's choice; there it reports each resolved route's redacted URL while the choice is "full", skipping a
// repeat of the last one (a search or hash change).
export function startAnalytics(router: AnalyticsRouter): void {
	if (desktopBridge() !== undefined) {
		return
	}

	openChannel()

	if (!ACTIVE) {
		return
	}

	const segments = staticRouteSegments(Object.keys(router.routesByPath))
	let last: string | null = null

	function report(pathname: string): void {
		if (consent.get() !== "full") {
			return
		}

		const url = analyticsPageUrl(pathname, segments)

		if (url === last) {
			return
		}

		last = url
		ensureScript()
		window.plausible?.("pageview", { u: url })
	}

	router.subscribe("onResolved", info => {
		report(info.toLocation.pathname)
	})

	// The stored choice arriving at boot, or a choice made now: "full" counts the page on screen; anything else stops
	// reporting, and a later opt-in counts the page again.
	consent.subscribe(() => {
		if (consent.get() === "full") {
			report(router.state.location.pathname)
		} else {
			last = null
		}
	})
}
