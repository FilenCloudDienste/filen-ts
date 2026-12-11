import type { UploadName } from "@filen/shared"

// The worker's uploadNames for tests: "Icon\r" skipped, ":" and "?" encoded to their fullwidth forms, a name past
// 255 bytes invalid.
export function fakeUploadNames(names: string[]): Promise<UploadName[]> {
	return Promise.resolve(
		names.map((name): UploadName => {
			if (name === "Icon\r") {
				return { kind: "skip" }
			}

			if (new TextEncoder().encode(name).length > 255) {
				return { kind: "invalid" }
			}

			return { kind: "name", name: name.replaceAll(":", "：").replaceAll("?", "？") }
		})
	)
}
