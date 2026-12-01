/**
 * In-memory mock of expo-file-system for Vitest.
 *
 * 1:1 mock of the real expo-file-system API (v57), backed by an in-memory
 * Map<string, Uint8Array | "dir">. All methods that exist on the real
 * File, Directory, and Paths classes are implemented here. Fidelity note:
 * copy()/move() are ASYNC (real since v56) and defer their work by a microtask
 * so un-awaited callers race exactly like production; copySync()/moveSync()
 * hold the synchronous implementations.
 *
 * vitest.config.mts aliases "expo-file-system" to this file, so tests need no
 * vi.mock for it; only the fast/strict/inline variants declare their own.
 *
 * Usage in test files:
 *
 *   import { fs } from "@/tests/mocks/expoFileSystem"
 *
 *   beforeEach(() => fs.clear())
 *
 *   fs.set("file:///document/test.bin", new Uint8Array([1, 2, 3]))
 */

import { BUNDLE_URI, CACHE_URI, DOCUMENT_URI, dirname, toUriString, withRootGetters } from "@/tests/mocks/expoFileSystemPaths"

type Entry = Uint8Array | "dir"

/** The backing store — shared singleton across all tests in the same file. */
export const fs = new Map<string, Entry>()

/**
 * Optional per-uri modification times (ms since epoch). When an entry exists here the
 * File.lastModified / File.modificationTime getters return it verbatim, letting a test pin
 * DIFFERING mtimes per file (e.g. to prove newest-backup selection). Absent entries fall back
 * to Date.now(). Tests must clear this alongside fs (see clearMtimes()).
 */
export const mtimes = new Map<string, number>()

/** Pin an explicit modification time (ms since epoch) for a uri. */
export function setMtime(uri: string, ms: number): void {
	mtimes.set(uri, ms)
}

/** Reset all pinned modification times — call alongside fs.clear() in beforeEach. */
export function clearMtimes(): void {
	mtimes.clear()
}

/** Resolve a variadic constructor arg to a URI string. */
function resolveUri(...uris: (string | File | Directory)[]): string {
	return uris
		.map(u => (typeof u === "string" ? u : u.uri))
		.map((p, i) => (i === 0 ? p.replace(/\/+$/, "") : p.replace(/^\/+|\/+$/g, "")))
		.filter(Boolean)
		.join("/")
}

/** Delete a single fs entry — recursively when it is a directory (mirrors native removeItem). */
function deleteEntryRecursive(uri: string): void {
	if (fs.get(uri) === "dir") {
		const prefix = uri.endsWith("/") ? uri : `${uri}/`

		for (const key of [...fs.keys()]) {
			if (key.startsWith(prefix)) {
				fs.delete(key)
			}
		}
	}

	fs.delete(uri)
}

/**
 * Native relocation semantics shared by File/Directory copy AND move (verified in
 * expo-file-system v56 sources, both platforms — iOS FileSystemPath.copy/move, Android
 * FileSystemPath.kt copyTo/moveTo): relocating onto an EXISTING destination throws unless
 * RelocationOptions `overwrite: true` is passed, in which case the destination is removed first.
 */
function applyRelocationOverwriteSemantics(destUri: string, options?: { overwrite?: boolean }): void {
	if (!fs.has(destUri)) {
		return
	}

	if (options?.overwrite !== true) {
		throw new Error(`Destination already exists: ${destUri}`)
	}

	deleteEntryRecursive(destUri)
}

export class File {
	uri: string

	constructor(...uris: (string | File | Directory)[]) {
		this.uri = resolveUri(...uris)
	}

	get exists(): boolean {
		return fs.get(this.uri) instanceof Uint8Array
	}

	get parentDirectory(): Directory {
		return new Directory(Paths.dirname(this.uri))
	}

	get name(): string {
		return this.uri.split("/").pop() ?? ""
	}

	get extension(): string {
		const name = this.name
		const dot = name.lastIndexOf(".")

		return dot === -1 ? "" : name.slice(dot)
	}

	get size(): number {
		const entry = fs.get(this.uri)

		return entry instanceof Uint8Array ? entry.length : 0
	}

	get md5(): string | null {
		return this.exists ? "mock-md5" : null
	}

	get modificationTime(): number | null {
		if (!this.exists) {
			return null
		}

		return mtimes.get(this.uri) ?? Date.now()
	}

	get lastModified(): number | null {
		if (!this.exists) {
			return null
		}

		return mtimes.get(this.uri) ?? Date.now()
	}

