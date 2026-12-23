import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type {
	AnyFile,
	AnyNormalDir,
	ArchiveEntry,
	CompressFormat,
	CompressItemsParams,
	CompressReport,
	Dir,
	DirMeta,
	DownloadArchiveEntryParams,
	EntryDownloadPhase,
	EntryDownloadReport,
	EntryDownloadUpdate,
	ExtractArchiveEntriesParams,
	ExtractArchiveParams,
	ExtractReport,
	UuidStr,
	ExtractUpdate,
	ListArchiveParams,
	ListReport,
	ListUpdate,
	OpenArchiveReaderParams,
	StringifiedClient
} from "@filen/sdk-rs"
import type {
	CompressJobEvent,
	EntryJobParams,
	EntryProgress,
	ExtractJobEvent,
	ListJobEvent,
	ListJobParams,
	SdkWorkerApi
} from "@/workers/sdk.worker"
import type { ListReportDTO } from "@/lib/sdk/jobErrors"
import { getCachedDir } from "@/features/drive/lib/cache"
import { liveSdkError, sdkErrorDTO } from "@/tests/support/sdkError"
import type { ErrorDTO } from "@/lib/sdk/errors"
import { testUuid } from "@/tests/support/uuid"

// The worker's archive bridge against a stand-in client: only the wasm module and Comlink's expose are
// replaced, so the registries, the callback wrapping and the call lifecycle are the real ones.
interface FakePause {
	pause: () => void
	isPaused: () => boolean
	free: () => void
	freed: number
}

interface Signals {
	managedFuture: { abortSignal: AbortSignal; pauseSignal: FakePause }
}
type Password = string | null | undefined

const { exposed, fakeClient, helpers } = vi.hoisted(() => ({
	exposed: new Map<"api", unknown>(),
	fakeClient: {
		root: () => ({ uuid: "root" }),
		getDirOptional: vi.fn<(uuid: string) => Promise<unknown>>(),
		listDir: vi.fn<(dir: unknown) => Promise<{ dirs: unknown[]; files: unknown[] }>>(),
		compressItems: vi.fn<(params: CompressItemsParams & Signals, password?: Password) => Promise<CompressReport>>(),
		extractArchive: vi.fn<(params: ExtractArchiveParams & Signals, password?: Password) => Promise<ExtractReport>>(),
		extractArchiveEntries: vi.fn<(params: ExtractArchiveEntriesParams & Signals, password?: Password) => Promise<ExtractReport>>(),
		listArchive: vi.fn<(params: ListArchiveParams & Signals, password?: Password) => Promise<ListReport>>(),
		downloadArchiveEntry: vi.fn<(params: DownloadArchiveEntryParams & Signals, password?: Password) => Promise<EntryDownloadReport>>(),
		openArchiveReader: vi.fn<(params: OpenArchiveReaderParams, password?: Password) => Promise<unknown>>(),
		archiveCodecMemBudget: vi.fn(() => 128n * 1024n * 1024n),
		free: vi.fn()
	},
	helpers: {
		archiveExtension: vi.fn((format: { type: string }) => `.${format.type}`),
		archiveEncoderMemory: vi.fn<(format: { type: string }) => bigint>(),
		archiveFormatLevels: vi.fn<(format: { type: string }) => unknown>(),
		archiveMaxLevel: vi.fn<(format: { type: string }, budget: bigint) => number | undefined>(),
		archiveFormatOfName: vi.fn((name: string) => (name.endsWith(".zip") ? { type: "zip" } : undefined)),
		archiveDefaultName: vi.fn((name: string) => name.replace(/\.zip$/, ""))
	}
}))

vi.mock("@filen/sdk-rs", () => {
	class PauseSignal {
		paused = false
		freed = 0

		pause(): void {
			this.paused = true
		}

		resume(): void {
			this.paused = false
		}

		isPaused(): boolean {
			return this.paused
		}

		free(): void {
			this.freed++
		}
	}

	// The wasm class is no Error; this one is only so it can be thrown here.
	class EntryNameErrorJS extends Error {
		freed = 0
		reason: string

		constructor(reason: string) {
			super(reason)
			this.reason = reason
		}

		kind(): string {
			return this.reason
		}

		free(): void {
			this.freed++
		}
	}

	return {
		default: vi.fn(),
		initThreadPool: vi.fn(),
		PauseSignal,
		EntryNameErrorJS,
		parseName: (name: string) => {
			if (name.includes(":")) {
				throw new EntryNameErrorJS("ForbiddenChar")
			}

			if (name === "boom") {
				throw new Error("wasm gone")
			}

			return name
		},
		encodeName: (name: string) => {
			if (name === "a:b") {
				return "a：b"
			}

			throw new EntryNameErrorJS("TooLong")
		},
		UnauthClient: { from_config: () => ({ free: vi.fn(), fromStringified: () => fakeClient }) },
		...helpers
	}
})

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		exposed.set("api", api)
	},
	proxy: (value: unknown) => value,
	transfer: (value: unknown) => value
}))

