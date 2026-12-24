import { describe, expect, it } from "vitest"
import {
	DIRECTORY_NOT_FOUND_PREFIX,
	toErrorDTO,
	asErrorDTO,
	labelFirst,
	isDirectoryGoneError,
	isOwnDirectoryGoneError,
	plainErrorDTO,
	SHARED_DIRECTORY_NOT_FOUND,
	type ErrorDTO
} from "@/lib/sdk/errors"
import { liveSdkError } from "@/tests/support/sdkError"

// Production minification mangles the real glue class to an arbitrary identifier, so detection must NOT
// lean on `constructor.name`: the stand-in is neither named FilenSdkError nor an Error.
function live() {
	return liveSdkError("Unauthenticated", "outer", {
		innerMessage: "inner detail",
		serverMessage: "API key not found",
		serverCode: "api_key_not_found"
	})
}

describe("toErrorDTO", () => {
	it("classifies an SDK error by shape even when its class name is minified (no constructor.name match)", () => {
		const error = live()
		expect(error.constructor.name).not.toBe("FilenSdkError")
		expect(error).not.toBeInstanceOf(Error)
		const dto = toErrorDTO(error)
		expect(dto.species).toBe("sdk")
		expect(dto.kind).toBe("Unauthenticated")
		expect(dto.serverMessage).toBe("API key not found")
		expect(dto.label).toBe("API key not found")
		expect(dto.message).toBe("outer")
		expect(dto.innerMessage).toBe("inner detail")
		expect(dto.serverCode).toBe("api_key_not_found")
		expect(structuredClone(dto)).toEqual(dto)
	})

	it("reads an accessor that is a method rather than a getter", () => {
		class Y {
			kind = "IO"
			message(): string {
				return "Error of kind IO: disk full"
			}
			inner_message(): string {
				return "disk full"
			}
			server_message(): undefined {
				return undefined
			}
		}

		const dto = toErrorDTO(new Y())
		expect(dto.species).toBe("sdk")
		expect(dto.message).toBe("Error of kind IO: disk full")
		expect(dto.label).toBe("disk full")
		expect(dto.serverMessage).toBeUndefined()
	})

	it("classifies a hollow structured clone (accessor METHODS stripped) as plain, not sdk", () => {
		// structuredClone drops prototype methods and keeps only own data — exactly what crossing
		// postMessage does to a FilenSdkError. The surviving `kind` data field alone must NOT read as
		// sdk; the missing `server_message` method is what keeps the duck-check safe.
		const hollow = structuredClone(live())
		expect(typeof (hollow as { server_message?: unknown }).server_message).not.toBe("function")
		expect(toErrorDTO(hollow).species).toBe("plain")
	})

	it("wraps plain marshalling errors", () => {
		const dto = toErrorDTO(new Error("invalid type: string"))
		expect(dto.species).toBe("plain")
		expect(dto.kind).toBeUndefined()
		expect(labelFirst(dto)).toBe("invalid type: string")
	})

	// A named custom Error subclass (e.g. workers/searchEngine.ts's SearchSupersededError) is the
	// real-world case this exists for: the class/prototype itself never survives the worker boundary
	// (sdk.worker.ts's Comlink.expose proxy converts every throw to a plain DTO before Comlink even
	// sees it), so `.name` carried through as `kind` is the only identity a main-thread catch can key
	// discrimination on.
	it("carries a named custom Error subclass's own .name through as kind", () => {
		class Superseded extends Error {
			constructor() {
				super("superseded")
				this.name = "Superseded"
			}
		}

		const dto = toErrorDTO(new Superseded())
		expect(dto.species).toBe("plain")
		expect(dto.kind).toBe("Superseded")
		expect(dto.message).toBe("superseded")
	})

	it("does not carry the default, unset Error name through as kind", () => {
		expect(toErrorDTO(new Error("plain boom")).kind).toBeUndefined()
	})

	it("never throws on garbage", () => {
		expect(toErrorDTO(undefined).label).toBeTypeOf("string")
	})
})

describe("labelFirst", () => {
	it("prefers the server message over inner and outer", () => {
		const dto: ErrorDTO = { species: "sdk", message: "outer", innerMessage: "inner", serverMessage: "server", label: "" }
		expect(labelFirst(dto)).toBe("server")
	})

	it("falls back to the inner message when there is no server message (inner-only)", () => {
		const dto: ErrorDTO = { species: "sdk", message: "outer", innerMessage: "inner", label: "" }
		expect(labelFirst(dto)).toBe("inner")
	})

	it("falls back to the outer message when neither server nor inner is present (empty accessors)", () => {
		const dto: ErrorDTO = { species: "plain", message: "outer", label: "" }
		expect(labelFirst(dto)).toBe("outer")
	})
})

describe("asErrorDTO", () => {
	it("passes an already-shaped ErrorDTO through unchanged (same reference)", () => {
		const dto: ErrorDTO = { species: "plain", message: "already a dto", label: "already a dto" }
		expect(asErrorDTO(dto)).toBe(dto)
	})

	it("normalizes a raw Error", () => {
		expect(asErrorDTO(new Error("boom")).message).toBe("boom")
	})

	it("normalizes a random object that is not a DTO", () => {
		expect(asErrorDTO({ foo: 1 }).species).toBe("plain")
	})
})

describe("isDirectoryGoneError", () => {
	it("is the server's not-found, the worker's unreached share and any not-found server code", () => {
		expect(isDirectoryGoneError(plainErrorDTO("Directory not found.", "FolderNotFound"))).toBe(true)
		expect(isDirectoryGoneError(plainErrorDTO("shared directory not found: x", SHARED_DIRECTORY_NOT_FOUND))).toBe(true)
		expect(isDirectoryGoneError({ species: "sdk", kind: "Server", serverCode: "dir_link_not_found", label: "", message: "" })).toBe(
			true
		)
	})

	it("is not a failure a retry may fix", () => {
		expect(isDirectoryGoneError(plainErrorDTO("network down"))).toBe(false)
		expect(isDirectoryGoneError({ species: "sdk", kind: "Server", serverCode: "internal_error", label: "", message: "" })).toBe(false)
		// Another resource's not-found: an auth failure, not a missing directory.
		expect(isDirectoryGoneError(toErrorDTO(live()))).toBe(false)
	})
})

describe("isOwnDirectoryGoneError", () => {
	it("is an unresolved, a deleted or a trashed directory", () => {
		expect(isOwnDirectoryGoneError(plainErrorDTO(`${DIRECTORY_NOT_FOUND_PREFIX}x`))).toBe(true)
		expect(isOwnDirectoryGoneError({ species: "sdk", kind: "FolderNotFound", label: "", message: "" })).toBe(true)
		expect(isOwnDirectoryGoneError({ species: "sdk", kind: "Server", serverCode: "folder_inside_trash", label: "", message: "" })).toBe(
			true
		)
	})

	it("is no other failure, whatever its words", () => {
		expect(isOwnDirectoryGoneError(plainErrorDTO("network down"))).toBe(false)
		expect(isOwnDirectoryGoneError({ species: "sdk", kind: "Server", serverCode: "internal_error", label: "", message: "trash" })).toBe(
			false
		)
	})
})
