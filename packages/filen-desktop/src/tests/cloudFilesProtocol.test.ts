import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { type } from "arktype"
import { describe, expect, it } from "vitest"
import {
	appPathProblem,
	type CloudFilesAdvisoryRequest,
	type CloudFilesOp,
	type CloudFilesRequest,
	commandLabelProblem,
	displayNameProblem,
	iconPathProblem,
	isUserId,
	NETWORK_VALUE_SCHEMA,
	OP_VALUE_SCHEMAS,
	parseHelperLine,
	requestLine
} from "../main/fileProvider/cloudFiles/protocol.ts"

// fixtures/cloudFilesProtocol.v1.jsonl is a verbatim copy of filen-rs's
// filen-cloud-files/tests/fixtures/protocol/v1.jsonl (protocol version 1), the helper's own golden lines: "in" lines are
// requests the helper parses, "out" lines what it writes. Copy it again whenever the helper's protocol changes, and
// update FIXTURE_SHA256 with it.
const FIXTURE = new URL("fixtures/cloudFilesProtocol.v1.jsonl", import.meta.url)

// The helper's own file in the filen-rs submodule, there while the submodule is checked out.
const HELPER_FIXTURE = new URL("../../filen-rs/filen-cloud-files/tests/fixtures/protocol/v1.jsonl", import.meta.url)

// The copy's SHA-256: a copy that changes without it fails, so every new copy is one made on purpose.
const FIXTURE_SHA256 = "803c94123c3c071cdc3825147100213d47a09701b762517db573fffee3367665"

interface GoldenLine {
	case: string
	dir: "in" | "out"
	line: unknown
	expect?: { t?: string; code?: string; id?: number | null }
}

const GOLDEN: GoldenLine[] = readFileSync(FIXTURE, "utf8")
	.split("\n")
	.filter(line => line.length > 0)
	.map(line => JSON.parse(line) as GoldenLine)

const OUT = GOLDEN.filter(line => line.dir === "out")
const IN = GOLDEN.filter(line => line.dir === "in")

// The requests the helper refuses: its own checks, which main's requests never trip.
const REFUSED_CASES = [
	"not JSON",
	"trailing text",
	"not an object",
	"no t",
	"t not a string",
	"no id",
	"id too large",
	"negative id",
	"fractional id",
	"unknown t",
	"unknown field",
	"missing field",
	"duplicate key",
	"lone surrogate",
	"user id with a leading zero",
	"user id zero",
	"user id past u64",
	"user id not digits",
	"deleteHydrated not a bool",
	"empty root",
	"root with a NUL",
	"root of 32768 units",
	"empty dataDir",
	"setAuth not an AuthFile",
	"setAuth disabled",
	"setAuth json not a string",
	"displayName of 256 units",
	"empty displayName",
	"displayName with a control character",
	"displayName with a percent sign",
	"displayName not a string",
	"relative iconPath",
	"iconPath with a comma",
	"iconPath with a percent sign",
	"iconPath not an icon file",
	"iconIndex without an iconPath",
	"iconIndex not an i32",
	"displayName naming a resource string",
	"explorerCommands without appPath",
	"relative appPath",
	"appPath with a quote",
	"appPath with a percent sign",
	"appPath not an exe",
	"empty command label",
	"command label naming a resource string",
	"unknown field in explorerCommands",
	"identify without path",
	"empty identify path",
	"identify path with a NUL",
	"identify unknown field",
	"hold not a bool",
	"abandon without deleteHydrated",
	"abandon unknown field",
	"network without online",
	"network online not a boolean",
	"network unknown field",
	"maxConcurrentFiles without max",
	"maxConcurrentFiles max not a number",
	"maxConcurrentFiles max negative",
	"maxConcurrentFiles max above 2^32 - 1",
	"maxConcurrentFiles unknown field"
]

// The golden registers' display names and icon paths, by whether the helper takes them.
const DISPLAY_NAME_CASES = {
	taken: ["register with a displayName", "register with a displayName and an icon", "register with a displayName of 255 units"],
	refused: [
		"displayName of 256 units",
		"empty displayName",
		"displayName with a control character",
		"displayName with a percent sign",
		"displayName naming a resource string"
	]
}

// The golden registers' explorerCommands, by whether the helper takes their app path and labels.
const APP_PATH_CASES = {
	taken: ["register with explorerCommands", "register with explorerCommands and labels"],
	refused: ["relative appPath", "appPath with a quote", "appPath with a percent sign", "appPath not an exe"]
}