await import("@/workers/sdk.worker")

// What the page sees: every call answers with a promise.
const api = exposed.get("api") as Remote<SdkWorkerApi>

const ARCHIVE = { type: "file", uuid: testUuid("archive") } as unknown as AnyFile
// A real uuid: the worker answers a malformed one (testUuid's readable labels) as not found unasked.
const DEST = "0d0d0d0d-0000-4000-8000-000000000000" as UuidStr
const DEST_DIR = { uuid: DEST, meta: { type: "decoded", data: { name: "dest" } } }
const ZIP: CompressFormat = { type: "zip", method: { type: "deflate", level: 6 } }

function itemCounts(): ExtractReport["counts"] {
	return {
		dirsCreated: 0n,
		dirsFailed: 0n,
		filesDone: 0n,
		filesFailed: 0n,
		bytesDone: 0n,
		bytesFailed: 0n,
		dirsNotAttempted: 0n,
		filesNotAttempted: 0n,
		bytesNotAttempted: 0n,
		entriesSkipped: 0n,
		bytesSkipped: 0n
	}
}

const COMPRESS_REPORT: CompressReport = {
	archive: undefined,
	skipped: [],
	renamed: [],
	totals: { dirs: 0n, files: 1n, bytes: 1n },
	counts: { filesDone: 1n, entriesSkipped: 0n, bytesSkipped: 0n, bytesRead: 1n, bytesWritten: 1n, archiveBytes: 1n, bytesVerified: 0n },
	neededBytes: undefined,
	dispositions: [],
	hashMismatch: undefined,
	error: undefined
}

const EXTRACT_REPORT: ExtractReport = {
	topLevel: [],
	failures: [],
	skipped: [],
	renamed: [],
	misleadingNames: [],
	omitted: { skipped: 0n, renamed: 0n, misleadingNames: 0n, failures: 0n, topLevel: 0n },
	archiveBytes: 1n,
	counts: itemCounts(),
	unaccountedBytes: 0n,
	duplicates: undefined,
	dispositions: [],
	error: undefined
}

const ENTRY: ArchiveEntry = {
	id: { archive: testUuid("archive"), index: 0 },
	storedPath: "a.txt",
	storedPathTruncated: false,
	path: { path: "a.txt", rewritten: false, misleading: false },
	kind: { type: "file" },
	size: 1n,
	encrypted: false,
	method: undefined,
	skip: undefined,
	macMetadata: false,
	access: undefined
}

const LIST_REPORT: ListReport = {
	format: { type: "zip" },
	password: "notNeeded",
	entries: [ENTRY],
	omittedEntries: 0n,
	undeliveredEntries: 0n,
	totals: { entries: 1n, dirs: 0n, files: 1n, bytes: 1n, skipped: 0n, bytesSkipped: 0n },
	unaccountedBytes: 0n,
	duplicates: undefined,
	error: undefined
}

const EXTRACT_UPDATE: ExtractUpdate = {
	phase: "extracting",
	runState: "running",
	archiveBytes: 1n,
	counts: itemCounts(),
	bytesRead: 1n,
	active: [],
	events: [],
	bytesPerSecond: undefined,
	etaMs: undefined,
	activeTimeMs: 0n
}

beforeEach(async () => {
	await api.injectClient("session" as unknown as StringifiedClient)
	fakeClient.compressItems.mockResolvedValue(COMPRESS_REPORT)
	fakeClient.extractArchive.mockResolvedValue(EXTRACT_REPORT)
	fakeClient.extractArchiveEntries.mockResolvedValue(EXTRACT_REPORT)
	fakeClient.listArchive.mockResolvedValue(LIST_REPORT)
	fakeClient.getDirOptional.mockResolvedValue(DEST_DIR)
	// A reader's calls reach the client's own listing and entry download mocks, with the password it was opened under.
	fakeClient.openArchiveReader.mockImplementation((_params, password) =>
		Promise.resolve({
			format: { type: "zip" },
			list: (params: ListArchiveParams & Signals) => fakeClient.listArchive(params, password),
			downloadEntry: (params: DownloadArchiveEntryParams & Signals) => fakeClient.downloadArchiveEntry(params, password),
			entryByteAccess: () => Promise.resolve({ type: "whole", size: 0n }),
			close: vi.fn(),
			free: vi.fn()
		})
	)
})

// A listing through a reader of its own, opened under `password`.
async function listThroughReader(
	jobId: string,
	params: ListJobParams,
	password: string | undefined,
	onEvent: (event: ListJobEvent) => void
): Promise<ListReportDTO> {
	await api.openArchiveReader(`reader-${jobId}`, ARCHIVE, false, password)

	return api.listArchiveReader(`reader-${jobId}`, jobId, params, onEvent)
}

