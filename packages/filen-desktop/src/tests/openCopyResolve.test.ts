import type { AnyNormalDir, Dir, File, JsClient, NormalDirsAndFiles } from "@filen/sdk-rs"
import { isNetworkClassErrorKind } from "@filen/shared/offlineRules"
import { ubrnOf, wasmOf } from "@filen/shared/sdkShapes"
import { parseEnvelope, stringifyEnvelope } from "@filen/shared/session"
import { describe, expect, test, vi } from "vitest"
import { freeCopyName, type OpenResolveClient, resolveOpenCopy } from "../native/openCopyResolve.ts"
import { classifyTransfer } from "../native/transferErrors.ts"
import { opResult } from "../shared/nativeProtocol.ts"
import { fakeSdk, sdkError } from "./nativeFakes.ts"
import { napiDir, napiFile, REMOTE_ROOT } from "./offlineFakes.ts"

const STABLE = "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a"
const OPENED = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
const NEWER = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"
const PARENT = "3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f"
const MOVED_TO = "4d5e6f7a-8b9c-4d0e-9f2a-3b4c5d6e7f8a"

function trashed<T extends File | Dir>(item: T): T {
	return { ...item, parent: { tag: "Trash", inner: [PARENT] } }
}

function client(head: File | undefined, dirs: Record<string, Dir | undefined> = {}, listing?: NormalDirsAndFiles) {
	return {
		root: vi.fn(() => ({ uuid: REMOTE_ROOT })),
		getFileByStableUuidOptional: vi.fn<JsClient["getFileByStableUuidOptional"]>(() => Promise.resolve(head)),
		getDirOptional: vi.fn<JsClient["getDirOptional"]>(uuid => Promise.resolve(dirs[uuid])),
		listDir: vi.fn<JsClient["listDir"]>(() => Promise.resolve(listing ?? { dirs: [], files: [] }))
	} satisfies OpenResolveClient
}

const ARGS = { stableUuid: STABLE, openedUuid: OPENED }

describe("resolveOpenCopy", () => {
	test("the same head uuid is same, with its current name and parent", async () => {
		const sdk = client(napiFile(OPENED, { parent: PARENT, name: "a.txt", stableUuid: STABLE, size: 42 }), { [PARENT]: napiDir(PARENT) })
		const result = await resolveOpenCopy(sdk, ARGS)

		expect(sdk.getFileByStableUuidOptional).toHaveBeenCalledWith(STABLE)
		expect(sdk.getDirOptional).toHaveBeenCalledTimes(1)
		expect(result).toMatchObject({ verdict: "same", uuid: OPENED, name: "a.txt", size: 42, modified: 2, parent: { uuid: PARENT } })
	})

	test("a head dated before 1970 keeps its signed time; one past what a number holds exactly is cut to that", async () => {
		const cases: [bigint, number][] = [
			[-315_622_800_000n, -315_622_800_000],
			[2n ** 63n - 1n, Number.MAX_SAFE_INTEGER],
			[-(2n ** 63n), Number.MIN_SAFE_INTEGER]
		]

		for (const [modified, expected] of cases) {
			const head = napiFile(OPENED, { stableUuid: STABLE })

			if (head.meta.tag !== "Decoded") {
				throw new Error("expected decoded metadata")
			}

			const dated: File = { ...head, meta: { tag: "Decoded", inner: [{ ...head.meta.inner[0], modified }] } }

			expect(await resolveOpenCopy(client(dated), ARGS)).toMatchObject({ verdict: "same", modified: expected })
		}
	})

	test("a head whose size is past what the protocol counts is still an answer main takes", async () => {
		const head: File = { ...napiFile(OPENED, { stableUuid: STABLE }), size: 2n ** 60n }
		const result = await resolveOpenCopy(client(head), ARGS)

		expect(result).toMatchObject({ verdict: "same", size: 0 })
		expect(opResult("transfersOpenResolve").allows(result)).toBe(true)
	})

	test("a renamed or moved head is same under its new name and parent", async () => {
		const sdk = client(napiFile(OPENED, { parent: MOVED_TO, name: "renamed.txt", stableUuid: STABLE }), {
			[MOVED_TO]: napiDir(MOVED_TO, { parent: PARENT })
		})
		const result = await resolveOpenCopy(sdk, ARGS)

		expect(sdk.getDirOptional).toHaveBeenCalledWith(MOVED_TO)
		expect(result).toMatchObject({ verdict: "same", uuid: OPENED, name: "renamed.txt", parent: { uuid: MOVED_TO } })
	})

	test("a head with another uuid is newer", async () => {
		const sdk = client(napiFile(NEWER, { parent: PARENT, name: "a.txt", stableUuid: STABLE }), { [PARENT]: napiDir(PARENT) })

		expect(await resolveOpenCopy(sdk, ARGS)).toMatchObject({ verdict: "newer", uuid: NEWER, name: "a.txt", parent: { uuid: PARENT } })
	})

	// A gone head carries no parent to look up: it is fileGone whether or not its directory went too.
	test("an undefined or trashed head is fileGone; with its parent gone or trashed too, parentGone", async () => {
		for (const head of [undefined, trashed(napiFile(OPENED, { parent: PARENT, stableUuid: STABLE }))]) {
			for (const dirs of [{}, { [PARENT]: napiDir(PARENT) }, { [PARENT]: trashed(napiDir(PARENT)) }]) {
				const sdk = client(head, dirs)

				expect(await resolveOpenCopy(sdk, ARGS)).toEqual({ verdict: "fileGone" })
				expect(sdk.getDirOptional).not.toHaveBeenCalled()
			}
		}
	})

	test("a live head in a trashed directory is parentGone", async () => {
		const head = napiFile(OPENED, { parent: PARENT, stableUuid: STABLE })

		expect(await resolveOpenCopy(client(head, { [PARENT]: trashed(napiDir(PARENT)) }), ARGS)).toEqual({ verdict: "parentGone" })
		expect(await resolveOpenCopy(client(head, {}), ARGS)).toEqual({ verdict: "parentGone" })
	})

	test("a parent that is the account root is sent as Root, any other as Dir", async () => {
		const atRoot = client(napiFile(OPENED, { parent: REMOTE_ROOT, stableUuid: STABLE }))
		const rooted = await resolveOpenCopy(atRoot, ARGS)

		expect(atRoot.getDirOptional).not.toHaveBeenCalled()
		expect(rooted).toMatchObject({ verdict: "same", parent: { uuid: REMOTE_ROOT, ref: { variant: "AnyNormalDir.Root" } } })

		if (!("parent" in rooted)) {
			throw new Error("expected a parent")
		}

		expect(parseEnvelope(rooted.parent.ref.value)).toEqual({ uuid: REMOTE_ROOT })

		const parent = napiDir(PARENT, { name: "docs" })
		const inDir = await resolveOpenCopy(client(napiFile(OPENED, { parent: PARENT, stableUuid: STABLE }), { [PARENT]: parent }), ARGS)

		if (!("parent" in inDir)) {
			throw new Error("expected a parent")
		}

		expect(inDir.parent.ref.variant).toBe("AnyNormalDir.Dir")
		// The ref is what the host's upload takes back: the same Dir.
		expect(ubrnOf("AnyNormalDir.Dir", parseEnvelope(inDir.parent.ref.value))).toEqual({ tag: "Dir", inner: [parent] })
	})
})