	get creationTime(): number | null {
		return this.exists ? Date.now() : null
	}

	get type(): string {
		return this.exists ? "application/octet-stream" : ""
	}

	get contentUri(): string {
		return this.uri
	}

	async bytes(): Promise<Uint8Array> {
		return this.bytesSync()
	}

	bytesSync(): Uint8Array {
		const entry = fs.get(this.uri)

		if (!(entry instanceof Uint8Array)) {
			throw new Error(`File not found: ${this.uri}`)
		}

		return entry
	}

	async text(): Promise<string> {
		return this.textSync()
	}

	textSync(): string {
		return new TextDecoder().decode(this.bytesSync())
	}

	async base64(): Promise<string> {
		return this.base64Sync()
	}

	base64Sync(): string {
		const bytes = this.bytesSync()
		let binary = ""

		for (let i = 0; i < bytes.length; i++) {
			binary += String.fromCharCode(bytes[i] as number)
		}

		return btoa(binary)
	}

	/**
	 * Async since expo-file-system 58, as the real one is. The body still runs synchronously up to the
	 * returned promise, so the bytes are visible immediately — what matters for tests is that callers
	 * see a Promise (an un-awaited write is a bug on device, where the native write lands later).
	 */
	async write(content: string | Uint8Array | ArrayBuffer, options?: { encoding?: string; append?: boolean }): Promise<void> {
		this.writeSync(content, options)
	}

	writeSync(content: string | Uint8Array | ArrayBuffer, options?: { encoding?: string; append?: boolean }): void {
		const bytes =
			typeof content === "string"
				? new TextEncoder().encode(content)
				: content instanceof ArrayBuffer
					? new Uint8Array(content.slice(0))
					: content

		if (options?.append) {
			const existing = fs.get(this.uri)
			const base = existing instanceof Uint8Array ? existing : new Uint8Array(0)
			const merged = new Uint8Array(base.length + bytes.length)

			merged.set(base, 0)
			merged.set(bytes, base.length)

			fs.set(this.uri, merged)

			return
		}

		fs.set(this.uri, bytes)
	}

	create(options?: { intermediates?: boolean; overwrite?: boolean }): void {
		// `overwrite` TRUNCATES an existing file, as the real implementation does. Modelling it matters:
		// the chunked write target re-creates a fixed staging path per save, and a mock that silently
		// kept the previous contents would hide bytes bleeding from one save into the next.
		if (options?.overwrite === true || !this.exists) {
			fs.set(this.uri, new Uint8Array([]))
		}
	}

	delete(): void {
		fs.delete(this.uri)
	}

	copySync(destination: File | Directory, options?: { overwrite?: boolean }): void {
		const entry = fs.get(this.uri)

		if (!(entry instanceof Uint8Array)) {
			throw new Error(`File not found: ${this.uri}`)
		}

		const destUri = destination instanceof File ? destination.uri : Paths.join(destination.uri, this.name)

		applyRelocationOverwriteSemantics(destUri, options)

		fs.set(destUri, new Uint8Array(entry))
	}

	moveSync(destination: File | Directory, options?: { overwrite?: boolean }): void {
		const destUri = destination instanceof File ? destination.uri : Paths.join(destination.uri, this.name)

		applyRelocationOverwriteSemantics(destUri, options)

		this.copySync(destination)
		this.delete()

		this.uri = destUri
	}

	// Async since expo-file-system 56 (CHANGELOG: "copy() and move() ... are now asynchronous").
	// The microtask deferral is deliberate mock fidelity: real move()/copy() dispatch to a native
	// queue and resolve later, so an UN-AWAITED call must not have completed by the time the next
	// synchronous statement runs — tests relying on that would pass against a lie otherwise.
	async copy(destination: File | Directory, options?: { overwrite?: boolean }): Promise<void> {
		await Promise.resolve()

		this.copySync(destination, options)
	}

	async move(destination: File | Directory, options?: { overwrite?: boolean }): Promise<void> {
		await Promise.resolve()

		this.moveSync(destination, options)
	}

	rename(newName: string): void {
		const dir = Paths.dirname(this.uri)
		const newUri = Paths.join(dir, newName)
		const entry = fs.get(this.uri)

		if (entry instanceof Uint8Array) {
			fs.set(newUri, entry)
			fs.delete(this.uri)
		}

		this.uri = newUri
	}

	info(): { exists: boolean; uri: string; size: number; isDirectory: false } {
		return {
			exists: this.exists,
			uri: this.uri,
			size: this.size,
			isDirectory: false
		}
	}

