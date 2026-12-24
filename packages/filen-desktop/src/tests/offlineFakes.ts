import fs from "node:fs"
import path from "node:path"
import type {
	AnyDirWithContext,
	AnyFile,
	AnyNormalDir,
	AnySharedDir,
	Dir,
	DirContentDownloadErrorCallback,
	DirContentDownloadProgressCallback,
	DirsAndFilesWithPaths,
	DownloadError,
	File,
	JsDirDownloadCallback,
	JsFileDownloadCallback,
	ListenerHandle,
	ManagedFuture,
	NormalDirsAndFiles,
	Response,
	SharedDirsAndFiles,
	SharedRootDirsAndFiles,
	SharingRole,
	SocketEvent,
	SocketEventListener
} from "@filen/sdk-rs"
import type { DesktopSdkRef, DesktopSdkVariant } from "@filen/shared/desktop"
import { stringifyEnvelope } from "@filen/shared/session"
import type {
	OFFLINE_DOWNLOAD_METHODS,
	OFFLINE_LIST_METHODS,
	OfflineDownloadClient,
	OfflineListClient,
	OfflineSdk
} from "../native/offline/sdk.ts"
import { fakeTransferSdk, REMOTE_ROOT } from "./nativeFakes.ts"

export { REMOTE_ROOT }

export const offlineSdk = fakeTransferSdk as unknown as OfflineSdk

type OfflineMethod = (typeof OFFLINE_LIST_METHODS)[number] | (typeof OFFLINE_DOWNLOAD_METHODS)[number]

// napi-shaped items as the SDK hands them out. `undecryptable`: metadata that did not decrypt.
export function napiFile(
	uuid: string,
	options: { parent?: string; name?: string; size?: number; stableUuid?: string | null; undecryptable?: boolean } = {}
): File {
	const size = BigInt(options.size ?? 1)

	return {
		uuid,
		stableUuid: options.stableUuid === null ? undefined : (options.stableUuid ?? `s-${uuid}`),
		meta: options.undecryptable
			? { tag: "Encrypted", inner: ["002encrypted"] }
			: {
					tag: "Decoded",
					inner: [
						{
							name: options.name ?? `${uuid}.txt`,
							mime: "text/plain",
							created: 1n,
							modified: 2n,
							size,
							key: "dummy-key",
							version: 2
						}
					]
				},
		parent: { tag: "Uuid", inner: [options.parent ?? REMOTE_ROOT] },
		size,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 3n,
		chunks: 1n,
		canMakeThumbnail: false
	}
}

export function napiDir(uuid: string, options: { parent?: string; name?: string; undecryptable?: boolean } = {}): Dir {
	return {
		uuid,
		parent: { tag: "Uuid", inner: [options.parent ?? REMOTE_ROOT] },
		color: { tag: "Default" },
		timestamp: 3n,
		favorited: false,
		meta: options.undecryptable
			? { tag: "Encrypted", inner: ["002encrypted"] }
			: { tag: "Decoded", inner: [{ name: options.name ?? `dir-${uuid}`, created: 1n }] }
	}
}

// Wasm-shaped items as the page holds them (sdk-rs.d.ts).
export function wasmFile(uuid: string, options: { parent?: string; name?: string; size?: number; stableUuid?: string | null } = {}) {
	const size = BigInt(options.size ?? 1)

	return {
		uuid,
		...(options.stableUuid === null ? {} : { stableUUID: options.stableUuid ?? `s-${uuid}` }),
		meta: {
			type: "decoded",
			data: { name: options.name ?? `${uuid}.txt`, mime: "text/plain", created: 1n, modified: 2n, size, key: "dummy-key", version: 2 }
		},
		parent: options.parent ?? REMOTE_ROOT,
		size,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 3n,
		chunks: 1n,
		canMakeThumbnail: false
	}
}

export function wasmDir(uuid: string, options: { parent?: string; name?: string } = {}) {
	return {
		uuid,
		parent: options.parent ?? REMOTE_ROOT,
		color: "default",
		timestamp: 3n,
		favorited: false,
		meta: { type: "decoded", data: { name: options.name ?? `dir-${uuid}`, created: 1n } }
	}
}

export const SHARE_INFO = { type: "receiver", email: "sharer@example.com", id: 7 }

// AnyFile.Shared as the page holds it: a file at the shared-with-me root.
export function wasmSharedFile(uuid: string, options: { name?: string; size?: number; sharer?: number } = {}) {
	const { uuid: id, meta, size, region, bucket, timestamp, chunks, canMakeThumbnail } = wasmFile(uuid, options)

	return {
		uuid: id,
		meta,
		size,
		region,
		bucket,
		timestamp,
		chunks,
		canMakeThumbnail,
		sharingRole: { type: "sharer", email: "sharer@example.com", id: options.sharer ?? 7 },
		sharedTag: true
	}
}

// AnyDirWithContext.Shared.Dir as the page holds it.
export function wasmSharedDir(uuid: string, options: { parent?: string; name?: string } = {}) {
	return { dir: { inner: wasmDir(uuid, options), sharedTag: true }, shareInfo: SHARE_INFO }
}

