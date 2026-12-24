import { describe, expect, it } from "vitest"
import type { ErrorDTO } from "@/lib/sdk/errors"
import { isRootGoneError, shouldResetRootOnError } from "@/features/photos/lib/root"

function goneDto(): ErrorDTO {
	return {
		species: "plain",
		message: "directory not found: 11111111-1111-1111-1111-111111111111",
		label: "directory not found: 11111111-1111-1111-1111-111111111111"
	}
}

function transientDto(): ErrorDTO {
	return { species: "plain", message: "network request failed", label: "network request failed" }
}

// An SDK error is judged by its kind and server code, never its words: this fixture proves the
// message-prefix check doesn't also match one of an unrelated kind that happens to share them.
function sdkKindDto(kind: string): ErrorDTO {
	return { species: "sdk", kind, message: `directory not found: x`, label: `directory not found: x` }
}

describe("isRootGoneError", () => {
	it("matches a plain error whose message starts with the directory-not-found prefix", () => {
		expect(isRootGoneError(goneDto())).toBe(true)
	})

	it("does not match a transient/unrelated plain error", () => {
		expect(isRootGoneError(transientDto())).toBe(false)
	})

	it("does not match an SDK-species error even if its message contains the same words", () => {
		expect(isRootGoneError(sdkKindDto("network"))).toBe(false)
	})

	// A root this tab already walked is still in the worker's directory cache, so its walk reaches the server.
	it.each(["folder_not_found", "folder_inside_trash"])("matches the server's %s for a root trashed or deleted elsewhere", serverCode => {
		const dto: ErrorDTO = { species: "sdk", kind: "Server", message: "API Error", label: "API Error", serverCode }

		expect(isRootGoneError(dto)).toBe(true)
		expect(shouldResetRootOnError(dto, true)).toBe(true)
		expect(shouldResetRootOnError(dto, false)).toBe(false)
	})

	it.each(["internal_error", "api_key_not_found"])("does not match the server's %s", serverCode => {
		expect(isRootGoneError({ species: "sdk", kind: "Server", message: "API Error", label: "API Error", serverCode })).toBe(false)
	})
})

describe("shouldResetRootOnError (root state machine: gone-error resets; transient/offline does NOT)", () => {
	it("resets on a genuine gone-root error while online", () => {
		expect(shouldResetRootOnError(goneDto(), true)).toBe(true)
	})

	it("does NOT reset on a transient error while online", () => {
		expect(shouldResetRootOnError(transientDto(), true)).toBe(false)
	})

	it("does NOT reset on a gone-root-shaped error while offline (defense-in-depth: connectivity gate wins)", () => {
		expect(shouldResetRootOnError(goneDto(), false)).toBe(false)
	})

	it("does NOT reset on a transient error while offline", () => {
		expect(shouldResetRootOnError(transientDto(), false)).toBe(false)
	})
})
