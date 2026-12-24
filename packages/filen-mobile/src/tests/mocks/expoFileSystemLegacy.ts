import { vi } from "vitest"
import { fs } from "@/tests/mocks/expoFileSystem"

/** Acts on the same in-memory fs as the expo-file-system mock. */
export const deleteAsync = vi.fn(async (uri: string, options: { idempotent?: boolean } = {}): Promise<void> => {
	const root = uri.replace(/\/+$/, "")

	if (!fs.has(root) && options.idempotent !== true) {
		throw new Error(`File '${uri}' could not be deleted`)
	}

	for (const key of [...fs.keys()]) {
		if (key === root || key.startsWith(`${root}/`)) {
			fs.delete(key)
		}
	}
})
