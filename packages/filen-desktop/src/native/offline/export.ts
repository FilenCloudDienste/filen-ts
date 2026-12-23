import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import path from "node:path"
import type * as Napi from "@filen/sdk-rs"
import { localName } from "@filen/shared/localName"
import { isNetworkClassErrorKind, isTlsVerificationErrorKind } from "@filen/shared/offlineRules"
import { stagingName } from "../../shared/nativeProtocol.ts"
import { classifyTransferItem, errorKindName, isCancelled, type TransferErrorSdk } from "../transferErrors.ts"
import type { OfflineEntryRow, OfflineScope } from "./db.ts"
import { listedDir } from "./entries.ts"
import { decodedDirMeta, decodedFileMeta, napiSize } from "./events.ts"
import type { OfflineDownloadClient, OfflineListClient } from "./sdk.ts"

// A directory download served from the offline store: every file the store holds at its listed size is copied, the
// rest downloaded. The store is trusted as the file list only while it is verifiably current (an own tree whose last
// pass succeeded, nothing queued for it, and every drive event delivered); otherwise the directory is listed once
// first. A shared tree is always listed: drive events do not follow changes inside shared-in directories. Store files
// are never quarantined; the copies are, through `place`.

// A directory download's progress, as the registry counts it. `scanned` may be called again with corrected totals.
export interface OfflineExportSink {
	scanned(files: number, bytes: number): void
	bytes(delta: number): void
	fileDone(): void
	fileFailed(): void
}

