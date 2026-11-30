import { constants } from "node:fs"
import { randomUUID } from "node:crypto"
import path from "node:path"
import type * as Napi from "@filen/sdk-rs"
import { localName } from "@filen/shared/localName"
import { isNetworkClassErrorKind, isTlsVerificationErrorKind } from "@filen/shared/offlineRules"
import { stagingName } from "../../shared/nativeProtocol.ts"
import { classifyTransferItem, errorKindName, isCancelled, type TransferErrorSdk } from "../transferErrors.ts"
import type { OfflineEntryRow } from "./db.ts"
import type { OfflineDownloadClient, OfflineListClient } from "./sdk.ts"

// A directory download served from the offline store: every file the store holds at its listed size is copied, the
// rest downloaded. The store is trusted as the file list only while it is verifiably current; otherwise the directory is
// listed once first. Store files are never quarantined; the copies are, through `place`.

// A directory download's progress, as the registry counts it.
export interface OfflineExportSink {
	scanned(files: number, bytes: number): void
	bytes(delta: number): void
	fileDone(): void
	fileFailed(size: number): void
}

export interface OfflineExportRequest {
	uuid: string
	dir: Napi.AnyDirWithContext
	// The free directory the registry created; everything lands below it.
	target: string
	future: Napi.ManagedFuture
	signal: AbortSignal
	sink: OfflineExportSink
	// The registry's commit-and-quarantine step for one finished file: `staging` (beside `target`) becomes `target`.
	place(staging: string, target: string): Promise<void>
	// The registry's quarantine of the directories the export created.
	placeDirectories(directories: readonly string[]): void
}

export type OfflineExportOutcome = "done" | "completedWithErrors" | "notOffline"

export interface OfflineExporter {
	exportTree(request: OfflineExportRequest): Promise<OfflineExportOutcome>
}

// The store as the export reads it (the engine's).
export interface OfflineExportStore {
	// Settles once the store opened (or did not).
	ready(): Promise<void>
	// The stored directory's tree root and its path in that tree; null when the store holds no such directory.
	directory(uuid: string): { root: string; path: string } | null
	// The tree's last pass succeeded and no job for it is queued or debounced since.
	passOk(root: string): boolean
	// The last drive message id the store followed.
	lastId(): bigint | null
	// The root's entries at `path` and below it, read in one statement.
	subtree(root: string, path: string): OfflineEntryRow[]
	// Queues the tree's own pass (debounced), so the store follows what the listing saw.
	touch(root: string): void
	// A stored copy found absent or of the wrong size.
	missing(uuid: string): void
	filePath(uuid: string): string
}

export interface OfflineExportFs {
	copyFile(from: string, to: string, mode: number): Promise<void>
	stat(path: string): Promise<{ size: number; isFile(): boolean }>
	mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>
	rm(path: string, options: { recursive: boolean; force: true }): Promise<void>
}

export interface OfflineExporterDeps {
	sdk: TransferErrorSdk
	sync: Pick<OfflineListClient, "getLastEventIds" | "listDirRecursiveWithPaths">
	transfers: Pick<OfflineDownloadClient, "downloadFileToPath">
	store: OfflineExportStore
	fs: OfflineExportFs
	platform: NodeJS.Platform
	log: { warn(message: string): void }
}

// One file of the export: its path below the directory, split into names, and its listed size.
interface ExportFile {
	uuid: string
	segments: string[]
	size: number
	// The SDK value, when the directory was listed.
	file: Napi.File | null
}

// Node's default; the umask applies.
const DIRECTORY_MODE = 0o777

// A name the SDK's directory download skips: not one safe path component, or (win32) one Windows cannot hold as it is.
function unsafeName(name: string, platform: NodeJS.Platform): boolean {
	if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
		return true
	}

	return platform === "win32" && localName(name, "win32") !== name.normalize("NFC")
}

function splitPath(relative: string): string[] {
	return relative === "" ? [] : relative.split("/")
}

function codeOf(error: unknown): unknown {
	return typeof error === "object" && error !== null && "code" in error ? error.code : undefined
}