	/**
	 * A real file handle: seekable, and its writes are visible to everything else.
	 *
	 * The previous version snapshotted the entry at open time, exposed `offset` as a getter only, and
	 * made `writeBytes` a no-op. That combination made two whole code paths untestable — a seeking
	 * range reader could not be expressed at all, and the accept branch of any save (write bytes, read
	 * them back, validate) silently exercised nothing, so a byte-corrupting bug could ship green.
	 */
	open(_mode?: unknown): {
		close: () => void
		readBytes: (length: number) => Promise<Uint8Array>
		readBytesSync: (length: number) => Uint8Array
		writeBytes: (bytes: Uint8Array) => Promise<void>
		writeBytesSync: (bytes: Uint8Array) => void
		offset: number | null
		size: number | null
	} {
		const uri = this.uri

		// Opening something that is not there throws, as the real implementation does — callers rely on
		// that to distinguish "unreadable" from "empty", and a lazily-failing handle reported a missing
		// file as a ready, zero-length one.
		if (!(fs.get(uri) instanceof Uint8Array)) {
			throw new Error(`File not found: ${uri}`)
		}

		let offset = 0
		let closed = false

		const contents = (): Uint8Array => {
			const entry = fs.get(uri)

			if (!(entry instanceof Uint8Array)) {
				throw new Error("File not found")
			}

			return entry
		}

		const readBytesSync = (length: number): Uint8Array => {
			if (closed) {
				throw new Error("handle is closed")
			}

			const entry = contents()
			// Advances by what was actually read, not by what was asked for, so a read past the end
			// returns short — which is how a caller's short-read guard gets exercised.
			const chunk = entry.slice(offset, offset + length)

			offset += chunk.length

			return chunk
		}

		const writeBytesSync = (bytes: Uint8Array): void => {
			if (closed) {
				throw new Error("handle is closed")
			}

			const entry = contents()
			const end = offset + bytes.length
			const next = new Uint8Array(Math.max(entry.length, end))

			next.set(entry, 0)
			next.set(bytes, offset)

			fs.set(uri, next)

			offset = end
		}

		// The async pair (expo-file-system 58) reads/writes at the offset current when the call RUNS, after
		// a microtask — as on device, where the native op runs later on another thread. A caller that seeks
		// and then reads without serialising against another seek is caught by that, not hidden.
		return {
			close() {
				closed = true
			},
			readBytesSync,
			writeBytesSync,
			async readBytes(length: number) {
				await Promise.resolve()

				return readBytesSync(length)
			},
			async writeBytes(bytes: Uint8Array) {
				await Promise.resolve()

				writeBytesSync(bytes)
			},
			get offset() {
				return offset
			},
			set offset(next: number) {
				offset = next
			},
			get size() {
				const entry = fs.get(uri)

				return entry instanceof Uint8Array ? entry.length : null
			}
		}
	}

	readableStream(): ReadableStream<Uint8Array> {
		const entry = fs.get(this.uri)

		return new ReadableStream({
			start(controller) {
				if (entry instanceof Uint8Array) {
					controller.enqueue(entry)
				}

				controller.close()
			}
		})
	}

	writableStream(): WritableStream<Uint8Array> {
		const uri = this.uri

		return new WritableStream({
			write(chunk) {
				fs.set(uri, chunk)
			}
		})
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		const bytes = await this.bytes()

		return bytes.buffer as ArrayBuffer
	}

	stream(): ReadableStream<Uint8Array> {
		return this.readableStream()
	}

	slice(start?: number, end?: number, contentType?: string): Blob {
		const entry = fs.get(this.uri)

		if (!(entry instanceof Uint8Array)) {
			return new Blob([], {
				type: contentType
			})
		}

		return new Blob([entry.slice(start, end)], {
			type: contentType
		})
	}

	validatePath(): void {}

	static async downloadFileAsync(
		url: string,
		destination: Directory | File,
		_options?: { headers?: Record<string, string>; idempotent?: boolean }
	): Promise<File> {
		const destFile =
			destination instanceof File ? destination : new File(Paths.join(destination.uri, url.split("/").pop() ?? "download"))

		destFile.writeSync(new Uint8Array([]))

		return destFile
	}

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	static async pickFileAsync(_initialUri?: string, _mimeType?: string): Promise<any> {
		return new File(`${DOCUMENT_URI}/picked-file`)
	}
}

export class Directory {
	uri: string

	constructor(...uris: (string | File | Directory)[]) {
		this.uri = resolveUri(...uris)
	}

