import { Buffer } from "buffer"
import { decodeHexKey, isUuid } from "@filen/shared"

// Single source of truth for what a Filen public link looks like — both BUILDING one (the drive
// link dialog imports the prefixes + builder here) and resolving one (the /f/ /d/ route logic imports
// from here; the previous web app's links are rewritten to this format by lib/legacyUrl.logic.ts). Pure: no network, no React, no SDK — just string shapes.
//
// ★ SECURITY: the decryption key ALWAYS rides the URL FRAGMENT (after '#'), never the path or a
// query param. A fragment is never sent to any server, so the key stays entirely client-side — the
// same property old-web's hash-router links had implicitly. Nothing in this module may move the key
// out of the fragment, and no caller may log it.
//
// FORMAT ERAS (both recognized; only the NEW one is emitted):
//   NEW (this app, path-based):   <origin>/f/<uuid>#<hexkey>              → f = file, d = directory (this app's own scheme)
//   LEGACY (old-web, hash-router): https://app.filen.io/#/f/<uuid>%23<key> → f = folder, d = download (a file): the legacy naming
// The letters are DELIBERATELY swapped between eras. PARSING both eras is owned by @filen/shared's
// parseFilenPublicLink; only the BUILD side (prefixes below) stays app-local, since mobile still
// builds legacy-format links and web builds NEW-format ones.

// NEW-format paths (the letters deliberately differ from the legacy naming, where f meant folder and d
// meant download): /f/ = file, /d/ = directory. The builder appends `<uuid>#<hexkey>` with a LITERAL '#'
// so the key lands in a real fragment.
const FILE_PUBLIC_LINK_PATH = "/f/"
const DIRECTORY_PUBLIC_LINK_PATH = "/d/"

export type PublicLinkKind = "file" | "directory"

// The NEW-format link the drive dialog copies to the clipboard: `<origin>/<f|d>/<uuid>#<hexkey>`. The
// origin is the one this app is served from (production, staging or a dev server; the desktop app
// passes the web app's, linkDialog.logic.ts): a link opens in this same app, and the key in the
// fragment never reaches any server, whichever it is. `keyPlain` is the SDK's plaintext key; it is
// hex-encoded here purely for URL-safety, decoded back on open. A literal '#' (not
// encodeURIComponent) so the key is a genuine fragment.
export function buildPublicLinkUrl(kind: PublicLinkKind, uuid: string, keyPlain: string, origin: string = location.origin): string {
	const path = kind === "file" ? FILE_PUBLIC_LINK_PATH : DIRECTORY_PUBLIC_LINK_PATH

	return `${origin}${path}${uuid}#${Buffer.from(keyPlain, "utf-8").toString("hex")}`
}

function stripLeadingHash(fragment: string): string {
	return fragment.startsWith("#") ? fragment.slice(1) : fragment
}

// What a chat or mail autolinker can pull in after a link. No key alphabet holds any of it: hex, and the raw keys'
// [A-Za-z0-9_-].
const TRAILING_LINK_PUNCTUATION = ".,;:!)/"

export function stripTrailingLinkPunctuation(value: string): string {
	let end = value.length

	while (end > 0 && TRAILING_LINK_PUNCTUATION.includes(value.charAt(end - 1))) {
		end--
	}

	return end === value.length ? value : value.slice(0, end)
}

const HEX_RE = /^[0-9a-f]+$/i
// A raw key from an older link, taken verbatim.
const RAW_KEY_LENGTH = 32

// Decodes the key carried in a route's URL fragment to the SDK's plaintext key: an all-hex fragment is a hex-encoded
// 32- or 64-char key (64 or 128 hex chars), anything else a raw 32-char key. Any other length was cut short (line
// wrapping, a partial copy), so it returns null and the route reports the link as incomplete.
function decodeLinkKeyFragment(fragment: string): string | null {
	const trimmed = stripTrailingLinkPunctuation(stripLeadingHash(fragment))

	if (HEX_RE.test(trimmed)) {
		return trimmed.length === 64 || trimmed.length === 128 ? decodeHexKey(trimmed) : null
	}

	return trimmed.length === RAW_KEY_LENGTH ? trimmed : null
}

export interface ResolvedRouteLink {
	uuid: string
	key: string
}

// Route-side resolution: the KIND is fixed by which route rendered (/f/ = file, /d/ = dir), so only
// the uuid + key are resolved here. The uuid comes from the path param; the key from the URL fragment
// (window.location.hash) so it stays client-side. Defensive fallback for a hand-built link that put
// the key in the PATH via %23 instead of a real fragment: split the param on the first %23/# and take
// the tail as the key. A bad uuid is "invalid"; a missing, cut-short or undecodable key is "incomplete"
// (the link was cut off at or before the '#'), so the page can ask for the full link.
export type RouteLinkResolution = ({ status: "ok" } & ResolvedRouteLink) | { status: "invalid" } | { status: "incomplete" }

export function inspectRouteLink(uuidParam: string, hash: string): RouteLinkResolution {
	let uuid = uuidParam
	let rawKey = stripLeadingHash(hash)

	if (rawKey.length === 0) {
		const m = /^(.*?)(?:%23|#)(.+)$/.exec(uuidParam)
		const splitUuid = m?.[1]
		const splitKey = m?.[2]

		if (splitUuid !== undefined && splitKey !== undefined) {
			uuid = splitUuid
			rawKey = splitKey
		}
	}

	// Nothing follows the uuid, so an autolinker's trailing punctuation lands on it instead.
	if (rawKey.length === 0) {
		uuid = stripTrailingLinkPunctuation(uuid)
	}

	uuid = uuid.toLowerCase()

	if (!isUuid(uuid)) {
		return { status: "invalid" }
	}

	const key = decodeLinkKeyFragment(rawKey)

	return key === null ? { status: "incomplete" } : { status: "ok", uuid, key }
}

// Null for any unresolvable link; callers that must tell the two failures apart use inspectRouteLink.
export function resolveRouteLink(uuidParam: string, hash: string): ResolvedRouteLink | null {
	const result = inspectRouteLink(uuidParam, hash)

	return result.status === "ok" ? { uuid: result.uuid, key: result.key } : null
}

const UUID_LENGTH = 36

// The fragment of a router location while it is still the mounted link's own address; null once the location has moved
// elsewhere, which it does before the link's view unmounts.
export function routeLinkFragment(kind: PublicLinkKind, uuidParam: string, location: { pathname: string; hash: string }): string | null {
	const path = kind === "file" ? FILE_PUBLIC_LINK_PATH : DIRECTORY_PUBLIC_LINK_PATH

	// Only the uuid: a key in the path is decoded in the param but not in the pathname. The router matches a route's
	// letter in either case.
	const address = `${path}${uuidParam.slice(0, UUID_LENGTH)}`.toLowerCase()

	return location.pathname.toLowerCase().startsWith(address) ? location.hash : null
}

const LINK_PATHNAME_RE = /^\/([fd])\/([^/]+)\/?$/i

// The link an abuse report names. The report endpoint takes a key only in the fragment, so a link opened with it in the
// path is rebuilt; every other address is reported as it is.
export function reportableLinkUrl(location: { href: string; origin: string; pathname: string; hash: string }): string {
	const [, letter, segment] = LINK_PATHNAME_RE.exec(location.pathname) ?? []
	const link = location.hash === "" && segment !== undefined ? resolveRouteLink(segment, "") : null

	return link === null
		? location.href
		: buildPublicLinkUrl(letter?.toLowerCase() === "f" ? "file" : "directory", link.uuid, link.key, location.origin)
}
