import { type TFunction } from "i18next"
import { formatRelativeTimeCore } from "@filen/shared"
import { formatShortDate } from "@/lib/formatDate"

const STANDALONE_KEYS = {
	justNow: "relativeJustNow",
	minutesAgo: "relativeMinutesAgo",
	hoursAgo: "relativeHoursAgo",
	daysAgo: "relativeDaysAgo"
} as const

const INLINE_KEYS = {
	justNow: "relativeJustNowInline",
	minutesAgo: "relativeMinutesAgoInline",
	hoursAgo: "relativeHoursAgoInline",
	daysAgo: "relativeDaysAgoInline"
} as const

// Formats a millisecond timestamp as a relative label ("Just now", "5 minutes ago", "2 hours ago",
// "3 days ago") for the recent past, falling back to an absolute date once it is older than the
// shared cutoff. `t` is passed in rather than imported so this module carries no i18n dependency.
//
// `t` must resolve the shared `relative*` keys (locales/en/common.ts) — callers on a feature namespace
// pass a common-bound `t` (useTranslation("common")). Clock skew / future timestamps collapse to
// "Just now" rather than a negative count.
//
// `now` is required: every caller renders, and a clock read inside this call is invisible to the React
// Compiler's memo keys, so the label would freeze. Pass useNowMinute() so the label follows the shared
// minute tick.
//
// `inline` is for a label placed inside a sentence ("Updated just now"): it has its own keys, since the
// first letter's case is up to each language. Alone or after a separator the label takes the default.
export function formatRelativeTime(timestamp: number, t: TFunction, now: number, { inline = false }: { inline?: boolean } = {}): string {
	const keys = inline ? INLINE_KEYS : STANDALONE_KEYS

	return formatRelativeTimeCore(
		timestamp,
		// TFunction's overloaded signature isn't itself assignable to a plain (key, options?) => string
		// under this app's exactOptionalPropertyTypes — narrowing `opts` before calling keeps each branch
		// concrete instead of a union-with-undefined, which is what TFunction actually accepts. Only "just now"
		// comes without a count, and only it takes none.
		(key, opts) => (opts === undefined ? t(keys.justNow) : t(key, opts)),
		keys,
		formatShortDate,
		now
	)
}