export function wasmRef(variant: DesktopSdkVariant, value: unknown): DesktopSdkRef {
	return { variant, value: stringifyEnvelope(value) }
}

// A listing of `files` (and `dirs`) below a marked directory, each at its name (or the given path).
export function listingOf(
	files: readonly (File | { file: File; path: string })[],
	dirs: readonly (Dir | { dir: Dir; path: string })[] = []
): DirsAndFilesWithPaths {
	return {
		dirs: dirs.map(dir =>
			"path" in dir
				? { path: dir.path, dir: { tag: "Normal", inner: [dir.dir] } }
				: { path: nameOf(dir.meta), dir: { tag: "Normal", inner: [dir] } }
		),
		files: files.map(file => ("path" in file ? { path: file.path, file: file.file } : { path: nameOf(file.meta), file }))
	}
}

function nameOf(meta: File["meta"] | Dir["meta"]): string {
	return meta.tag === "Decoded" ? meta.inner[0].name : "undecryptable"
}

function dirUuid(dir: AnyDirWithContext): string {
	switch (dir.tag) {
		case "Normal":
			return dir.inner[0].inner[0].uuid
		case "Shared":
		case "Linked":
			return dir.inner[0].dir.inner[0].inner.uuid
	}
}

function fileUuid(file: AnyFile): string {
	return file.inner[0].uuid
}

// One call the fake client received.
export interface FakeOfflineCall {
	method: OfflineMethod
	args: unknown[]
	// Without a value: answers from the script (a download writes its file first).
	resolve(value?: unknown): void
	reject(error: unknown): void
}

// The napi offline surface. Every call is recorded; it answers from the script at once unless its method is `held`
// (the test settles it) or a failure is queued for it. Pass one instance as `sync` and another as `transfers` to see
// which client each call reached.
export class FakeOfflineClient implements OfflineListClient, OfflineDownloadClient {
	readonly calls: FakeOfflineCall[] = []
	readonly held = new Set<OfflineMethod>()
	// The errors the next calls of a method reject with, in order.
	readonly failures = new Map<OfflineMethod, unknown[]>()
	// listDirRecursiveWithPaths, by the listed directory's uuid.
	readonly listings = new Map<string, DirsAndFilesWithPaths>()
	// What a download writes for a file uuid (default: as many "x" as its size).
	readonly contents = new Map<string, string>()
	// What downloadDirRecursively writes, by directory uuid (default: every listed file of `listings`).
	readonly staged = new Map<string, { path: string; file: File; content?: string }[]>()
	readonly downloadErrors = new Map<string, DownloadError[]>()
	// Paths downloadDirRecursively found in place and kept (same size), as the SDK's default keeps a matching file.
	readonly kept: string[] = []
	// downloadFileToPath writes the file, then rejects with this error.
	readonly failAfterWrite = new Map<string, unknown>()
	readonly dirs = new Map<string, Dir>()
	// getFileOptional, by uuid; getFileByStableUuidOptional answers from here too, unless `heads` holds the lineage.
	readonly files = new Map<string, File>()
	// The current version of a lineage whose stored uuid is superseded, by stable uuid.
	readonly heads = new Map<string, File>()
	sharedRoot: SharedRootDirsAndFiles = { dirs: [], files: [] }
	readonly sharedDirs = new Map<string, SharedDirsAndFiles>()
	// listDir, by the listed directory's uuid (the account root's is REMOTE_ROOT).
	readonly normalDirs = new Map<string, NormalDirsAndFiles>()
	lastEventIds: Response = { general: 0n, chat: 0n, contact: 0n, note: 0n, drive: 0n, lock: 0n }
	// The listeners registered and not destroyed.
	readonly listeners = new Set<SocketEventListener>()

	// Delivers a socket event to every live listener.
	emit(event: SocketEvent): void {
		for (const listener of this.listeners) {
			listener.onEvent(event)
		}
	}

	fail(method: OfflineMethod, error: unknown): void {
		const queued = this.failures.get(method) ?? []

		queued.push(error)
		this.failures.set(method, queued)
	}

	of(method: OfflineMethod): FakeOfflineCall[] {
		return this.calls.filter(call => call.method === method)
	}

