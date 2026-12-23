import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { answerPermissionRequest, isPermissionAllowed } from "../main/permissions.ts"

const APP = "filen://app"

describe("isPermissionAllowed", () => {
	it("allows what the web app uses, from the app", () => {
		expect(isPermissionAllowed("clipboard-sanitized-write", "filen://app/drive", APP)).toBe(true)
		expect(isPermissionAllowed("fileSystem", "filen://app/", APP)).toBe(true)
	})

	it.each(["notifications", "media", "display-capture", "geolocation", "midi", "openExternal"])("denies %s", permission => {
		expect(isPermissionAllowed(permission, "filen://app/", APP)).toBe(false)
	})

	it("denies any other origin", () => {
		expect(isPermissionAllowed("fullscreen", "https://example.com/", APP)).toBe(false)
		expect(isPermissionAllowed("media", "https://example.com/", APP, ["audio"])).toBe(false)
	})

	it("allows the app the microphone alone", () => {
		expect(isPermissionAllowed("media", "filen://app/drive", APP, ["audio"])).toBe(true)
	})

	it.each([[[]], [["video"]], [["audio", "video"]], [["video", "audio"]], [["unknown"]], [[undefined]]])(
		"denies media of the types %j",
		mediaTypes => {
			expect(isPermissionAllowed("media", "filen://app/", APP, mediaTypes)).toBe(false)
		}
	)

	it("denies recording a screen's audio", () => {
		expect(isPermissionAllowed("display-capture", "filen://app/", APP, ["audio"])).toBe(false)
	})
})

describe("answerPermissionRequest", () => {
	const MICROPHONE = { requestingUrl: "filen://app/drive", mediaTypes: ["audio"] }

	it("answers the microphone only once macOS has, with its answer", async () => {
		for (const granted of [true, false]) {
			const system = Promise.withResolvers<boolean>()
			const callback = vi.fn()

			answerPermissionRequest("media", MICROPHONE, APP, () => system.promise, callback)
			await Promise.resolve()

			expect(callback).not.toHaveBeenCalled()

			system.resolve(granted)

			await vi.waitFor(() => {
				expect(callback.mock.calls).toEqual([[granted]])
			})
		}
	})

	it("refuses the microphone when macOS can't be asked", async () => {
		const callback = vi.fn()

		answerPermissionRequest("media", MICROPHONE, APP, () => Promise.reject(new Error("no")), callback)

		await vi.waitFor(() => {
			expect(callback.mock.calls).toEqual([[false]])
		})
	})

	it("allows the microphone at once where there is no system prompt", () => {
		const callback = vi.fn()

		answerPermissionRequest("media", MICROPHONE, APP, undefined, callback)

		expect(callback.mock.calls).toEqual([[true]])
	})

	it.each([
		["media", { requestingUrl: "https://example.com/", mediaTypes: ["audio"] }, false],
		["media", { requestingUrl: "filen://app/", mediaTypes: ["audio", "video"] }, false],
		["media", { requestingUrl: "filen://app/" }, false],
		["fullscreen", { requestingUrl: "filen://app/" }, true]
	])("answers %s for %j at once, without asking macOS", (permission, details, allowed) => {
		const askForMicrophone = vi.fn(() => Promise.resolve(true))
		const callback = vi.fn()

		answerPermissionRequest(permission, details, APP, askForMicrophone, callback)

		expect(callback.mock.calls).toEqual([[allowed]])
		expect(askForMicrophone).not.toHaveBeenCalled()
	})
})

// The hardened runtime refuses the microphone to a binary signed without it.
describe("macOS entitlements", () => {
	it.each(["entitlements.mac.plist", "entitlements.mac.inherit.plist"])("%s has the microphone's", name => {
		const plist = readFileSync(path.join(import.meta.dirname, "..", "..", "build", name), "utf8")

		expect(plist).toMatch(/<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/)
		expect(plist).not.toContain("com.apple.security.device.camera")
	})
})
