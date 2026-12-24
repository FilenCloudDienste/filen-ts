import { isOsJunkName, type UploadName } from "@filen/shared"
import { sdkApi } from "@/lib/sdk/client"
import { log } from "@/lib/log"

// The name each picked or dropped entry uploads under (@filen/shared resolveUploadName), in one worker call. Never
// throws: without the worker's answer every name but the OS's junk uploads as picked, the SDK refusing an invalid one.
export async function uploadNames(names: string[]): Promise<UploadName[]> {
	if (names.length === 0) {
		return []
	}

	try {
		return await sdkApi.uploadNames(names)
	} catch (e) {
		log.warn("upload", "upload names unresolved", e)

		return names.map(name => (isOsJunkName(name) ? { kind: "skip" } : { kind: "name", name }))
	}
}

// Local name to upload name, for the names that change. A skipped or invalid name has no entry.
export async function remoteNameMap(names: Iterable<string>): Promise<Map<string, string>> {
	const unique = [...new Set(names)]
	const resolved = await uploadNames(unique)
	const remote = new Map<string, string>()

	for (const [index, name] of unique.entries()) {
		const result = resolved[index]

		if (result?.kind === "name" && result.name !== name) {
			remote.set(name, result.name)
		}
	}

	return remote
}

// `file` under another name. Blob parts are referenced, never copied.
export function fileNamed(file: File, name: string): File {
	return name === file.name ? file : new File([file], name, { type: file.type, lastModified: file.lastModified })
}

// Each picked file under its upload name, undefined for the OS's junk.
export async function pickedUploadFiles(files: File[]): Promise<(File | undefined)[]> {
	const resolved = await uploadNames(files.map(file => file.name))

	return files.map((file, index) => {
		const result = resolved[index]

		return result?.kind === "skip" ? undefined : result?.kind === "name" ? fileNamed(file, result.name) : file
	})
}

// Picked files under their upload names, the OS's junk left out.
export async function namedForUpload(files: File[]): Promise<File[]> {
	return (await pickedUploadFiles(files)).filter(file => file !== undefined)
}