	get exists(): boolean {
		return fs.get(this.uri) === "dir"
	}

	get parentDirectory(): Directory {
		return new Directory(Paths.dirname(this.uri))
	}

	get name(): string {
		return this.uri.split("/").pop() ?? ""
	}

	get size(): number | null {
		if (!this.exists) {
			return null
		}

		const prefix = this.uri.endsWith("/") ? this.uri : `${this.uri}/`
		let total = 0

		for (const [key, value] of fs) {
			if (key.startsWith(prefix) && value instanceof Uint8Array) {
				total += value.length
			}
		}

		return total
	}

	create(_options?: { intermediates?: boolean; overwrite?: boolean; idempotent?: boolean }): void {
		const knownBases = [CACHE_URI, DOCUMENT_URI, BUNDLE_URI]
		const base = knownBases.find(b => this.uri.startsWith(b + "/") || this.uri === b)

		if (base) {
			const relative = this.uri.slice(base.length + 1)

			if (!relative) {
				fs.set(this.uri, "dir")

				return
			}

			const parts = relative.split("/")
			let current = base

			for (const part of parts) {
				current = `${current}/${part}`

				if (!fs.has(current)) {
					fs.set(current, "dir")
				}
			}

			return
		}

		// For paths outside known bases (e.g. shared containers), create from the scheme root
		const schemeEnd = this.uri.indexOf(":///")

		if (schemeEnd === -1) {
			fs.set(this.uri, "dir")

			return
		}

		const root = this.uri.slice(0, schemeEnd + 4)
		const segments = this.uri.slice(root.length).split("/")
		let current = root.slice(0, -1)

		for (const segment of segments) {
			current = `${current}/${segment}`

			if (!fs.has(current)) {
				fs.set(current, "dir")
			}
		}
	}

	delete(): void {
		const prefix = this.uri.endsWith("/") ? this.uri : `${this.uri}/`

		for (const key of [...fs.keys()]) {
			if (key === this.uri || key.startsWith(prefix)) {
				fs.delete(key)
			}
		}
	}

	list(): (File | Directory)[] {
		const prefix = this.uri.endsWith("/") ? this.uri : `${this.uri}/`
		const results: (File | Directory)[] = []

		for (const [key, value] of fs) {
			if (!key.startsWith(prefix)) {
				continue
			}

			const relative = key.slice(prefix.length)

			if (relative.includes("/")) {
				continue
			}

			results.push(value === "dir" ? new Directory(key) : new File(key))
		}

		return results
	}

	info(): { exists: boolean; uri: string; isDirectory: true } {
		return {
			exists: this.exists,
			uri: this.uri,
			isDirectory: true
		}
	}

	// Matches the real native behavior (verified iOS FileSystemPath.getMoveOrCopyPath + Android
	// equivalent): moving/copying a directory to a Directory destination follows unix `mv` —
	// when the destination EXISTS the source moves INTO it (dest/name); when it does not exist
	// the source is relocated to the exact destination path. A File destination throws
	// (CopyOrMoveDirectoryToFileException on both platforms).
	private resolveCopyOrMoveDestination(destination: Directory | File): string {
		if (!(destination instanceof Directory)) {
			throw new Error("Cannot copy or move a directory to a file")
		}

		return destination.exists ? Paths.join(destination.uri, this.name) : destination.uri
	}

	copySync(destination: Directory | File, options?: { overwrite?: boolean }): void {
		const destUri = this.resolveCopyOrMoveDestination(destination)

		applyRelocationOverwriteSemantics(destUri, options)

		const prefix = this.uri.endsWith("/") ? this.uri : `${this.uri}/`

		fs.set(destUri, "dir")

		for (const [key, value] of fs) {
			if (key.startsWith(prefix)) {
				const relative = key.slice(this.uri.length)

				fs.set(`${destUri}${relative}`, value instanceof Uint8Array ? new Uint8Array(value) : value)
			}
		}
	}

	moveSync(destination: Directory | File, options?: { overwrite?: boolean }): void {
		const destUri = this.resolveCopyOrMoveDestination(destination)

		applyRelocationOverwriteSemantics(destUri, options)

		// Inline the subtree transfer against the pre-resolved destUri (instead of delegating to
		// copySync()) so the destination resolution cannot shift after an overwrite removed it.
		const prefix = this.uri.endsWith("/") ? this.uri : `${this.uri}/`

		fs.set(destUri, "dir")

		for (const [key, value] of [...fs.entries()]) {
			if (key.startsWith(prefix)) {
				const relative = key.slice(this.uri.length)

				fs.set(`${destUri}${relative}`, value)
				fs.delete(key)
			}
		}

		fs.delete(this.uri)
		this.uri = destUri
	}