// An entry saved through a reader of its own, opened under `password`.
async function downloadThroughReader(
	transferId: string,
	params: EntryJobParams,
	password: string | undefined,
	writer: WritableStream<Uint8Array>,
	onUpdate: (progress: EntryProgress) => void
): Promise<boolean> {
	await api.openArchiveReader(`reader-${transferId}`, params.archive, false, password)

	return api.downloadReaderEntry(`reader-${transferId}`, transferId, params, writer, onUpdate)
}

function compressParams(
	overrides: Partial<Parameters<SdkWorkerApi["compressItems"]>[1]> = {}
): Parameters<SdkWorkerApi["compressItems"]>[1] {
	return { items: [], destinationUuid: null, name: "a.zip", format: ZIP, maxBytes: undefined, dispose: undefined, ...overrides }
}

function extractParams(
	overrides: Partial<Parameters<SdkWorkerApi["extractArchive"]>[1]> = {}
): Parameters<SdkWorkerApi["extractArchive"]>[1] {
	return {
		archive: ARCHIVE,
		destinationUuid: null,
		root: { type: "newFolder" },
		maxBytes: undefined,
		skipMacMetadata: undefined,
		dispose: undefined,
		...overrides
	}
}

function lastCall<P>(mock: { mock: { calls: P[] } }): P {
	const call = mock.mock.calls.at(-1)

	if (call === undefined) {
		throw new Error("no call")
	}

	return call
}

describe("sdk worker lookups", () => {
	it("answers a malformed uuid (a hand-edited URL) as not found without asking the SDK", async () => {
		fakeClient.getDirOptional.mockClear()

		await expect(api.getDirectory("not-a-uuid")).resolves.toBeUndefined()
		expect(fakeClient.getDirOptional).not.toHaveBeenCalled()

		await expect(api.getDirectory(DEST)).resolves.toEqual(DEST_DIR)
		expect(fakeClient.getDirOptional).toHaveBeenCalledWith(DEST)
	})

	// The breadcrumb's request contract on the shipped wiring: a crumb's name and the current directory's listing
	// share one lookup when cold, and a directory this session already holds costs none.
	describe("owned directory resolve", () => {
		const CRUMB = "0c0c0c0c-0000-4000-8000-000000000000" as UuidStr

		function crumbDir(meta: DirMeta): Dir {
			return { uuid: CRUMB, parent: testUuid("parent"), color: "default", timestamp: 1n, favorited: false, meta }
		}

		// Holds every lookup open until released, so concurrent asks overlap for certain.
		function gateLookups(dir: Dir): () => void {
			let release = (): void => undefined
			const gate = new Promise<void>(resolve => {
				release = resolve
			})

			fakeClient.getDirOptional.mockClear()
			fakeClient.getDirOptional.mockImplementation(async uuid => {
				await gate

				return uuid === dir.uuid ? dir : undefined
			})

			return release
		}

		beforeEach(() => {
			fakeClient.listDir.mockClear()
			fakeClient.listDir.mockResolvedValue({ dirs: [], files: [] })
		})

		it("shares one cold lookup between a listing and its crumb's name, and none once warm", async () => {
			const dir = crumbDir({ type: "decoded", data: { name: "Crumb" } })
			const release = gateLookups(dir)
			const listing = api.listDirectory({ kind: "uuid", uuid: CRUMB })
			const name = api.resolveDirectoryName(CRUMB)

			release()

			await expect(Promise.all([listing, name])).resolves.toEqual([{ dirs: [], files: [] }, "Crumb"])
			expect(fakeClient.getDirOptional).toHaveBeenCalledTimes(1)
			expect(fakeClient.listDir).toHaveBeenCalledWith(dir)

			await expect(api.resolveDirectoryName(CRUMB)).resolves.toBe("Crumb")
			await expect(api.listDirectory({ kind: "uuid", uuid: CRUMB })).resolves.toEqual({ dirs: [], files: [] })
			expect(fakeClient.getDirOptional).toHaveBeenCalledTimes(1)
		})

		it("shares one cold lookup between concurrent name resolves", async () => {
			const release = gateLookups(crumbDir({ type: "decoded", data: { name: "Crumb" } }))
			const names = Promise.all([api.resolveDirectoryName(CRUMB), api.resolveDirectoryName(CRUMB)])

			release()

			await expect(names).resolves.toEqual(["Crumb", "Crumb"])
			expect(fakeClient.getDirOptional).toHaveBeenCalledTimes(1)
		})

		// No cached name to answer from, so the resolve reaches the held directory itself.
		it("resolves a held directory whose name did not decrypt without a lookup", async () => {
			const release = gateLookups(crumbDir({ type: "encrypted", data: "ciphertext" }))

			release()

			await expect(api.resolveDirectoryName(CRUMB)).resolves.toBeNull()
			expect(fakeClient.getDirOptional).toHaveBeenCalledTimes(1)

			await expect(api.resolveDirectoryName(CRUMB)).resolves.toBeNull()
			expect(fakeClient.getDirOptional).toHaveBeenCalledTimes(1)
		})
	})
})