describe("freeCopyName", () => {
	function listed(names: string[], undecryptable = 0): NormalDirsAndFiles {
		return {
			dirs: [napiDir("d-0", { name: "A (edited copy).TXT" })],
			files: [
				...names.map((name, index) => napiFile(`f-${String(index)}`, { name })),
				...Array.from({ length: undecryptable }, (_, index) => napiFile(`u-${String(index)}`, { undecryptable: true }))
			]
		}
	}

	test("free names skip taken and use a random suffix beside undecryptable entries", async () => {
		const parent = napiDir(PARENT)
		const ref = { variant: "AnyNormalDir.Dir" as const, value: stringifyEnvelope(wasmOf("Dir", parent)) }
		const random = () => "r4nd"

		const readable = client(undefined, {}, listed(["a.txt", "a (1).txt"]))

		expect(await freeCopyName(readable, { parent: ref, name: "a.txt", style: "editedCopy" }, random)).toEqual({
			name: "a (edited copy 2).txt"
		})
		expect(await freeCopyName(readable, { parent: ref, name: "a.txt", style: "keepBoth" }, random)).toEqual({ name: "a (2).txt" })
		expect(readable.listDir).toHaveBeenCalledTimes(2)
		expect(readable.listDir.mock.calls[0]?.[0]).toEqual({ tag: "Dir", inner: [parent] } satisfies AnyNormalDir)

		const unreadable = client(undefined, {}, listed(["a.txt"], 1))

		expect(await freeCopyName(unreadable, { parent: ref, name: "a.txt", style: "editedCopy" }, random)).toEqual({
			name: "a (edited copy r4nd).txt"
		})
		expect(await freeCopyName(unreadable, { parent: ref, name: "a.txt", style: "keepBoth" }, random)).toEqual({ name: "a (r4nd).txt" })

		// The account root is listed as the client's own root.
		const atRoot = client(undefined, {}, listed([]))

		expect(
			await freeCopyName(
				atRoot,
				{ parent: { variant: "AnyNormalDir.Root", value: stringifyEnvelope({ uuid: "x" }) }, name: "a.txt", style: "keepBoth" },
				random
			)
		).toEqual({ name: "a.txt" })
		expect(atRoot.listDir.mock.calls[0]?.[0]).toEqual({ tag: "Root", inner: [{ uuid: REMOTE_ROOT }] })
	})
})

test("a network failure rejects with a network-class kind", async () => {
	const failing = client(undefined)

	failing.getFileByStableUuidOptional.mockRejectedValue(sdkError(fakeSdk.ErrorKind.Reqwest, "connection refused"))

	const error: unknown = await resolveOpenCopy(failing, ARGS).then(
		() => null,
		(caught: unknown) => caught
	)
	const failure = classifyTransfer(fakeSdk, error)

	expect(isNetworkClassErrorKind(failure.kind)).toBe(true)

	const listing = client(undefined)

	listing.listDir.mockRejectedValue(sdkError(fakeSdk.ErrorKind.Reqwest, "connection refused"))

	const listError: unknown = await freeCopyName(
		listing,
		{ parent: { variant: "AnyNormalDir.Root", value: stringifyEnvelope({ uuid: REMOTE_ROOT }) }, name: "a.txt", style: "keepBoth" },
		() => "r"
	).then(
		() => null,
		(caught: unknown) => caught
	)

	expect(isNetworkClassErrorKind(classifyTransfer(fakeSdk, listError).kind)).toBe(true)
})
