import { errorCode } from "../atomicFile.ts"

// Whether the path macOS names for a removed domain's files holds any: it can name one that never came to be. One that
// cannot be read may, so it is told.
export async function holdsKeptFiles(directory: string, list: (directory: string) => Promise<readonly string[]>): Promise<boolean> {
	try {
		return (await list(directory)).some(name => name !== ".DS_Store")
	} catch (error) {
		return errorCode(error) !== "ENOENT"
	}
}

// The path with the home directory as "~", as Finder's Go to Folder takes it.
export function shortenHome(target: string, home: string): string {
	return target.startsWith(`${home}/`) ? `~${target.slice(home.length)}` : target
}