const COMMAND_LABEL_CASES = {
	taken: ["register with explorerCommands and labels"],
	refused: ["empty command label", "command label naming a resource string"]
}

const ICON_PATH_CASES = {
	taken: ["register with a displayName and an icon"],
	refused: ["relative iconPath", "iconPath with a comma", "iconPath with a percent sign", "iconPath not an icon file"]
}

// Which request a golden reply answers, by its case's name.
const REPLY_OPS: Record<string, CloudFilesOp> = {
	"reply register": "register",
	"reply register resumed": "register",
	"reply register keptEarlier": "register",
	"reply register branded": "register",
	"reply register held": "register",
	"reply setAuth": "setAuth",
	"reply setAuth branded": "setAuth",
	"reply clearAuth": "clearAuth",
	"reply unregister": "unregister",
	"reply unregister keptEarlier": "unregister",
	"reply abandon": "abandon",
	"reply abandon nothing to list": "abandon",
	"reply listRoots": "listRoots",
	"reply listRoots keptEarlier": "listRoots",
	"reply listRoots held": "listRoots",
	"reply getState": "getState",
	"reply getState idle": "getState",
	"reply getState held": "getState",
	"reply shutdown": "shutdown",
	"reply identify file": "identify",
	"reply identify dir": "identify",
	"reply identify root": "identify"
}

// The golden network and maxConcurrentFiles replies, whose requests are sent outside the ops' queue.
const ADVISORY_REPLIES = ["reply network", "reply maxConcurrentFiles"]

function lineText(line: unknown): string {
	return typeof line === "string" ? line : JSON.stringify(line)
}

