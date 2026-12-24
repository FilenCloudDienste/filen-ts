const PAIR_PATH = /^\/sync\/([^/]+)/

// The pair whose page or tab a raw pathname shows; null on the Sync index and elsewhere. Decoded: the id of a pair the
// engine does not hold has a colon ("legacy:<uuid>"), which the URL encodes.
export function pairIdFromPath(pathname: string): string | null {
	const segment = PAIR_PATH.exec(pathname)?.[1]

	if (segment === undefined) {
		return null
	}

	try {
		return decodeURIComponent(segment)
	} catch {
		return segment
	}
}
