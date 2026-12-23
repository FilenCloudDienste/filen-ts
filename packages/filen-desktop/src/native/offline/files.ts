import type { Dirent } from "node:fs"
import path from "node:path"
import { isStagingName } from "../../shared/nativeProtocol.ts"
import { OFFLINE_PART_EXT, offlineFilePath, offlineFilesDir, offlinePartPath, offlineStagingDir } from "../../shared/offlineLayout.ts"
import { TransferCommitError } from "../transferErrors.ts"

// The fs calls the store's copies need (node:fs/promises satisfies it).
export interface OfflineFs {
	mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>
	rename(from: string, to: string): Promise<void>
	stat(path: string): Promise<{ size: number; atime: Date; mtime: Date; isFile(): boolean }>
	utimes(path: string, atime: Date, mtime: Date): Promise<void>
	readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
	rm(path: string, options: { recursive: boolean; force: true }): Promise<void>
	link(existing: string, target: string): Promise<void>
	copyFile(from: string, to: string, mode: number): Promise<void>
}

// The stored copies: files/<uuid>, written as files/<uuid>.part first; first downloads stage in staging/<rowId>/.
export interface OfflineFiles {
	// Removes part files, SDK temps, staging/ and every copy whose uuid is not in `known`.
	sweep(known: ReadonlySet<string>): Promise<void>
	// files/<uuid>.part → files/<uuid> once its size is `size`; a wrong size removes it and throws.
	commit(uuid: string, size: number): Promise<void>
	// One rm per copy: a part file is its download's to remove (removePart), and the start sweep takes a crash's. Every
	// copy is tried; the first failure is thrown after (a copy left is no longer known, so the next sweep takes it).
	remove(uuids: readonly string[]): Promise<void>
	// files/<uuid>.part of a download that failed or is no longer wanted; never throws.
	removePart(uuid: string): Promise<void>
	// Creates staging/<rowId>/ and returns it.
	staging(rowId: string): Promise<string>
	dropStaging(rowId: string): Promise<void>
	// files/<uuid> is a file of `size` bytes.
	holds(uuid: string, size: number): Promise<boolean>
	// Where a download of `uuid` writes before commit.
	partPath(uuid: string): string
}

// Owner-only, like the store directory main creates.
export const OFFLINE_DIR_MODE = 0o700

function codeOf(error: unknown): unknown {
	return typeof error === "object" && error !== null && "code" in error ? error.code : undefined
}

export function createOfflineFiles(dir: string, fs: OfflineFs): OfflineFiles {
	const filesDir = offlineFilesDir(dir)
	const stagingDir = offlineStagingDir(dir)

	return {
		sweep: async known => {
			let children: Dirent[] = []

			try {
				children = await fs.readdir(filesDir, { withFileTypes: true })
			} catch (error) {
				if (codeOf(error) !== "ENOENT") {
					throw error
				}
			}

			for (const child of children) {
				const name = child.name

				if (name.endsWith(OFFLINE_PART_EXT) || isStagingName(name) || !known.has(name)) {
					// rm never follows a link: a link is removed, not what it points to.
					await fs.rm(path.join(filesDir, name), { recursive: child.isDirectory(), force: true })
				}
			}

			await fs.rm(stagingDir, { recursive: true, force: true })
		},
		commit: async (uuid, size) => {
			const part = offlinePartPath(dir, uuid)
			const stat = await fs.stat(part)

			if (!stat.isFile() || stat.size !== size) {
				await fs.rm(part, { recursive: false, force: true })

				throw new TransferCommitError("unknown", "size mismatch")
			}

			await fs.rename(part, offlineFilePath(dir, uuid))
		},
		remove: async uuids => {
			let first: unknown = null

			for (const uuid of uuids) {
				try {
					await fs.rm(offlineFilePath(dir, uuid), { recursive: false, force: true })
				} catch (error) {
					first ??= error
				}
			}

			if (first !== null) {
				throw first
			}
		},
		removePart: async uuid => {
			await fs.rm(offlinePartPath(dir, uuid), { recursive: false, force: true }).catch(() => undefined)
		},
		staging: async rowId => {
			const target = path.join(stagingDir, rowId)

			await fs.mkdir(target, { recursive: true, mode: OFFLINE_DIR_MODE })

			return target
		},
		dropStaging: rowId => fs.rm(path.join(stagingDir, rowId), { recursive: true, force: true }),
		holds: async (uuid, size) => {
			try {
				const stat = await fs.stat(offlineFilePath(dir, uuid))

				return stat.isFile() && stat.size === size
			} catch (error) {
				if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") {
					return false
				}

				throw error
			}
		},
		partPath: uuid => offlinePartPath(dir, uuid)
	}
}