// What ends the export, carrying the error the registry settles with as its cause.
class ExportStopped extends Error {
	constructor(cause: unknown) {
		super("export stopped", { cause })
	}
}

export function createOfflineExporter(deps: OfflineExporterDeps): OfflineExporter {
	const { sdk, sync, transfers, store, fs, platform, log } = deps

	// Rethrows what ends the export (a cancel, the network, a full disk or drive, the session); anything else fails
	// only this file.
	function itemFailure(error: unknown, uuid: string): void {
		const kind = errorKindName(sdk, error)

		if (kind === "Cancelled" || isCancelled(sdk, error) || isNetworkClassErrorKind(kind) || isTlsVerificationErrorKind(kind)) {
			throw new ExportStopped(error)
		}

		const classified = classifyTransferItem(sdk, error, platform)

		if (classified.code === "localFull" || classified.code === "storageFull" || classified.code === "unauthenticated") {
			throw new ExportStopped(error)
		}

		log.warn(`offline export: ${uuid} failed: ${classified.code}`)
	}

	async function listing(
		request: OfflineExportRequest,
		scanFailed: () => void
	): Promise<{ files: Map<string, ExportFile>; directories: string[][] }> {
		const listed = await sync.listDirRecursiveWithPaths(
			request.dir,
			undefined,
			{
				onErrors: errors => {
					for (let i = 0; i < errors.length; i++) {
						scanFailed()
					}
				}
			},
			{ signal: request.signal }
		)
		const files = new Map<string, ExportFile>()
		const directories: string[][] = []

		for (const entry of listed.dirs) {
			if (entry.path !== "") {
				directories.push(splitPath(entry.path))
			}
		}

		for (const entry of listed.files) {
			files.set(entry.file.uuid, {
				uuid: entry.file.uuid,
				segments: splitPath(entry.path),
				size: Number(entry.file.size),
				file: entry.file
			})
		}

		return { files, directories }
	}

	// Whether every drive event reached the store: one getLastEventIds, compared once it answered.
	async function current(request: OfflineExportRequest, root: string): Promise<boolean> {
		if (!store.passOk(root)) {
			return false
		}

		const drive = (await sync.getLastEventIds({ signal: request.signal })).drive

		return store.passOk(root) && store.lastId() === drive
	}

	return {
		exportTree: async request => {
			await store.ready()

			const stored = store.directory(request.uuid)

			if (stored === null) {
				return "notOffline"
			}

			const { root, path: base } = stored
			const prefix = base === "" ? 0 : base.length + 1
			const rows = store.subtree(root, base)
			const byUuid = new Map<string, OfflineEntryRow>()
			let directories: string[][] = []
			let files = new Map<string, ExportFile>()
			let listed = false
			let failures = 0
			const scanFailed = (): void => {
				failures += 1
				request.sink.fileFailed(0)
			}

			for (const row of rows) {
				if (row.kind === "file") {
					byUuid.set(row.uuid, row)
				}
			}

			const stopIfCancelled = (): void => {
				if (request.signal.aborted) {
					throw new ExportStopped(request.signal.reason)
				}
			}

			try {
				const fromStore = (await current(request, root)) && [...byUuid.values()].every(row => row.present)

				stopIfCancelled()

				if (fromStore) {
					for (const row of rows) {
						if (row.path === base) {
							continue
						}

						const segments = splitPath(row.path.slice(prefix))

						if (row.kind === "directory") {
							directories.push(segments)
						} else {
							files.set(row.uuid, { uuid: row.uuid, segments, size: row.size, file: null })
						}
					}
				} else {
					;({ files, directories } = await listing(request, scanFailed))
					listed = true
					store.touch(root)
					stopIfCancelled()
				}

				let total = 0

				for (const file of files.values()) {
					total += file.size
				}

				request.sink.scanned(files.size, total)

				const made = new Set<string>()
				const created: string[] = []

				async function ensureDirectory(segments: readonly string[]): Promise<boolean> {
					if (segments.some(name => unsafeName(name, platform))) {
						return false
					}

					const absolute = path.join(request.target, ...segments)

					if (segments.length === 0 || made.has(absolute)) {
						return true
					}

					await fs.mkdir(absolute, { recursive: true, mode: DIRECTORY_MODE })

					for (let i = 1; i <= segments.length; i++) {
						const at = path.join(request.target, ...segments.slice(0, i))

						if (!made.has(at)) {
							made.add(at)
							created.push(at)
						}
					}

					return true
				}

				for (const segments of directories) {
					stopIfCancelled()

					try {
						if (!(await ensureDirectory(segments))) {
							failures += 1
						}
					} catch (error) {
						itemFailure(error, segments.join("/"))
						failures += 1
					}
				}

				// The listing behind a stored copy found wrong mid-way, read at most once.
				let lookup: Map<string, ExportFile> | null = listed ? files : null

				async function remote(uuid: string): Promise<Napi.File | null> {
					if (lookup === null) {
						// A listing that failed is not read again for the next file.
						lookup = new Map()
						lookup = (await listing(request, scanFailed)).files
						store.touch(root)
					}

					return lookup.get(uuid)?.file ?? null
				}

				for (const file of files.values()) {
					stopIfCancelled()

					const name = file.segments.at(-1)
					const parent = file.segments.slice(0, -1)

					if (name === undefined || unsafeName(name, platform) || parent.some(segment => unsafeName(segment, platform))) {
						failures += 1
						request.sink.fileFailed(file.size)

						continue
					}

					try {
						await ensureDirectory(parent)

						const target = path.join(request.target, ...file.segments)

						if (await copied(request, file, byUuid.get(file.uuid), target)) {
							request.sink.fileDone()

							continue
						}

						const value = file.file ?? (await remote(file.uuid))

						if (value === null) {
							throw new Error("not listed")
						}

						const staging = path.join(path.dirname(target), stagingName(randomUUID()))

						try {
							await transfers.downloadFileToPath(
								{ tag: "File", inner: [value] },
								staging,
								{ onUpdate: delta => request.sink.bytes(Number(delta)) },
								request.future
							)
							await request.place(staging, target)
						} catch (error) {
							await fs.rm(staging, { recursive: false, force: true }).catch(() => undefined)

							throw error
						}

						request.sink.fileDone()
					} catch (error) {
						if (error instanceof ExportStopped) {
							throw error
						}

						stopIfCancelled()
						itemFailure(error, file.uuid)
						failures += 1
						request.sink.fileFailed(file.size)
					}
				}

				if (created.length > 0) {
					request.placeDirectories(created)
				}
			} catch (error) {
				throw error instanceof ExportStopped ? error.cause : error
			}

			return failures > 0 ? "completedWithErrors" : "done"
		}
	}

	// The stored copy at the listed size, copied (cloned where the OS can) beside `target` and placed; false when the
	// store does not hold it as listed.
	async function copied(
		request: OfflineExportRequest,
		file: ExportFile,
		row: OfflineEntryRow | undefined,
		target: string
	): Promise<boolean> {
		if (row === undefined || !row.present) {
			return false
		}

		const source = store.filePath(file.uuid)
		let size: number | null = null

		try {
			const stat = await fs.stat(source)

			size = stat.isFile() ? stat.size : null
		} catch (error) {
			if (codeOf(error) !== "ENOENT" && codeOf(error) !== "ENOTDIR") {
				throw error
			}
		}

		if (size !== file.size) {
			store.missing(file.uuid)

			return false
		}

		const staging = path.join(path.dirname(target), stagingName(file.uuid))

		try {
			await fs.copyFile(source, staging, constants.COPYFILE_FICLONE)
		} catch (error) {
			await fs.rm(staging, { recursive: false, force: true }).catch(() => undefined)

			// Removed by a pass meanwhile: downloaded instead.
			if (codeOf(error) === "ENOENT") {
				store.missing(file.uuid)

				return false
			}

			throw error
		}

		try {
			await request.place(staging, target)
		} catch (error) {
			await fs.rm(staging, { recursive: false, force: true }).catch(() => undefined)

			throw error
		}

		request.sink.bytes(file.size)

		return true
	}
}