	// Async since expo-file-system 56 — see the File counterpart for why the deferral matters.
	async copy(destination: Directory | File, options?: { overwrite?: boolean }): Promise<void> {
		await Promise.resolve()

		this.copySync(destination, options)
	}

	async move(destination: Directory | File, options?: { overwrite?: boolean }): Promise<void> {
		await Promise.resolve()

		this.moveSync(destination, options)
	}

	rename(newName: string): void {
		const parent = Paths.dirname(this.uri)
		const newUri = Paths.join(parent, newName)
		const prefix = this.uri.endsWith("/") ? this.uri : `${this.uri}/`

		fs.set(newUri, "dir")

		for (const [key, value] of [...fs.entries()]) {
			if (key.startsWith(prefix)) {
				const relative = key.slice(this.uri.length)

				fs.set(`${newUri}${relative}`, value)
				fs.delete(key)
			}
		}

		fs.delete(this.uri)
		this.uri = newUri
	}

	createFile(name: string, _mimeType: string | null): File {
		return new File(Paths.join(this.uri, name))
	}

	createDirectory(name: string): Directory {
		return new Directory(Paths.join(this.uri, name))
	}

	// Mirrors the real expo-file-system Directory.listAsRecords(): isDirectory is a boolean, not a string.
	listAsRecords(): { isDirectory: boolean; uri: string }[] {
		return this.list().map(item => ({
			isDirectory: item instanceof Directory,
			uri: item.uri
		}))
	}

	validatePath(): void {}

	static async pickDirectoryAsync(_initialUri?: string): Promise<Directory> {
		return new Directory(`${DOCUMENT_URI}/picked-directory`)
	}
}

/** Mirrors expo-file-system's FileMode. `open()` here ignores the mode; this exists so callers that
 *  name one (the chunked write target) resolve rather than throwing on a missing export. */
export enum FileMode {
	ReadWrite = "rw",
	ReadOnly = "r",
	WriteOnly = "w"
}

const basePaths = {
	join(...paths: (string | File | Directory)[]): string {
		return paths
			.map(p => toUriString(p))
			.map((p, i) => (i === 0 ? p.replace(/\/+$/, "") : p.replace(/^\/+|\/+$/g, "")))
			.filter(Boolean)
			.join("/")
	},
	relative(from: string | File | Directory, to: string | File | Directory): string {
		const fromStr = toUriString(from)
		const toStr = toUriString(to)
		const fromParts = fromStr.split("/")
		const toParts = toStr.split("/")
		let common = 0

		while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
			common++
		}

		const ups = fromParts.length - common
		const rest = toParts.slice(common)

		return [...Array<string>(ups).fill(".."), ...rest].join("/")
	},
	isAbsolute(path: string | File | Directory): boolean {
		return toUriString(path).startsWith("file://") || toUriString(path).startsWith("/")
	},
	normalize(path: string | File | Directory): string {
		return toUriString(path).replace(/\/+/g, "/").replace(/\/$/, "")
	},
	dirname(path: string | File | Directory): string {
		return dirname(toUriString(path))
	},
	basename(path: string | File | Directory, ext?: string): string {
		const str = toUriString(path)
		let base = str.split("/").pop() ?? ""

		if (ext && base.endsWith(ext)) {
			base = base.slice(0, -ext.length)
		}

		return base
	},
	extname(path: string | File | Directory): string {
		const base = Paths.basename(path)
		const dot = base.lastIndexOf(".")

		return dot === -1 ? "" : base.slice(dot)
	},
	parse(path: string | File | Directory): { root: string; dir: string; base: string; ext: string; name: string } {
		const str = toUriString(path)
		const dir = Paths.dirname(str)
		const base = Paths.basename(str)
		const ext = Paths.extname(str)
		const name = ext ? base.slice(0, -ext.length) : base

		return { root: "file:///", dir, base, ext, name }
	},
	info(...uris: string[]): { exists: boolean; type: "file" | "directory" | null } {
		const uri = uris.join("/")
		const entry = fs.get(uri)

		if (entry === "dir") {
			return { exists: true, type: "directory" }
		}

		if (entry instanceof Uint8Array) {
			return { exists: true, type: "file" }
		}

		return { exists: false, type: null }
	}
}

export const Paths = withRootGetters(basePaths, Directory)