describe("sdk worker archives", () => {
	it("leaves out the options a compress was not given, and passes an empty password as none", async () => {
		await api.compressItems("plain", compressParams(), "", () => undefined)

		const [params, password] = lastCall(fakeClient.compressItems)

		expect(params).not.toHaveProperty("maxBytes")
		expect(params).not.toHaveProperty("dispose")
		expect(params).toMatchObject({ name: "a.zip", format: ZIP, destination: { uuid: "root" } })
		expect(lastCall(fakeClient.compressItems)).toHaveLength(2)
		expect(password).toBeUndefined()

		await api.compressItems("full", compressParams({ maxBytes: 5, dispose: "trash" }), "secret", () => undefined)

		expect(lastCall(fakeClient.compressItems)[0]).toMatchObject({ maxBytes: 5, dispose: "trash" })
		expect(lastCall(fakeClient.compressItems)[1]).toBe("secret")

		await api.releaseJob("plain")
		await api.releaseJob("full")
	})

	it("posts a compress's slimmed updates and its archive, and lifts the report's errors", async () => {
		const onEvent = vi.fn<(event: CompressJobEvent) => void>()
		const stopped = liveSdkError("Cancelled", "Error of kind Cancelled")
		const archive = { uuid: testUuid("zip") }

		fakeClient.compressItems.mockImplementation(params => {
			params.onUpdate?.({
				phase: "compressing",
				runState: "running",
				scan: { sourcesDone: 1n, sourcesTotal: 1n, listingBytes: 0n, listingTotalBytes: undefined },
				totals: COMPRESS_REPORT.totals,
				counts: COMPRESS_REPORT.counts,
				active: [],
				events: [],
				bytesPerSecond: undefined,
				etaMs: undefined,
				activeTimeMs: 0n
			})
			params.onArchiveCreated?.(archive as never)

			return Promise.resolve({ ...COMPRESS_REPORT, error: stopped })
		})

		const report = await api.compressItems("events", compressParams(), undefined, onEvent)

		expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(["update", "archiveCreated"])
		expect(onEvent.mock.calls[0]?.[0]).toMatchObject({ update: { omitted: { skipped: 0, renamed: 0, hashMismatches: 0 } } })
		expect(onEvent.mock.calls[1]?.[0]).toEqual({ type: "archiveCreated", archive })
		expect(report.error).toEqual(sdkErrorDTO("Cancelled", "Error of kind Cancelled"))
		expect(stopped.freed).toHaveBeenCalledTimes(1)

		await api.releaseJob("events")
	})

	it("registers an archive job's controls before its destination lookup", async () => {
		const lookup = Promise.withResolvers<unknown>()

		fakeClient.getDirOptional.mockReturnValue(lookup.promise)

		const compress = api.compressItems("compress-lookup", compressParams({ destinationUuid: DEST }), undefined, () => undefined)

		await api.cancelTransfer("compress-lookup")
		lookup.resolve(DEST_DIR)
		await compress

		expect(lastCall(fakeClient.compressItems)[0].managedFuture.abortSignal.aborted).toBe(true)

		await api.releaseJob("compress-lookup")
	})

	it("leaves out the options an extract was not given and caches the directories it creates", async () => {
		const onEvent = vi.fn<(event: ExtractJobEvent) => void>()
		const created = { type: "dir", uuid: testUuid("created"), meta: { type: "decoded", data: { name: "photos" } } }

		fakeClient.extractArchive.mockImplementation(params => {
			params.onTopLevelBatch?.([
				{ key: { type: "root" }, item: created as never },
				{ key: { type: "root" }, item: { type: "file", uuid: testUuid("file") } as never }
			])
			params.onUpdate?.(EXTRACT_UPDATE)

			return Promise.resolve(EXTRACT_REPORT)
		})

		await api.extractArchive("extract", extractParams(), "", onEvent)

		const [params, password] = lastCall(fakeClient.extractArchive)

		for (const key of ["maxBytes", "skipMacMetadata", "dispose"]) {
			expect(params).not.toHaveProperty(key)
		}

		expect(password).toBeUndefined()
		expect(lastCall(fakeClient.extractArchive)).toHaveLength(2)
		expect(getCachedDir(testUuid("created"))).toBe(created)
		expect(getCachedDir(testUuid("file"))).toBeUndefined()
		expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(["topLevelBatch", "update"])
		expect(onEvent.mock.calls[1]?.[0]).toMatchObject({
			update: { omitted: { failures: 0, skipped: 0, renamed: 0, misleadingNames: 0 } }
		})

		await api.extractArchive(
			"extract-full",
			extractParams({ maxBytes: 9, skipMacMetadata: false, dispose: "deletePermanently" }),
			"pw",
			() => undefined
		)

		expect(lastCall(fakeClient.extractArchive)[0]).toMatchObject({ maxBytes: 9, skipMacMetadata: false, dispose: "deletePermanently" })
		expect(lastCall(fakeClient.extractArchive)[1]).toBe("pw")

		await api.releaseJob("extract")
		await api.releaseJob("extract-full")
	})

	it("extracts entries into a directory it was handed without looking one up", async () => {
		const dir = { uuid: testUuid("retry") } as unknown as AnyNormalDir
		const entries = [{ archive: testUuid("archive"), index: 4 }]

		fakeClient.getDirOptional.mockClear()

		await api.extractArchiveEntries(
			"entries",
			{
				archive: ARCHIVE,
				entries,
				base: "a",
				destination: { dir },
				root: { type: "destination" },
				maxBytes: undefined,
				skipMacMetadata: undefined
			},
			undefined,
			() => undefined
		)

		expect(fakeClient.getDirOptional).not.toHaveBeenCalled()
		expect(lastCall(fakeClient.extractArchiveEntries)[0]).toMatchObject({
			entries,
			base: "a",
			destination: dir,
			root: { type: "destination" }
		})
		expect(lastCall(fakeClient.extractArchiveEntries)[0]).not.toHaveProperty("maxBytes")

		await api.extractArchiveEntries(
			"entries-uuid",
			{
				archive: ARCHIVE,
				entries,
				base: "",
				destination: { uuid: DEST },
				root: { type: "newFolder", name: "x" },
				maxBytes: 3,
				skipMacMetadata: true
			},
			"",
			() => undefined
		)

		expect(lastCall(fakeClient.extractArchiveEntries)[0]).toMatchObject({ destination: DEST_DIR, maxBytes: 3, skipMacMetadata: true })
		expect(lastCall(fakeClient.extractArchiveEntries)[1]).toBeUndefined()

		await api.releaseJob("entries")
		await api.releaseJob("entries-uuid")
	})

	it("lifts an extract report's errors", async () => {
		const wrong = liveSdkError("ArchiveWrongPassword", "Error of kind ArchiveWrongPassword")

		fakeClient.extractArchive.mockResolvedValue({ ...EXTRACT_REPORT, error: wrong })

		const report = await api.extractArchive("wrong", extractParams(), "pw", () => undefined)

		expect(report.error).toEqual(sdkErrorDTO("ArchiveWrongPassword", "Error of kind ArchiveWrongPassword"))
		expect(structuredClone(report)).toEqual(report)
		expect(wrong.freed).toHaveBeenCalledTimes(1)

		await api.releaseJob("wrong")
	})

	it("packs a listing's batches, posting what it holds before every update and once more at the end", async () => {
		const onEvent = vi.fn<(event: ListJobEvent) => void>()
		const update = { phase: "reading", runState: "running", entries: 2n } as unknown as ListUpdate

		fakeClient.listArchive.mockImplementation(params => {
			params.onEntriesBatch?.([ENTRY])
			params.onEntriesBatch?.([
				{
					...ENTRY,
					id: { ...ENTRY.id, index: 1 },
					storedPath: "b/c.txt",
					path: { path: "b/c.txt", rewritten: false, misleading: false }
				}
			])
			params.onUpdate?.(update)
			params.onUpdate?.(update)
			params.onEntriesBatch?.([{ ...ENTRY, id: { ...ENTRY.id, index: 2 } }])

			return Promise.resolve(LIST_REPORT)
		})

		const slim = await listThroughReader("list", { deliverEntries: true, keepReportEntries: false }, "", onEvent)
		const events = onEvent.mock.calls.map(([event]) => event)

		expect(events.map(event => event.type)).toEqual(["entries", "update", "update", "entries"])

		const [first, , , last] = events

		if (first?.type !== "entries" || last?.type !== "entries") {
			throw new Error("expected entry batches")
		}

		expect(first.batch.count).toBe(2)
		expect([...first.batch.index]).toEqual([0, 1])
		expect(first.batch.name).toEqual(["a.txt", "c.txt"])
		expect(first.batch.parents).toEqual(["", "b"])
		expect([...last.batch.index]).toEqual([2])
		expect(structuredClone(first.batch)).toEqual(first.batch)
		expect(events[1]).toEqual({ type: "update", update })
		expect(slim.entries).toEqual([])
		expect(slim.totals).toEqual(LIST_REPORT.totals)
		expect(lastCall(fakeClient.listArchive)[0]).not.toHaveProperty("skipMacMetadata")
		expect(lastCall(fakeClient.listArchive)).toHaveLength(2)
		expect(lastCall(fakeClient.listArchive)[1]).toBeUndefined()

		await api.releaseJob("list")
	})

	it("marks a bare tar's batches as read by range, and no other archive's", async () => {
		const formats = [
			{ format: { type: "tar", codec: undefined }, mapped: true },
			{ format: { type: "tar", codec: "gzip" }, mapped: false },
			{ format: { type: "zip" }, mapped: false }
		]

		fakeClient.listArchive.mockImplementation(params => {
			params.onEntriesBatch?.([{ ...ENTRY, access: { type: "sequential" } }])

			return Promise.resolve(LIST_REPORT)
		})

		for (const [i, { format, mapped }] of formats.entries()) {
			fakeClient.openArchiveReader.mockImplementationOnce((_params, password) =>
				Promise.resolve({
					format,
					list: (params: ListArchiveParams & Signals) => fakeClient.listArchive(params, password),
					close: vi.fn(),
					free: vi.fn()
				})
			)

			const onEvent = vi.fn<(event: ListJobEvent) => void>()

			await listThroughReader(`tar-${String(i)}`, { deliverEntries: true, keepReportEntries: false }, undefined, onEvent)

			const [event] = onEvent.mock.calls.map(([e]) => e)

			expect(event?.type === "entries" ? event.batch.membersMapped : null).toBe(mapped)
			await api.releaseJob(`tar-${String(i)}`)
		}
	})

	it("lists without entries when none are wanted, and keeps the report's on request", async () => {
		const onEvent = vi.fn<(event: ListJobEvent) => void>()

		const kept = await listThroughReader("list-kept", { deliverEntries: false, keepReportEntries: true }, "pw", onEvent)

		expect(kept.entries).toEqual([ENTRY])
		expect(lastCall(fakeClient.listArchive)[0]).not.toHaveProperty("onEntriesBatch")
		expect(lastCall(fakeClient.openArchiveReader)[0]).toMatchObject({ archive: ARCHIVE, skipMacMetadata: true })
		expect(lastCall(fakeClient.listArchive)[1]).toBe("pw")
		expect(onEvent).not.toHaveBeenCalled()

		await api.releaseJob("list-kept")
	})

	it("frees a job's pause once, however often it is released", async () => {
		await listThroughReader("release", { deliverEntries: true, keepReportEntries: false }, undefined, () => undefined)

		const pause = lastCall(fakeClient.listArchive)[0].managedFuture.pauseSignal

		await api.releaseJob("release")
		await api.releaseJob("release")
		await api.pauseTransfer("release")

		expect(pause.freed).toBe(1)
		expect(pause.isPaused()).toBe(false)
	})

	it("reads every format's figures in one pass, with the client's budget and no encoder memory for a level it refuses", async () => {
		const sevenZ: CompressFormat = { type: "sevenZ", method: { type: "lzma2", level: 99 }, solid: true }

		helpers.archiveEncoderMemory.mockImplementation(format => {
			if (format.type === "sevenZ") {
				throw new Error("level not taken")
			}

			return 3n
		})
		helpers.archiveFormatLevels.mockImplementation(format => (format.type === "zip" ? { min: 0, max: 9, defaultLevel: 6 } : undefined))
		helpers.archiveMaxLevel.mockImplementation(format => (format.type === "zip" ? 9 : undefined))
		fakeClient.archiveCodecMemBudget.mockClear()

		await expect(api.archiveFormatInfo([ZIP, sevenZ])).resolves.toEqual([
			{ extension: ".zip", levels: { min: 0, max: 9, defaultLevel: 6 }, maxLevel: 9, encoderMemory: 3 },
			{ extension: ".sevenZ", levels: null, maxLevel: null, encoderMemory: null }
		])
		expect(fakeClient.archiveCodecMemBudget).toHaveBeenCalledTimes(1)
		expect(helpers.archiveMaxLevel.mock.calls.map(([, budget]) => budget)).toEqual([128n * 1024n * 1024n, 128n * 1024n * 1024n])
		await expect(api.archiveCodecMemBudget()).resolves.toBe(128 * 1024 * 1024)
	})

	it("tells each name's archive format and default directory name", async () => {
		await expect(api.archiveNameInfo(["photos.zip", "notes.txt"])).resolves.toEqual([
			{ format: { type: "zip" }, defaultName: "photos" },
			{ format: null, defaultName: "notes.txt" }
		])
	})

	it("tells why the SDK refuses each name, and rethrows anything but a name error", async () => {
		await expect(api.itemNameErrors(["photos.zip", "a:b"])).resolves.toEqual([null, "ForbiddenChar"])
		await expect(api.itemNameErrors(["boom"])).rejects.toThrow("wasm gone")
	})

	it("tells each upload name: kept, encoded, skipped, or with none that fits", async () => {
		await expect(api.uploadNames(["photos.zip", "a:b", "Icon\r"])).resolves.toEqual([
			{ kind: "name", name: "photos.zip" },
			{ kind: "name", name: "a：b" },
			{ kind: "skip" }
		])
		await expect(api.uploadNames(["a:b:c"])).resolves.toEqual([{ kind: "invalid" }])
	})
})

