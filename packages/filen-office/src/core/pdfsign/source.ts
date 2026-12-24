import type { PdfDigestName } from "./types"

// The file's bytes, read on demand (a range port on web, a buffer in tests). Nothing here holds more than one run.
export interface PdfByteSource {
	readonly length: number
	read(offset: number, length: number): Promise<Uint8Array>
}

// An incremental hash (WebCrypto has no streaming digest). update() copies or consumes its bytes before it returns.
export interface PdfDigest {
	update(bytes: Uint8Array): void
	digest(): Promise<Uint8Array>
}

// `length`, when known, is the number of bytes that will be hashed: what lets a small input be hashed in one call.
export type PdfDigestFactory = (name: PdfDigestName, length?: number) => Promise<PdfDigest>

// Digests stream through runs of this size: large enough to amortise a read, small enough to never matter.
export const DIGEST_RUN_BYTES = 4 * 1024 * 1024

export class PdfSourceError extends Error {
	override readonly name = "PdfSourceError"

	constructor() {
		super("read failed")
	}
}

// Reads exactly [offset, offset + length), joining short reads.
export async function readExactly(source: PdfByteSource, offset: number, length: number): Promise<Uint8Array> {
	if (length <= 0) return new Uint8Array(0)
	if (offset < 0 || offset + length > source.length) throw new PdfSourceError()

	const first = await source.read(offset, length)

	if (first.length === length) return first
	if (first.length === 0 || first.length > length) throw new PdfSourceError()

	const out = new Uint8Array(length)
	out.set(first)

	let filled = first.length

	while (filled < length) {
		const chunk = await source.read(offset + filled, length - filled)

		if (chunk.length === 0 || chunk.length > length - filled) throw new PdfSourceError()

		out.set(chunk, filled)
		filled += chunk.length
	}

	return out
}

// Hashes the given byte ranges of the source with every named digest in one pass.
export async function digestRanges(
	source: PdfByteSource,
	ranges: readonly (readonly [number, number])[],
	names: readonly PdfDigestName[],
	createDigest: PdfDigestFactory,
	signal?: { readonly aborted: boolean }
): Promise<Map<PdfDigestName, Uint8Array>> {
	const total = ranges.reduce((sum, [, length]) => sum + Math.max(0, length), 0)
	const digests = await Promise.all([...new Set(names)].map(async name => [name, await createDigest(name, total)] as const))

	for (const [start, length] of ranges) {
		for (let at = start; at < start + length; at += DIGEST_RUN_BYTES) {
			if (signal?.aborted === true) throw new PdfSourceError()

			const run = await readExactly(source, at, Math.min(DIGEST_RUN_BYTES, start + length - at))

			for (const [, digest] of digests) digest.update(run)
		}
	}

	return new Map(await Promise.all(digests.map(async ([name, digest]) => [name, await digest.digest()] as const)))
}

export interface DigestRequest {
	readonly name: PdfDigestName
	// Ascending.
	readonly ranges: readonly (readonly [number, number])[]
}

// Hashes what each request names while reading the source once, up to where the last range ends. The digests are
// created without a length, so all of them stream. A failed read (or an abort) ends the pass: the requests whose ranges
// were read by then have their digest, the others have none.
export async function digestInOnePass<T extends DigestRequest>(
	source: PdfByteSource,
	requests: readonly T[],
	createDigest: PdfDigestFactory,
	signal?: { readonly aborted: boolean }
): Promise<Map<T, Uint8Array>> {
	const done = new Map<T, Uint8Array>()

	try {
		const open = await Promise.all(
			requests.map(async request => ({
				request,
				digest: await createDigest(request.name),
				end: Math.max(0, ...request.ranges.map(([start, length]) => start + length))
			}))
		)
		let at = 0

		// Runs stop at every end, so that a read past it cannot fail what is complete there.
		for (const end of [...new Set(open.map(item => item.end))].sort((a, b) => a - b)) {
			while (at < end) {
				if (signal?.aborted === true) throw new PdfSourceError()

				const run = await readExactly(source, at, Math.min(DIGEST_RUN_BYTES, end - at))

				for (const { request, digest } of open) {
					for (const [start, length] of request.ranges) {
						const from = Math.max(at, start)
						const to = Math.min(at + run.length, start + length)

						if (from < to) digest.update(run.subarray(from - at, to - at))
					}
				}

				at += run.length
			}

			for (const item of open) if (item.end === end) done.set(item.request, await item.digest.digest())
		}
	} catch {
		// What is not in `done` could not be read.
	}

	return done
}

export async function digestBytes(bytes: Uint8Array, name: PdfDigestName, createDigest: PdfDigestFactory): Promise<Uint8Array> {
	const digest = await createDigest(name, bytes.length)

	digest.update(bytes)

	return digest.digest()
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false

	let diff = 0

	for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)

	return diff === 0
}
