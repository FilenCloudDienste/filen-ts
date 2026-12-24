// An in-memory origin private file system, enough of it for sqlite-wasm's own OPFS pool VFS: directories, files and
// sync access handles over byte arrays. `failHandle` decides which createSyncAccessHandle calls fail, by the number of
// calls made so far for pool files. Handles take no lock: a test's failed open stands for a worker terminated since.

class FakeFileSystemHandle {
	public readonly name: string

	public constructor(name: string) {
		this.name = name
	}
}

class FakeSyncAccessHandle {
	private readonly file: FakeFileHandle

	public constructor(file: FakeFileHandle) {
		this.file = file
	}

	public read(target: ArrayBuffer | ArrayBufferView, { at = 0 }: { at?: number } = {}): number {
		const out = bytesOf(target)
		const count = Math.max(0, Math.min(out.length, this.file.data.length - at))

		out.set(this.file.data.subarray(at, at + count))

		return count
	}

	public write(source: ArrayBuffer | ArrayBufferView, { at = 0 }: { at?: number } = {}): number {
		const bytes = bytesOf(source)

		if (at + bytes.length > this.file.data.length) {
			this.truncate(at + bytes.length)
		}

		this.file.data.set(bytes, at)

		return bytes.length
	}

	public truncate(size: number): void {
		const data = new Uint8Array(size)

		data.set(this.file.data.subarray(0, size))
		this.file.data = data
	}

	public getSize(): number {
		return this.file.data.length
	}

	public flush(): void {
		// memory has nothing to flush
	}

	public close(): void {
		// no lock to release
	}
}

function bytesOf(source: ArrayBuffer | ArrayBufferView): Uint8Array {
	return ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source)
}

class FakeFileHandle extends FakeFileSystemHandle {
	public readonly kind = "file"
	public data = new Uint8Array()
	private readonly opened: (name: string) => void

	public constructor(name: string, opened: (name: string) => void) {
		super(name)
		this.opened = opened
	}

	public createSyncAccessHandle(): Promise<FakeSyncAccessHandle> {
		return new Promise(resolve => {
			// Throws, and so rejects, where a test wants the handle to fail.
			this.opened(this.name)
			resolve(new FakeSyncAccessHandle(this))
		})
	}
}

class FakeDirectoryHandle extends FakeFileSystemHandle {
	public readonly kind = "directory"
	public readonly entries = new Map<string, FakeDirectoryHandle | FakeFileHandle>()
	private readonly opened: (name: string) => void

	public constructor(name: string, opened: (name: string) => void) {
		super(name)
		this.opened = opened
	}

	private entry<T extends FakeDirectoryHandle | FakeFileHandle>(name: string, create: boolean, make: () => T): Promise<T> {
		const known = this.entries.get(name)

		if (known !== undefined) {
			return Promise.resolve(known as T)
		}

		if (!create) {
			return Promise.reject(new DOMException("missing", "NotFoundError"))
		}

		const made = make()

		this.entries.set(name, made)

		return Promise.resolve(made)
	}

	public getDirectoryHandle(name: string, { create = false }: { create?: boolean } = {}): Promise<FakeDirectoryHandle> {
		return this.entry(name, create, () => new FakeDirectoryHandle(name, this.opened))
	}

	public getFileHandle(name: string, { create = false }: { create?: boolean } = {}): Promise<FakeFileHandle> {
		return this.entry(name, create, () => new FakeFileHandle(name, this.opened))
	}

	public removeEntry(name: string): Promise<void> {
		this.entries.delete(name)

		return Promise.resolve()
	}

	public async *values(): AsyncGenerator<FakeDirectoryHandle | FakeFileHandle> {
		for (const handle of [...this.entries.values()]) {
			yield await Promise.resolve(handle)
		}
	}

	public async *[Symbol.asyncIterator](): AsyncGenerator<[string, FakeDirectoryHandle | FakeFileHandle]> {
		for (const entry of [...this.entries]) {
			yield await Promise.resolve(entry)
		}
	}
}

export interface FakeOpfs {
	// What to stub on the global scope for the library's own capability check.
	globals: Record<string, unknown>
	storage: { getDirectory: () => Promise<FakeDirectoryHandle> }
	// Fails the pool's createSyncAccessHandle calls this returns true for (1 = the first since it was set).
	failHandles: (fails: (call: number) => boolean) => void
}

export function fakeOpfs(): FakeOpfs {
	let calls = 0
	let fails: (call: number) => boolean = () => false
	const root = new FakeDirectoryHandle("", name => {
		// The library first opens a throwaway file to see whether handles are synchronous.
		if (!name.includes("sync-check") && fails(++calls)) {
			throw new DOMException("transient", "UnknownError")
		}
	})

	return {
		globals: {
			FileSystemHandle: FakeFileSystemHandle,
			FileSystemDirectoryHandle: FakeDirectoryHandle,
			FileSystemFileHandle: FakeFileHandle
		},
		storage: { getDirectory: () => Promise.resolve(root) },
		failHandles: next => {
			calls = 0
			fails = next
		}
	}
}