describe("sdk worker archive entries", () => {
	const PARAMS: EntryJobParams = { archive: ARCHIVE, entry: { archive: testUuid("archive"), index: 3 }, maxSolidSkip: 4096 }

	function entryEvents() {
		return { phase: vi.fn<(phase: EntryDownloadPhase) => void>(), verified: vi.fn(), failed: vi.fn<(error: ErrorDTO) => void>() }
	}

	// A preview's whole read of PARAMS's entry: a reader opened and the entry leased on it, read through its origin under `token`.
	function loadEntry(size: number, password: string | undefined, token: string, events = entryEvents()): Promise<Uint8Array> {
		const reader = `reader-${token}`

		void api.openArchiveReader(reader, PARAMS.archive, false, password)
		void api.leaseArchiveEntry(
			reader,
			reader,
			{ maxSolidSkip: PARAMS.maxSolidSkip, window: [{ index: PARAMS.entry.index, size }], windowSkip: PARAMS.maxSolidSkip },
			events
		)

		return api.downloadOriginBytes(
			{ kind: "entry", reader, entry: PARAMS.entry, size, access: "whole", anon: false, cacheKey: reader },
			"authed",
			size,
			token
		)
	}

	const DONE: EntryDownloadReport = { bytesWritten: 0n, bytesRead: 0n, checked: true, error: undefined }

	function entryUpdate(phase: EntryDownloadPhase, bytesWritten = 0n): EntryDownloadUpdate {
		return {
			phase,
			runState: "running",
			bytesRead: 0n,
			archiveBytes: 10n,
			bytesWritten,
			entryBytes: undefined,
			bytesPerSecond: undefined,
			etaMs: undefined,
			activeTimeMs: 0n
		}
	}

	// The SDK as the bridge sees it: updates, then the entry's chunks into the writer, a failed write
	// ending it with an IO error as the SDK reports one.
	function writing(chunks: number[][], phases: EntryDownloadPhase[] = ["waitingForWorker", "reading", "reading", "done"]): void {
		fakeClient.downloadArchiveEntry.mockImplementation(async params => {
			for (const phase of phases) {
				params.onUpdate?.(entryUpdate(phase, 1n))
			}

			const writer = params.writer.getWriter()

			try {
				for (const chunk of chunks) {
					await writer.write(new Uint8Array(chunk))
				}

				await writer.close()
			} catch {
				return { ...DONE, error: liveSdkError("IO", "write failed") }
			}

			return DONE
		})
	}

	function sink(): { writer: WritableStream<Uint8Array>; received: number[] } {
		const received: number[] = []

		return {
			writer: new WritableStream<Uint8Array>({
				write(chunk) {
					received.push(...chunk)
				}
			}),
			received
		}
	}

	it("passes exactly the accepted skip and an empty password as none, forwarding progress", async () => {
		writing([[1, 2], [3]])

		const { writer, received } = sink()
		const onUpdate = vi.fn<(progress: EntryProgress) => void>()

		await downloadThroughReader("entry-1", PARAMS, "", writer, onUpdate)

		const [params, password] = lastCall(fakeClient.downloadArchiveEntry)

		expect(params).toMatchObject({ entry: PARAMS.entry, maxSolidSkip: 4096 })
		expect(params.managedFuture.abortSignal).toBeInstanceOf(AbortSignal)
		expect(password).toBeUndefined()
		expect(received).toEqual([1, 2, 3])
		expect(onUpdate).toHaveBeenNthCalledWith(1, { phase: "waitingForWorker", bytesWritten: 1 })
		expect(onUpdate).toHaveBeenCalledTimes(4)

		await downloadThroughReader("entry-2", { ...PARAMS, maxSolidSkip: 0 }, "pw", sink().writer, () => undefined)

		expect(lastCall(fakeClient.downloadArchiveEntry)[0].maxSolidSkip).toBe(0)
		expect(lastCall(fakeClient.downloadArchiveEntry)[1]).toBe("pw")
	})

	it("rejects with the report's error, freed, its kind intact", async () => {
		const wrong = liveSdkError("ArchiveWrongPassword", "Error of kind ArchiveWrongPassword")

		fakeClient.downloadArchiveEntry.mockResolvedValue({ ...DONE, checked: false, error: wrong })

		await expect(downloadThroughReader("entry-3", PARAMS, "nope", sink().writer, () => undefined)).rejects.toEqual(
			sdkErrorDTO("ArchiveWrongPassword", "Error of kind ArchiveWrongPassword")
		)
		expect(wrong.freed).toHaveBeenCalledTimes(1)
	})

	it("takes an unverified entry (a 7z without CRCs) as complete, saying it was not checked", async () => {
		fakeClient.downloadArchiveEntry.mockResolvedValue({ ...DONE, checked: false })

		await expect(downloadThroughReader("entry-4", PARAMS, "pw", sink().writer, () => undefined)).resolves.toBe(false)

		fakeClient.downloadArchiveEntry.mockResolvedValue(DONE)

		await expect(downloadThroughReader("entry-4b", PARAMS, "pw", sink().writer, () => undefined)).resolves.toBe(true)

		fakeClient.downloadArchiveEntry.mockImplementationOnce(async params => {
			const writer = params.writer.getWriter()

			await writer.write(new Uint8Array([1]))
			await writer.close()

			return { ...DONE, checked: false }
		})

		const events = entryEvents()

		await expect(loadEntry(1, "pw", "token-0", events)).resolves.toEqual(new Uint8Array([1]))
		expect(events.verified).not.toHaveBeenCalled()
	})

	it("cancels and pauses an entry download by its transfer id, freeing its pause after", async () => {
		const running = Promise.withResolvers<EntryDownloadReport>()

		fakeClient.downloadArchiveEntry.mockClear()
		fakeClient.downloadArchiveEntry.mockReturnValue(running.promise)

		const download = downloadThroughReader("entry-5", PARAMS, undefined, sink().writer, () => undefined)

		await vi.waitFor(() => {
			expect(fakeClient.downloadArchiveEntry).toHaveBeenCalled()
		})

		const { managedFuture } = lastCall(fakeClient.downloadArchiveEntry)[0]

		await api.pauseTransfer("entry-5")
		expect(managedFuture.pauseSignal.isPaused()).toBe(true)

		await api.cancelTransfer("entry-5")
		expect(managedFuture.abortSignal.aborted).toBe(true)

		running.resolve({ ...DONE, error: liveSdkError("Cancelled", "Error of kind Cancelled") })

		await expect(download).rejects.toMatchObject({ kind: "Cancelled" })
		expect(managedFuture.pauseSignal.freed).toBe(1)
	})

	it("rejects as cancelled when stopped while the reader is still being opened", async () => {
		const opening = Promise.withResolvers<unknown>()

		fakeClient.openArchiveReader.mockClear()
		fakeClient.openArchiveReader.mockReturnValue(opening.promise)

		const listing = listThroughReader("list-opening", { keepReportEntries: false, deliverEntries: true }, undefined, () => undefined)
		const download = downloadThroughReader("entry-opening", PARAMS, undefined, sink().writer, () => undefined)
		const listed = expect(listing).rejects.toMatchObject({ kind: "Cancelled" })
		const downloaded = expect(download).rejects.toMatchObject({ kind: "Cancelled" })

		await vi.waitFor(() => {
			expect(fakeClient.openArchiveReader).toHaveBeenCalledTimes(2)
		})

		await api.cancelTransfer("list-opening")
		await api.cancelTransfer("entry-opening")
		await listed
		await downloaded
		await api.releaseJob("list-opening")

		opening.reject(new Error("aborted"))
	})

	it("loads an entry's bytes into a buffer of its listed size, telling each phase once", async () => {
		writing([
			[1, 2],
			[3, 4]
		])

		const events = entryEvents()
		const bytes = await loadEntry(4, undefined, "token-1", events)

		expect([...bytes]).toEqual([1, 2, 3, 4])
		expect(bytes.buffer.byteLength).toBe(4)
		expect(events.verified).toHaveBeenCalledTimes(1)
		expect(events.phase.mock.calls.map(([phase]) => phase)).toEqual(["waitingForWorker", "reading", "done"])
		expect(lastCall(fakeClient.downloadArchiveEntry)[0].maxSolidSkip).toBe(4096)
	})

	it("returns what arrived of an entry shorter than listed", async () => {
		writing([[9]])

		await expect(loadEntry(4, undefined, "token-2")).resolves.toEqual(new Uint8Array([9]))

		writing([])

		await expect(loadEntry(4, undefined, "token-2b")).resolves.toEqual(new Uint8Array(0))
	})

	it("fails an entry larger than listed rather than grow the buffer", async () => {
		writing([
			[1, 2],
			[3, 4, 5]
		])

		const events = entryEvents()

		await expect(loadEntry(4, undefined, "token-3", events)).rejects.toMatchObject({ kind: "IO" })
		expect(events.failed).toHaveBeenCalledWith(expect.objectContaining({ kind: "IO" }))
	})

	it("aborts a preview's load by its token", async () => {
		const running = Promise.withResolvers<EntryDownloadReport>()

		fakeClient.downloadArchiveEntry.mockClear()
		fakeClient.downloadArchiveEntry.mockReturnValue(running.promise)

		const load = loadEntry(4, "pw", "token-4")

		await vi.waitFor(() => {
			expect(fakeClient.downloadArchiveEntry).toHaveBeenCalled()
		})

		const [params, password] = lastCall(fakeClient.downloadArchiveEntry)

		expect(password).toBe("pw")

		await api.cancelPreviewDownload("token-4")
		expect(params.managedFuture.abortSignal.aborted).toBe(true)

		running.resolve({ ...DONE, error: liveSdkError("Cancelled", "Error of kind Cancelled") })
		await expect(load).rejects.toMatchObject({ kind: "Cancelled" })
	})
})
