import { describe, expect, test } from "vitest"
import { offlineRoot } from "../main/offline/paths.ts"

describe("offlineRoot", () => {
	test("the offline root is under userData off Windows and under the local app data on Windows", () => {
		expect(
			offlineRoot({
				platform: "win32",
				userData: "C:\\Users\\a\\AppData\\Roaming\\@filen\\desktop",
				localBase: "C:\\Users\\a\\AppData\\Local\\@filen\\desktop"
			})
		).toBe("C:\\Users\\a\\AppData\\Local\\@filen\\desktop\\offline")
		expect(offlineRoot({ platform: "darwin", userData: "/u/Library/Application Support/@filen/desktop", localBase: "" })).toBe(
			"/u/Library/Application Support/@filen/desktop/offline"
		)
	})
})
