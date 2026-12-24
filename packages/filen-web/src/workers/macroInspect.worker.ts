/// <reference lib="webworker" />
import { inspectMacros } from "@filen/office/dom/macros/inspect"
import { crc32, type ByteSource } from "@filen/office/core/opc"
import { Integer, ObjectIdentifier, OctetString, Sequence, fromBER } from "asn1js"
import { ExtKeyUsage, RSAPublicKey } from "pkijs"
import type { MacroInspectNotice, MacroInspectReply } from "@/features/office/macros/inspect"
import { BlockCache } from "@/lib/media/blockCache"
import { rangePortReader } from "@/lib/media/rangePort"

// The macro inspection worker: one throwaway worker per inspection. It parses
// the document's macro project, lists its modules, checks for stomping and verifies its signatures from the raw bytes,
// and never executes any of it: nothing here reaches the interpreter (core/macros/lang). The page terminates it after
// its one reply, and after MACRO_INSPECTION_KILL_MS whatever it is doing, so a parser stuck on hostile bytes cannot
// outlive its budget (features/office/macros/inspect.ts). The time spent waiting for a range of the document is not
// counted, so the page is told when each read starts and ends. Only the first message is served.

// The DER classes the signature check reads with: the asn1js and pkijs @filen/office's CMS parser uses, imported
// here so that only this worker bundles them.
const DER = { asn1js: { Integer, ObjectIdentifier, OctetString, Sequence, fromBER }, pkijs: { ExtKeyUsage, RSAPublicKey } }

let served = false

function notify(read: MacroInspectNotice["read"]): void {
	self.postMessage({ read } satisfies MacroInspectNotice)
}

// Blocks held: the archive's directory, the project and the parts read beside it, a few MiB until the worker ends.
const BLOCK_CAPACITY = 8

// A document read through a range port, in whole blocks each fetched once: the readers ask for a few bytes at a time,
// and every request costs the serving side a whole chunk. Every fetch is checked against the CRC-32 the serving side
// computed, so the project digest consent binds to is over the file's own bytes. What read() returns may be a view of a
// held block: never to be changed or transferred. The worker's termination ends the reads.
function rangeSource(port: MessagePort, size: number): ByteSource {
	const reader = rangePortReader(port)
	const blocks = new BlockCache(
		size,
		async (start, end, signal) => {
			notify("start")

			// The end is told before anything looks at the bytes: the page's budget runs again from there.
			const read = await reader.readChecked(start, end, 0, signal).finally(() => {
				notify("end")
			})

			if (read.bytes.length !== end - start || crc32(read.bytes, 0) !== read.crc)
				throw new Error("a range of the document arrived damaged")

			return read.bytes
		},
		{ capacity: BLOCK_CAPACITY, readAhead: 0 }
	)

	return {
		size,
		async read(offset, length) {
			if (offset < 0 || length < 0 || offset + length > size) throw new RangeError("Read outside the document")

			// The cache refuses an empty range.
			return length === 0 ? new Uint8Array(0) : blocks.read(offset, offset + length)
		}
	}
}

// The input: the document's bytes, or a range port over it with its size.
function sourceOf(data: unknown): Uint8Array | ByteSource | undefined {
	if (data instanceof Uint8Array) return data

	if (typeof data !== "object" || data === null) return undefined

	const port: unknown = Reflect.get(data, "port")
	const size: unknown = Reflect.get(data, "size")

	return Reflect.get(data, "kind") === "range" &&
		port instanceof MessagePort &&
		typeof size === "number" &&
		Number.isSafeInteger(size) &&
		size >= 0
		? rangeSource(port, size)
		: undefined
}

self.addEventListener("message", (event: MessageEvent<unknown>) => {
	if (served) {
		return
	}

	served = true

	const source = sourceOf(event.data)

	if (source === undefined) {
		self.postMessage({ ok: false, error: "the inspection input is not a document" } satisfies MacroInspectReply)

		return
	}

	void inspectMacros(source, { der: DER }).then(
		inspection => {
			self.postMessage({ ok: true, inspection } satisfies MacroInspectReply)
		},
		(error: unknown) => {
			self.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) } satisfies MacroInspectReply)
		}
	)
})