describe("the helper's golden lines", () => {
	it("holds both directions", () => {
		expect(OUT.length).toBeGreaterThan(10)
		expect(IN.length).toBeGreaterThan(10)
	})

	it.each(OUT.map(line => [line.case, line] as const))("parses out line %s", (_name, golden) => {
		const parsed = parseHelperLine(lineText(golden.line))

		expect(parsed.kind).toBe("message")

		if (parsed.kind !== "message") {
			return
		}

		expect(parsed.message.t).toBe((golden.line as { t: string }).t)

		const op = REPLY_OPS[golden.case]

		if (op !== undefined) {
			expect(parsed.message).toMatchObject({ t: "reply", ok: true })
			expect(OP_VALUE_SCHEMAS[op]((parsed.message as { value: unknown }).value)).not.toBeInstanceOf(type.errors)
		}

		if (ADVISORY_REPLIES.includes(golden.case)) {
			expect(parsed.message).toMatchObject({ t: "reply", ok: true })
			expect(NETWORK_VALUE_SCHEMA((parsed.message as { value: unknown }).value)).not.toBeInstanceOf(type.errors)
		}
	})

	it("checks every golden reply value against its op", () => {
		const replies = OUT.filter(line => (line.line as { t: string }).t === "reply" && (line.line as { ok: boolean }).ok)

		expect(replies.map(line => line.case).sort()).toEqual([...Object.keys(REPLY_OPS), ...ADVISORY_REPLIES].sort())
		expect(NETWORK_VALUE_SCHEMA({ online: true })).toBeInstanceOf(type.errors)
	})

	it("refuses a kept report whose id is not 16 lowercase hex digits", () => {
		const unregister = OUT.find(line => line.case === "reply unregister keptEarlier")?.line as {
			value: { keptEarlier: { id: string }[] }
		}

		expect(OP_VALUE_SCHEMAS.unregister(unregister.value)).not.toBeInstanceOf(type.errors)

		for (const id of ["AB", "00000000000000AB", "0000000000000000a"]) {
			expect(OP_VALUE_SCHEMAS.unregister({ ...unregister.value, keptId: id })).toBeInstanceOf(type.errors)
			expect(
				OP_VALUE_SCHEMAS.register({
					state: "registered",
					resumed: false,
					keptEarlier: [{ ...unregister.value.keptEarlier[0], id }]
				})
			).toBeInstanceOf(type.errors)
		}
	})

	it("refuses a reply value of another op", () => {
		const register = OUT.find(line => line.case === "reply register")?.line as { value: unknown }

		expect(OP_VALUE_SCHEMAS.setAuth(register.value)).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.shutdown({ cleared: true })).toBeInstanceOf(type.errors)
	})

	it("refuses a branded value that is not a boolean and a brandingLeft that is not true", () => {
		expect(OP_VALUE_SCHEMAS.register({ state: "serving", resumed: true, branded: "no" })).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.setAuth({ state: "serving", adopted: false, branded: 0 })).toBeInstanceOf(type.errors)

		const all = OUT.find(line => line.case === "unregisterAll brandingLeft")?.line as { roots: object[] }

		expect(parseHelperLine(JSON.stringify(all)).kind).toBe("message")
		expect(parseHelperLine(JSON.stringify({ ...all, roots: [{ ...all.roots[0], brandingLeft: false }] })).kind).toBe("invalid")
	})

	it("checks display names and icon paths as the helper does", () => {
		const register = (name: string) => IN.find(line => line.case === name)?.line as { displayName: string; iconPath: string }

		for (const name of DISPLAY_NAME_CASES.taken) {
			expect(displayNameProblem(register(name).displayName), name).toBeNull()
		}

		for (const name of DISPLAY_NAME_CASES.refused) {
			expect(displayNameProblem(register(name).displayName), name).not.toBeNull()
		}

		for (const name of ICON_PATH_CASES.taken) {
			expect(iconPathProblem(register(name).iconPath), name).toBeNull()
		}

		for (const name of ICON_PATH_CASES.refused) {
			expect(iconPathProblem(register(name).iconPath), name).not.toBeNull()
		}

		expect(displayNameProblem(" Filen")).not.toBeNull()
		expect(displayNameProblem("Fi\u0085len")).not.toBeNull()
		expect(iconPathProblem("\\\\server\\share\\Filen.ico")).not.toBeNull()
		expect(iconPathProblem("\\\\?\\C:\\Filen\\Filen.exe")).not.toBeNull()
		expect(iconPathProblem("C:Filen.exe")).not.toBeNull()
		expect(iconPathProblem("C:\\Filen.ICO")).toBeNull()
		expect(iconPathProblem("C:\\Filen.dll")).toBeNull()
		expect(iconPathProblem("C:\\Filen.ico\\icon")).not.toBeNull()
		expect(iconPathProblem(`C:\\${"a".repeat(1017)}.ico`)).toBeNull()
		expect(iconPathProblem(`C:\\${"a".repeat(1018)}.ico`)).not.toBeNull()
	})

	it("checks File Explorer commands' app paths and labels as the helper does", () => {
		const commands = (name: string) =>
			(IN.find(line => line.case === name)?.line as { explorerCommands: Record<string, string> }).explorerCommands
		const labels = (name: string) =>
			Object.entries(commands(name))
				.filter(([key]) => key !== "appPath")
				.map(([, label]) => label)

		for (const name of APP_PATH_CASES.taken) {
			expect(appPathProblem(commands(name)["appPath"] ?? ""), name).toBeNull()
		}

		for (const name of APP_PATH_CASES.refused) {
			expect(appPathProblem(commands(name)["appPath"] ?? ""), name).not.toBeNull()
		}

		for (const name of COMMAND_LABEL_CASES.taken) {
			expect(labels(name).length, name).toBeGreaterThan(0)

			for (const label of labels(name)) {
				expect(commandLabelProblem(label), name).toBeNull()
			}
		}

		for (const name of COMMAND_LABEL_CASES.refused) {
			expect(labels(name).map(commandLabelProblem), name).not.toContain(null)
		}

		expect(appPathProblem("C:\\Program Files\\Filen\\Filen.EXE")).toBeNull()
		expect(appPathProblem("C:\\Program Files\\Filen\\..\\Filen.exe")).not.toBeNull()
		expect(appPathProblem("C:\\Program Files\\.\\Filen.exe")).not.toBeNull()
		expect(appPathProblem("C:\\Program Files\\Filen/../Filen.exe")).not.toBeNull()
		expect(appPathProblem("C:\\Program Files/Filen\\Filen.exe")).not.toBeNull()
		expect(appPathProblem("C:\\Program Files\\Filen..exe\\x")).not.toBeNull()
		expect(appPathProblem("\\\\server\\share\\Filen.exe")).not.toBeNull()
		expect(appPathProblem("\\\\?\\C:\\Filen\\Filen.exe")).not.toBeNull()
		expect(appPathProblem("C:Filen.exe")).not.toBeNull()
		expect(appPathProblem("C:\\Filen\u0007\\Filen.exe")).not.toBeNull()
		expect(appPathProblem("C:\\Filen, Inc\\Filen.exe")).toBeNull()
		expect(appPathProblem(`C:\\${"a".repeat(1017)}.exe`)).toBeNull()
		expect(appPathProblem(`C:\\${"a".repeat(1018)}.exe`)).not.toBeNull()
		expect(commandLabelProblem("Share & link")).toBeNull()
		expect(commandLabelProblem(" Share")).not.toBeNull()
		expect(commandLabelProblem("100%")).not.toBeNull()
		expect(commandLabelProblem("x".repeat(255))).toBeNull()
		expect(commandLabelProblem("x".repeat(256))).not.toBeNull()
	})

	it("takes `abandoned` and the held flag only where the helper writes them", () => {
		const value = (name: string) => (OUT.find(line => line.case === name)?.line as { value: Record<string, unknown> }).value
		const abandoned = value("reply abandon")
		const nothing = value("reply abandon nothing to list")
		const listed = value("reply listRoots held") as { roots: Record<string, unknown>[] }
		const report = abandoned["abandoned"] as Record<string, unknown>

		expect(OP_VALUE_SCHEMAS.abandon(abandoned)).toEqual(abandoned)
		expect(OP_VALUE_SCHEMAS.unregister(abandoned)).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.abandon({ ...abandoned, abandoned: undefined })).toBeInstanceOf(type.errors)

		const { abandoned: _, ...plain } = abandoned

		expect(OP_VALUE_SCHEMAS.abandon(plain)).not.toBeInstanceOf(type.errors)
		// manifest and pendingOperations are written as null, never left out.
		expect(OP_VALUE_SCHEMAS.abandon({ ...nothing, abandoned: { ...report, manifest: undefined } })).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.abandon({ ...abandoned, abandoned: { ...report, extra: 1 } })).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.abandon({ ...abandoned, abandoned: { ...report, dropped: -1 } })).toBeInstanceOf(type.errors)
		expect(
			OP_VALUE_SCHEMAS.abandon({ ...abandoned, abandoned: { ...report, incomplete: [{ path: "a", from: "b", size: 1, onDisk: 0 }] } })
		).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.listRoots({ roots: [{ ...listed.roots[0], held: false }] })).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.register({ state: "stopping", resumed: false })).toBeInstanceOf(type.errors)
	})

	it("refuses an identified item the helper never writes", () => {
		const value = (name: string) => (OUT.find(line => line.case === name)?.line as { value: Record<string, unknown> }).value
		const file = value("reply identify file")
		const dir = value("reply identify dir")
		const root = value("reply identify root")
		const uuid = "00000000-0000-0000-0000-000000000202"

		expect(OP_VALUE_SCHEMAS.identify(file)).toEqual(file)
		expect(OP_VALUE_SCHEMAS.identify({ ...file, kind: "dir" })).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.identify({ ...dir, stableUuid: uuid })).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.identify({ ...root, parents: [uuid] })).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.identify({ ...dir, kind: "directory" })).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.identify({ ...dir, uuid: "0000000A-0000-0000-0000-000000000202" })).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.identify({ ...dir, parents: ["../x"] })).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.identify({ ...dir, extra: 1 })).toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.identify({ ...dir, parents: Array<string>(4096).fill(uuid) })).not.toBeInstanceOf(type.errors)
		expect(OP_VALUE_SCHEMAS.identify({ ...dir, parents: Array<string>(4097).fill(uuid) })).toBeInstanceOf(type.errors)
	})

	it("lists every request case the helper refuses", () => {
		expect(IN.filter(line => line.expect?.t === undefined).map(line => line.case)).toEqual(REFUSED_CASES)
	})

	it.each(IN.filter(line => line.expect?.t !== undefined).map(line => [line.case, line] as const))(
		"writes in line %s as the helper reads it",
		(_name, golden) => {
			const { t, id, ...fields } = golden.line as { t: string; id: number }
			const request = { t, ...fields } as CloudFilesRequest | CloudFilesAdvisoryRequest

			expect(JSON.parse(requestLine(id, request))).toEqual(golden.line)
			expect(Object.keys(JSON.parse(requestLine(id, request)) as object).slice(0, 2)).toEqual(["t", "id"])
		}
	)
})

