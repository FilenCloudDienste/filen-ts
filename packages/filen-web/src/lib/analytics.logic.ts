import { type } from "arktype"

// Opt-in page statistics (a self-hosted, cookieless Plausible), on the production web host only. Free of storage and
// DOM imports: the legacy import and the tests read it.

export const ANALYTICS_HOST = "app.filen.io"

export const ANALYTICS_SCRIPT_URL = "https://analytics.filen.io/js/script.manual.js"

// "full" reports page views, "needed" does not; absent means the visitor has not chosen yet.
export const ANALYTICS_CONSENT_KV_KEY = "privacy.analyticsConsent.v1"

export const analyticsConsentSchema = type("'full'|'needed'")

export type AnalyticsConsent = typeof analyticsConsentSchema.infer

// Staging, preview deployments, localhost and e2e never report and never ask.
export function isAnalyticsHost(hostname: string): boolean {
	return hostname === ANALYTICS_HOST
}

export const REDACTED_SEGMENT = ":id"

// The literal path segments of the route tree's paths ("/drive/$" gives "drive"); params and splats are no segment.
export function staticRouteSegments(paths: Iterable<string>): Set<string> {
	const segments = new Set<string>()

	for (const path of paths) {
		for (const segment of path.split("/")) {
			if (segment.length > 0 && !segment.startsWith("$")) {
				segments.add(segment.toLowerCase())
			}
		}
	}

	return segments
}

// The URL a page view reports: the production origin and the path, where every segment that is not a literal of the
// route tree (an item uuid, a pair id, a plan, a section name, anything typed into a 404) reads ":id", and a run of
// them collapses to one. No query and no hash: a public link's key lives in the hash.
export function analyticsPageUrl(pathname: string, staticSegments: ReadonlySet<string>): string {
	const path = pathname.split(/[?#]/, 1)[0] ?? ""
	const segments: string[] = []

	for (const segment of path.split("/")) {
		if (segment.length === 0) {
			continue
		}

		const literal = segment.toLowerCase()

		if (staticSegments.has(literal)) {
			segments.push(literal)
		} else if (segments.at(-1) !== REDACTED_SEGMENT) {
			segments.push(REDACTED_SEGMENT)
		}
	}

	return `https://${ANALYTICS_HOST}/${segments.join("/")}`
}
