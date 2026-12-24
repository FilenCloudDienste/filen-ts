// A drop's FileSystemEntry tree for tests: only what the upload walk reads.

function entry(name: string, isDirectory: boolean): Record<string, unknown> {
	return { name, isDirectory, isFile: !isDirectory, fullPath: `/${name}` }
}

export function fileEntry(name: string, content = name): FileSystemFileEntry {
	const file = new File([content], name)

	return {
		...entry(name, false),
		file: (onFile: (file: File) => void) => {
			onFile(file)
		}
	} as FileSystemFileEntry
}

export function directoryEntry(name: string, children: FileSystemEntry[]): FileSystemDirectoryEntry {
	return {
		...entry(name, true),
		createReader: () => {
			const batches = [children, []]

			return {
				readEntries: (onEntries: (entries: FileSystemEntry[]) => void) => {
					onEntries(batches.shift() ?? [])
				}
			}
		}
	} as unknown as FileSystemDirectoryEntry
}

export function unreadableDirectoryEntry(name: string): FileSystemDirectoryEntry {
	return {
		...entry(name, true),
		createReader: () => ({
			readEntries: (_onEntries: unknown, onError: (error: DOMException) => void) => {
				onError(new DOMException("denied", "NotReadableError"))
			}
		})
	} as unknown as FileSystemDirectoryEntry
}

// Empty, `onRead` called just before its listing answers, which it does last.
export function lastReadDirectoryEntry(name: string, onRead: () => void): FileSystemDirectoryEntry {
	return {
		...entry(name, true),
		createReader: () => ({
			readEntries: (onEntries: (entries: FileSystemEntry[]) => void) => {
				setTimeout(() => {
					onRead()
					onEntries([])
				}, 0)
			}
		})
	} as unknown as FileSystemDirectoryEntry
}
