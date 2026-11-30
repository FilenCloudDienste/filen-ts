import type { ReleasesBucket, StoredObject, StoredObjectBody } from "../bucket.ts"

interface Entry {
	bytes: Uint8Array
	contentType: string | undefined
	httpEtag: string
	uploaded: Date
}

// An in-memory R2 stand-in: the subset of R2Bucket the Worker calls, with a log of every call.
export class FakeBucket implements ReleasesBucket {
	readonly calls: string[] = []
	private readonly entries = new Map<string, Entry>()
	private readonly pageSize: number
	private serial = 0

	constructor(pageSize = 1000) {
		this.pageSize = pageSize
	}

	put(key: string, data: Uint8Array | string, contentType?: string): void {
		const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data

		this.serial++
		this.entries.set(key, {
			bytes,
			contentType,
			httpEtag: `"etag-${this.serial}"`,
			uploaded: new Date(Date.UTC(2026, 0, 1, 0, 0, this.serial))
		})
	}

	async head(key: string): Promise<StoredObject | null> {
		this.calls.push(`head ${key}`)

		const entry = this.entries.get(key)

		return entry === undefined ? null : this.meta(key, entry)
	}

	async get(
		key: string,
		options?: { range?: { offset: number; length: number }; onlyIf?: Headers }
	): Promise<StoredObjectBody | StoredObject | null> {
		this.calls.push(`get ${key}`)

		const entry = this.entries.get(key)

		if (entry === undefined) {
			return null
		}

		const meta = this.meta(key, entry)

		if (options?.onlyIf !== undefined && !this.passes(entry, options.onlyIf)) {
			return meta
		}

		const range = options?.range
		const bytes = range === undefined ? entry.bytes : entry.bytes.subarray(range.offset, range.offset + range.length)

		return {
			...meta,
			body: new Blob([bytes]).stream(),
			text: async () => new TextDecoder().decode(bytes)
		}
	}

	async list(options: {
		prefix: string
		delimiter: "/"
		cursor?: string
	}): Promise<{ objects: StoredObject[]; delimitedPrefixes: string[]; truncated: boolean; cursor?: string }> {
		this.calls.push(`list ${options.prefix}`)

		// R2 pages over keys and prefixes together, in key order.
		const items: ({ kind: "object"; key: string } | { kind: "prefix"; key: string })[] = []
		const seen = new Set<string>()

		for (const key of [...this.entries.keys()].sort()) {
			if (!key.startsWith(options.prefix)) {
				continue
			}

			const slash = key.indexOf(options.delimiter, options.prefix.length)

			if (slash === -1) {
				items.push({ kind: "object", key })
			} else {
				const prefix = key.slice(0, slash + 1)

				if (!seen.has(prefix)) {
					seen.add(prefix)
					items.push({ kind: "prefix", key: prefix })
				}
			}
		}

		const start = options.cursor === undefined ? 0 : Number(options.cursor)
		const page = items.slice(start, start + this.pageSize)
		const next = start + page.length
		const objects: StoredObject[] = []
		const delimitedPrefixes: string[] = []

		for (const item of page) {
			if (item.kind === "prefix") {
				delimitedPrefixes.push(item.key)
			} else {
				const entry = this.entries.get(item.key)

				if (entry !== undefined) {
					objects.push(this.meta(item.key, entry))
				}
			}
		}

		return next < items.length
			? { objects, delimitedPrefixes, truncated: true, cursor: String(next) }
			: { objects, delimitedPrefixes, truncated: false }
	}

	// R2's onlyIf, evaluated in the RFC 9110 §13.2.2 order.
	private passes(entry: Entry, headers: Headers): boolean {
		const seconds = Math.floor(entry.uploaded.getTime() / 1000) * 1000
		const ifMatch = headers.get("If-Match")

		if (ifMatch !== null) {
			const tags = ifMatch.split(",").map(tag => tag.trim())

			if (!tags.includes("*") && !tags.includes(entry.httpEtag)) {
				return false
			}
		} else {
			const ifUnmodifiedSince = Date.parse(headers.get("If-Unmodified-Since") ?? "")

			if (!Number.isNaN(ifUnmodifiedSince) && seconds > ifUnmodifiedSince) {
				return false
			}
		}

		const ifNoneMatch = headers.get("If-None-Match")

		if (ifNoneMatch !== null) {
			const tags = ifNoneMatch.split(",").map(tag => tag.trim().replace(/^W\//, ""))

			return !tags.includes("*") && !tags.includes(entry.httpEtag)
		}

		const ifModifiedSince = headers.get("If-Modified-Since")

		if (ifModifiedSince !== null) {
			const since = Date.parse(ifModifiedSince)

			// HTTP dates have whole-second precision.
			return Number.isNaN(since) || seconds > since
		}

		return true
	}

	private meta(key: string, entry: Entry): StoredObject {
		return {
			key,
			size: entry.bytes.byteLength,
			httpEtag: entry.httpEtag,
			uploaded: entry.uploaded,
			writeHttpMetadata: headers => {
				if (entry.contentType !== undefined) {
					headers.set("Content-Type", entry.contentType)
				}
			}
		}
	}
}