describe("parseHelperLine", () => {
	const hello = { t: "hello", protocol: 1, version: "0.1.0", build: 26100 }

	it("takes a hello with or without its version and build", () => {
		expect(parseHelperLine(JSON.stringify(hello)).kind).toBe("message")
		expect(parseHelperLine(JSON.stringify({ t: "hello", protocol: 1, build: null })).kind).toBe("message")
	})

	it("calls a hello of another version a mismatch, whatever else it carries", () => {
		expect(parseHelperLine(JSON.stringify({ ...hello, protocol: 2 }))).toEqual({ kind: "mismatch", protocol: 2 })
		expect(parseHelperLine(JSON.stringify({ t: "hello", protocol: 2, features: [] }))).toEqual({ kind: "mismatch", protocol: 2 })
	})

	it("refuses unknown fields, bad ids, long messages and unknown types", () => {
		expect(parseHelperLine(JSON.stringify({ ...hello, providerVersion: "1", extra: 1 }))).toEqual({ kind: "invalid", t: "hello" })
		expect(parseHelperLine(JSON.stringify({ t: "reply", id: -1, ok: true, value: {} }))).toEqual({ kind: "invalid", t: "reply" })
		expect(parseHelperLine(JSON.stringify({ t: "reply", id: 1.5, ok: true, value: {} })).kind).toBe("invalid")
		expect(parseHelperLine(JSON.stringify({ t: "reply", id: 2 ** 53, ok: true, value: {} })).kind).toBe("invalid")
		expect(
			parseHelperLine(JSON.stringify({ t: "reply", id: 1, ok: false, error: { code: "io", message: "x".repeat(4097) } })).kind
		).toBe("invalid")
		expect(parseHelperLine(JSON.stringify({ t: "frobnicate" }))).toEqual({ kind: "invalid", t: null })
		expect(parseHelperLine("[1]")).toEqual({ kind: "invalid", t: null })
		expect(parseHelperLine("not json")).toEqual({ kind: "invalid", t: null })
	})

	it("bounds a message in characters, as the helper cuts it, not in UTF-16 units", () => {
		const reply = (message: string) => JSON.stringify({ t: "reply", id: 1, ok: false, error: { code: "io", message } })
		const fatal = (message: string) => JSON.stringify({ t: "fatal", code: "elevated", message })

		// 4096 characters outside the Basic Multilingual Plane: 8192 UTF-16 units.
		expect(parseHelperLine(reply("\u{1F600}".repeat(4096))).kind).toBe("message")
		expect(parseHelperLine(fatal(`${"\u{1F600}".repeat(4095)}…`)).kind).toBe("message")
		expect(parseHelperLine(reply("\u{1F600}".repeat(4097))).kind).toBe("invalid")
		expect(parseHelperLine(fatal(`${"x".repeat(4096)}\u{1F600}`)).kind).toBe("invalid")
	})

	it("takes an error code it does not know", () => {
		const parsed = parseHelperLine(JSON.stringify({ t: "reply", id: 3, ok: false, error: { code: "somethingNew", message: "m" } }))

		expect(parsed).toEqual({
			kind: "message",
			message: { t: "reply", id: 3, ok: false, error: { code: "somethingNew", message: "m" } }
		})
	})

	it("refuses a code that is not a camelCase word", () => {
		expect(parseHelperLine(JSON.stringify({ t: "protocolError", code: "Bad Code" })).kind).toBe("invalid")
		expect(parseHelperLine(JSON.stringify({ t: "fatal", code: "", message: "" })).kind).toBe("invalid")
	})

	it("checks user ids as the helper does", () => {
		expect(isUserId("18446744073709551615")).toBe(true)
		expect(isUserId("18446744073709551616")).toBe(false)
		expect(isUserId("042")).toBe(false)
		expect(isUserId("0")).toBe(false)
		expect(parseHelperLine(JSON.stringify({ t: "authRevoked", userId: "042" })).kind).toBe("invalid")
	})
})

describe("the golden lines' copy", () => {
	it("is the copy FIXTURE_SHA256 names", () => {
		expect(createHash("sha256").update(readFileSync(FIXTURE)).digest("hex")).toBe(FIXTURE_SHA256)
	})

	// Skipped, and so reported, where the submodule is not checked out (CI's desktop jobs check it out only to build).
	it.skipIf(!existsSync(HELPER_FIXTURE))("is byte for byte the helper's own in the filen-rs submodule", () => {
		expect(readFileSync(FIXTURE).equals(readFileSync(HELPER_FIXTURE))).toBe(true)
	})
})
