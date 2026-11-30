// The only Content-Types a page-reachable route serves inline: never a file's own claimed mime unchecked, never
// text/html. video/audio use a broad codec-agnostic pattern (container and codec mimes vary widely, and the route's
// nosniff header is the real defense there); images use a small exact set instead of `image/*`, since svg+xml
// needs an exact entry rather than a pattern. Anything else is served as an attachment. Every serving site
// re-checks with this predicate itself and never trusts that the page applied it.
const INLINE_MEDIA_MIME_RE = /^(video|audio)\/[a-z0-9.+-]+$/
const INLINE_IMAGE_MIME_ALLOWLIST = new Set([
	"image/jpeg",
	"image/png",
	"image/gif",
	"image/webp",
	"image/svg+xml",
	"image/bmp",
	"image/x-icon",
	"image/apng",
	"image/avif",
	// Only offered where this browser decodes them itself (nativeImageSupport.ts, streamsNatively).
	"image/heic",
	"image/heif",
	"image/jxl"
])

export function isAllowedInlineContentType(contentType: string): boolean {
	const normalized = contentType.toLowerCase().trim()

	return INLINE_MEDIA_MIME_RE.test(normalized) || INLINE_IMAGE_MIME_ALLOWLIST.has(normalized)
}
