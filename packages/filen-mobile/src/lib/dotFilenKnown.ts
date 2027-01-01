// `.filen` and the subdirectories resolved so far (lib/dotFilenDirectory.ts), kept past the resolver's memo, which any
// directory change clears, and across starts (lib/dotFilenKnownStorage.ts): only what a resolve already learned, for
// guarding `.filen` and hiding its contents. Best effort: one not resolved yet is simply not known. No imports, so any list can read it.

let dotFilenUuid: string | null = null
const dirUuids = new Set<string>()
let onLearned: (() => void) | null = null

// Called for every directory not known before. Attached at boot, so no list pulls the store in.
export function onDotFilenDirLearned(listener: () => void): void {
	onLearned = listener
}

// Another `.filen` than the known one starts over.
export function noteKnownDotFilenDirs(dotFilen: string, subdirectory: string): void {
	if (dotFilenUuid === dotFilen && dirUuids.has(subdirectory)) {
		return
	}

	if (dotFilenUuid !== dotFilen) {
		dirUuids.clear()
	}

	dotFilenUuid = dotFilen
	dirUuids.add(dotFilen)
	dirUuids.add(subdirectory)
	onLearned?.()
}

export function getKnownDotFilenDirs(): { dotFilen: string; subdirectories: string[] } | null {
	return dotFilenUuid === null ? null : { dotFilen: dotFilenUuid, subdirectories: [...dirUuids].filter(uuid => uuid !== dotFilenUuid) }
}

export function forgetKnownDotFilenDirs(): void {
	dotFilenUuid = null
	dirUuids.clear()
}

export function getKnownDotFilenUuid(): string | null {
	return dotFilenUuid
}

// Whether `uuid` is `.filen` or one of its subdirectories, as far as they were resolved.
export function isKnownDotFilenDir(uuid: string): boolean {
	return dirUuids.has(uuid)
}