export interface OfflineExportRequest {
	uuid: string
	dir: Napi.AnyDirWithContext
	// The free directory the registry created; everything lands below it.
	target: string
	future: Napi.ManagedFuture
	signal: AbortSignal
	sink: OfflineExportSink
	// Settles at once unless the row is paused, else when it is resumed or cancelled.
	unpaused(): Promise<void>
	// The registry's commit-and-quarantine step for one finished file: `staging` (beside `target`) becomes `target`.
	place(staging: string, target: string): Promise<void>
	// The registry's quarantine of directories the export created, called right after they were made.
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
	// The stored directory's tree root, its scope and its path in that tree; null when the store holds no such directory.
	directory(uuid: string): { root: string; scope: OfflineScope; path: string } | null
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
	stat(path: string): Promise<{ size: number; atime: Date; mtime: Date; isFile(): boolean }>
	utimes(path: string, atime: Date, mtime: Date): Promise<void>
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

// One entry of the export: its path below the directory, split at "/", and its own name (null when not decrypted, so
// only the path is checked).
interface ExportDir {
	segments: string[]
	name: string | null
}

interface ExportFile extends ExportDir {
	uuid: string
	size: number
	// The SDK value, when the directory was listed.
	file: Napi.File | null
}

interface ExportList {
	files: ExportFile[]
	directories: ExportDir[]
}

// Node's default; the umask applies.
const DIRECTORY_MODE = 0o777

// A name the SDK's directory download skips: not one safe path component (a legacy name holding "/" included), or
// (win32) one Windows cannot hold as it is ("\", reserved device names, `: * ? " < > |`, a trailing dot or space).
export function unsafeName(name: string, platform: NodeJS.Platform): boolean {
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

function listOf(listed: Napi.DirsAndFilesWithPaths): ExportList {
	const directories: ExportDir[] = []
	const files: ExportFile[] = []

	for (const entry of listed.dirs) {
		if (entry.path !== "") {
			directories.push({ segments: splitPath(entry.path), name: decodedDirMeta(listedDir(entry.dir).meta)?.name ?? null })
		}
	}

	for (const entry of listed.files) {
		files.push({
			uuid: entry.file.uuid,
			segments: splitPath(entry.path),
			name: decodedFileMeta(entry.file.meta)?.name ?? null,
			size: napiSize(entry.file.size),
			file: entry.file
		})
	}

	return { files, directories }
}

function storeList(rows: readonly OfflineEntryRow[], base: string): ExportList {
	const prefix = base === "" ? 0 : base.length + 1
	const directories: ExportDir[] = []
	const files: ExportFile[] = []

	for (const row of rows) {
		if (row.path === base) {
			continue
		}

		const segments = splitPath(row.path.slice(prefix))
		const name = row.name === "" ? null : row.name

		if (row.kind === "directory") {
			directories.push({ segments, name })
		} else {
			files.push({ uuid: row.uuid, segments, name, size: row.size, file: null })
		}
	}

	return { files, directories }
}

export function createOfflineExporter(deps: OfflineExporterDeps): OfflineExporter {
	const { sdk, sync, transfers, store, fs, platform, log } = deps

	// Rethrows what ends the export (a cancel, the network, a full disk or drive, the session); anything else fails
	// only its item.
	function itemFailure(error: unknown, what: string): void {
		const kind = errorKindName(sdk, error)

		if (kind === "Cancelled" || isCancelled(sdk, error) || isNetworkClassErrorKind(kind) || isTlsVerificationErrorKind(kind)) {
			throw new ExportStopped(error)
		}

		const classified = classifyTransferItem(sdk, error, platform)

		if (classified.code === "localFull" || classified.code === "storageFull" || classified.code === "unauthenticated") {
			throw new ExportStopped(error)
		}

		log.warn(`offline export: ${what} failed: ${classified.code}`)
	}

	return {
		exportTree: async request => {
			await store.ready()

			const stored = store.directory(request.uuid)

			if (stored === null) {
				return "notOffline"
			}

			const { root, path: base } = stored
			let failures = 0

			const stopIfCancelled = (): void => {
				if (request.signal.aborted) {
					throw new ExportStopped(request.signal.reason)
				}
			}

			const waitTurn = async (): Promise<void> => {
				await request.unpaused()
				stopIfCancelled()
			}

			const scanFailed = (): void => {
				failures += 1
				request.sink.fileFailed()
			}

			async function listing(): Promise<ExportList> {
				await waitTurn()

				return listOf(
					await sync.listDirRecursiveWithPaths(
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
				)
			}

			// Whether every drive event reached the store. A shared tree never is (drive events do not follow it). A
			// failed id read that does not end the export lists instead.
			async function current(): Promise<boolean> {
				if (stored?.scope !== "own" || !store.passOk(root)) {
					return false
				}

				let drive: bigint

				try {
					drive = (await sync.getLastEventIds({ signal: request.signal })).drive
				} catch (error) {
					itemFailure(error, "event ids")

					return false
				}

				return store.passOk(root) && store.lastId() === drive
			}

			try {
				request.placeDirectories([request.target])

				const rows = store.subtree(root, base)
				const byUuid = new Map<string, OfflineEntryRow>()

				for (const row of rows) {
					if (row.kind === "file") {
						byUuid.set(row.uuid, row)
					}
				}

				const allPresent = [...byUuid.values()].every(row => row.present)
				let list: ExportList
				let listed = false

				if (allPresent && (await current())) {
					list = storeList(rows, base)
				} else {
					list = await listing()
					listed = true
					store.touch(root)
				}

				stopIfCancelled()

				let totalFiles = list.files.length
				let totalBytes = 0

				for (const file of list.files) {
					totalBytes += file.size
				}

				request.sink.scanned(totalFiles, totalBytes)

				// Directories the SDK would skip: everything below one is skipped with it.
				const blocked = new Set<string>()

				for (const dir of list.directories) {
					if (dir.name !== null && unsafeName(dir.name, platform)) {
						blocked.add(dir.segments.join("/"))
					}
				}

				const skipped = (entry: ExportDir): boolean => {
					if (
						(entry.name !== null && unsafeName(entry.name, platform)) ||
						entry.segments.some(name => unsafeName(name, platform))
					) {
						return true
					}

					if (blocked.size > 0) {
						for (let i = 1; i < entry.segments.length; i++) {
							if (blocked.has(entry.segments.slice(0, i).join("/"))) {
								return true
							}
						}
					}

					return false
				}

				const made = new Set<string>()

				// Creates a directory and its missing parents, each marked right after it was made.
				async function ensureDirectory(segments: readonly string[]): Promise<void> {
					const absolute = path.join(request.target, ...segments)

					if (segments.length === 0 || made.has(absolute)) {
						return
					}

					await fs.mkdir(absolute, { recursive: true, mode: DIRECTORY_MODE })

					const created: string[] = []

					for (let i = 1; i <= segments.length; i++) {
						const at = path.join(request.target, ...segments.slice(0, i))

						if (!made.has(at)) {
							made.add(at)
							created.push(at)
						}
					}

					request.placeDirectories(created)
				}

				for (const dir of list.directories) {
					stopIfCancelled()

					if (skipped(dir)) {
						failures += 1

						continue
					}

					try {
						await ensureDirectory(dir.segments)
					} catch (error) {
						itemFailure(error, dir.segments.join("/"))
						failures += 1
					}
				}

				// The listing behind a stored copy found wrong mid-way, read at most once (a failed one is not read
				// again).
				let lookup: { byUuid: Map<string, Napi.File>; byPath: Map<string, Napi.File> } | null = null

				// The file by its uuid, or else the one now at its path (a new version the store adopted meanwhile,
				// removing the copy this export expected).
				async function remote(file: ExportFile): Promise<Napi.File | null> {
					if (lookup === null) {
						const found = { byUuid: new Map<string, Napi.File>(), byPath: new Map<string, Napi.File>() }

						lookup = found

						const fresh = await listing()

						for (const one of fresh.files) {
							if (one.file !== null) {
								found.byUuid.set(one.uuid, one.file)
								found.byPath.set(one.segments.join("/"), one.file)
							}
						}

						store.touch(root)
					}

					return lookup.byUuid.get(file.uuid) ?? lookup.byPath.get(file.segments.join("/")) ?? null
				}

				for (const file of list.files) {
					await waitTurn()

					if (skipped(file)) {
						failures += 1
						request.sink.fileFailed()

						continue
					}

					// Bytes this file streamed, taken back when it fails.
					let streamed = 0
					let size = file.size

					try {
						await ensureDirectory(file.segments.slice(0, -1))

						const target = path.join(request.target, ...file.segments)

						if (await copied(request, file, byUuid.get(file.uuid), target)) {
							request.sink.fileDone()

							continue
						}

						const value = file.file ?? (listed ? null : await remote(file))

						// Deleted remotely since the store listed it: no longer part of the directory.
						if (value === null) {
							totalFiles -= 1
							totalBytes -= file.size
							request.sink.scanned(totalFiles, totalBytes)

							continue
						}

						// Another version now at its path: counted at its own size.
						const valueSize = napiSize(value.size)

						if (valueSize !== size) {
							totalBytes += valueSize - size
							size = valueSize
							request.sink.scanned(totalFiles, totalBytes)
						}

						await waitTurn()

						const staging = path.join(path.dirname(target), stagingName(randomUUID()))

						try {
							await transfers.downloadFileToPath(
								{ tag: "File", inner: [value] },
								staging,
								{
									onUpdate: delta => {
										streamed += Number(delta)
										request.sink.bytes(Number(delta))
									}
								},
								request.future
							)
							await request.place(staging, target)
						} catch (error) {
							await fs.rm(staging, { recursive: false, force: true }).catch(() => undefined)

							throw error
						}

						request.sink.fileDone()
					} catch (error) {
						if (streamed > 0) {
							request.sink.bytes(-streamed)
						}

						if (error instanceof ExportStopped) {
							throw error
						}

						stopIfCancelled()
						itemFailure(error, file.uuid)
						failures += 1
						request.sink.fileFailed()
					}
				}
			} catch (error) {
				throw error instanceof ExportStopped ? error.cause : error
			}

			return failures > 0 ? "completedWithErrors" : "done"
		}
	}

	// The stored copy at the listed size, copied (cloned where the OS can) beside `target` with its times (where the
	// volume takes them) and placed; false when the store does not hold it as listed.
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
		let stored: Awaited<ReturnType<OfflineExportFs["stat"]>> | null = null

		try {
			stored = await fs.stat(source)
		} catch (error) {
			if (codeOf(error) !== "ENOENT" && codeOf(error) !== "ENOTDIR") {
				throw error
			}
		}

		if (stored?.isFile() !== true || stored.size !== file.size) {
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

		await fs.utimes(staging, stored.atime, stored.mtime).catch(() => undefined)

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