	#call<T>(method: OfflineMethod, args: unknown[], perform: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const call: FakeOfflineCall = {
				method,
				args,
				resolve: value => {
					if (value !== undefined) {
						resolve(value as T)

						return
					}

					Promise.resolve().then(perform).then(resolve, reject)
				},
				reject
			}

			this.calls.push(call)
			signal?.addEventListener("abort", () => {
				reject(new DOMException("aborted", "AbortError"))
			})

			const failure = this.failures.get(method)?.shift()

			if (failure !== undefined) {
				reject(failure)
			} else if (!this.held.has(method)) {
				call.resolve()
			}
		})
	}

	root(): { uuid: string } {
		return { uuid: REMOTE_ROOT }
	}

	getDirOptional(uuid: string, asyncOpts?: { signal: AbortSignal }): Promise<Dir | undefined> {
		return this.#call("getDirOptional", [uuid], () => this.dirs.get(uuid), asyncOpts?.signal)
	}

	getFileOptional(uuid: string, asyncOpts?: { signal: AbortSignal }): Promise<File | undefined> {
		return this.#call("getFileOptional", [uuid], () => this.files.get(uuid), asyncOpts?.signal)
	}

	getFileByStableUuidOptional(stableUuid: string, asyncOpts?: { signal: AbortSignal }): Promise<File | undefined> {
		return this.#call(
			"getFileByStableUuidOptional",
			[stableUuid],
			() => this.heads.get(stableUuid) ?? [...this.files.values()].find(file => file.stableUuid === stableUuid),
			asyncOpts?.signal
		)
	}

	listDir(dir: AnyNormalDir, asyncOpts?: { signal: AbortSignal }): Promise<NormalDirsAndFiles> {
		const uuid = dir.inner[0].uuid

		return this.#call("listDir", [dir], () => this.normalDirs.get(uuid) ?? { dirs: [], files: [] }, asyncOpts?.signal)
	}

	listSharedDir(dir: AnySharedDir, role: SharingRole, asyncOpts?: { signal: AbortSignal }): Promise<SharedDirsAndFiles> {
		const uuid = dir.inner[0].inner.uuid

		return this.#call("listSharedDir", [dir, role], () => this.sharedDirs.get(uuid) ?? { dirs: [], files: [] }, asyncOpts?.signal)
	}

	listInSharedRoot(asyncOpts?: { signal: AbortSignal }): Promise<SharedRootDirsAndFiles> {
		return this.#call("listInSharedRoot", [], () => this.sharedRoot, asyncOpts?.signal)
	}

	listDirRecursiveWithPaths(
		dir: AnyDirWithContext,
		progress: DirContentDownloadProgressCallback | undefined,
		errors: DirContentDownloadErrorCallback,
		asyncOpts?: { signal: AbortSignal }
	): Promise<DirsAndFilesWithPaths> {
		return this.#call(
			"listDirRecursiveWithPaths",
			[dir, progress, errors, asyncOpts],
			() => this.listings.get(dirUuid(dir)) ?? { dirs: [], files: [] },
			asyncOpts?.signal
		)
	}

	addEventListener(
		listener: SocketEventListener,
		eventsTypes: string[] | undefined,
		asyncOpts?: { signal: AbortSignal }
	): Promise<ListenerHandle> {
		return this.#call(
			"addEventListener",
			[listener, eventsTypes],
			() => {
				this.listeners.add(listener)

				return { uniffiDestroy: () => this.listeners.delete(listener) } as unknown as ListenerHandle
			},
			asyncOpts?.signal
		)
	}

	getLastEventIds(asyncOpts?: { signal: AbortSignal }): Promise<Response> {
		return this.#call("getLastEventIds", [], () => ({ ...this.lastEventIds }), asyncOpts?.signal)
	}

	downloadFileToPath(
		file: AnyFile,
		filePath: string,
		callback: JsFileDownloadCallback | undefined,
		managedFuture: ManagedFuture
	): Promise<void> {
		return this.#call("downloadFileToPath", [file, filePath, callback, managedFuture], () => {
			const inner = file.inner[0]
			const content = this.contents.get(fileUuid(file)) ?? "x".repeat(Number(inner.size))

			fs.mkdirSync(path.dirname(filePath), { recursive: true })
			fs.writeFileSync(filePath, content)
			callback?.onUpdate(BigInt(Buffer.byteLength(content)))

			const failure = this.failAfterWrite.get(fileUuid(file))

			if (failure !== undefined) {
				throw failure
			}
		})
	}

	downloadDirRecursively(
		dirPath: string,
		callback: JsDirDownloadCallback,
		target: AnyDirWithContext,
		managedFuture: ManagedFuture
	): Promise<void> {
		return this.#call("downloadDirRecursively", [dirPath, callback, target, managedFuture], () => {
			const uuid = dirUuid(target)
			const entries =
				this.staged.get(uuid) ??
				(this.listings.get(uuid)?.files ?? []).map(listed => ({ path: listed.path, file: listed.file, content: undefined }))

			for (const entry of entries) {
				const absolute = path.join(dirPath, entry.path)
				const content = entry.content ?? this.contents.get(entry.file.uuid) ?? "x".repeat(Number(entry.file.size))

				if (fs.existsSync(absolute) && fs.statSync(absolute).size === Number(entry.file.size)) {
					this.kept.push(absolute)
					callback.onDownloadUpdate([], [{ path: absolute, file: entry.file }], 0n)

					continue
				}

				fs.mkdirSync(path.dirname(absolute), { recursive: true })
				fs.writeFileSync(absolute, content)
				callback.onDownloadUpdate([], [{ path: absolute, file: entry.file }], BigInt(Buffer.byteLength(content)))
			}

			const errors = this.downloadErrors.get(uuid)

			if (errors !== undefined) {
				callback.onDownloadErrors(errors)
			}
		})
	}
}
