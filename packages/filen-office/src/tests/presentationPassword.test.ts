import { readFileSync } from "node:fs"
import { unzipSync, zipSync } from "fflate"
import { MessageChannel } from "node:worker_threads"
import { describe, expect, it } from "vitest"
import { savePortReader, type SavePortEnd } from "@filen/shared/savePort"
import { unlockOdfPackage } from "../core/odf/crypto"
import { isSealedOdfPackage, odfPasswordState } from "../core/odf/index"
import { bytesSource, type Slicing } from "../core/opc/index"
import type { Deck } from "../core/presentation/model"
import { isSealedOfficeFile } from "../core/encryption/index"
import { SERVICES, type CallContext, type EngineSession, type OpenRequest, type Task } from "../dom/presentation/engine"
import { openOdpCapability } from "../dom/presentation/engine/open/odp"
import { openPptxCapability, pptxParts } from "../dom/presentation/engine/open/pptx"
import { macroCapability } from "../dom/presentation/engine/macro"
import { setDeckPassword } from "../dom/presentation/engine/password"
import { SAVE_DEPENDENCIES } from "../dom/presentation/engine/save"
import { mediaServing } from "../dom/presentation/media"
import type { PresentationEvent, SaveResult } from "../dom/presentation/protocol"
import { commitSavedSession, rebasableSource, saveSession, type HeldSeal, type SaveDependencies } from "../dom/presentation/save"
import { ENCRYPTED_ODP, ENCRYPTED_ODP_PASSWORD, minimalPptx } from "./fixtures/presentation/protected"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { budget } from "./timing"
import { withZeroFilledEntry } from "./zeroFilledEntry"

// Password-encrypted ODP decks open through their password and save sealed again; Encrypt with Password sets,
// changes or removes the password a pptx or ODP deck is saved under, the next save writing it even with no edit.

type Format = "pptx" | "odp"

function request(format: Format, bytes: Uint8Array, password?: string): OpenRequest {
	return {
		source: rebasableSource(bytesSource(bytes)),
		sourceKind: "bytes",
		options: { format, fileName: `deck.${format}` },
		...(password === undefined ? {} : { password })
	}
}

function opener(format: Format) {
	return format === "odp" ? openOdpCapability : openPptxCapability
}

async function upload(port: InstanceType<typeof MessageChannel>["port1"]): Promise<Uint8Array | undefined> {
	const reader = savePortReader(port as unknown as SavePortEnd)
	const parts: Uint8Array[] = []

	try {
		for (let chunk = await reader.read(); chunk !== undefined; chunk = await reader.read()) parts.push(chunk)
	} catch {
		return undefined
	}

	reader.settled(true)

	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
	let at = 0

	for (const part of parts) {
		out.set(part, at)
		at += part.length
	}

	return out
}

async function session(format: Format, bytes: Uint8Array, password?: string) {
	const outcome = await opener(format).open(request(format, bytes, password))

	if (outcome.kind !== "opened") throw new Error(`open: ${outcome.kind}`)

	const events: PresentationEvent[] = []
	const closers: (() => void)[] = []
	const tasks: Task[] = []
	const engine: EngineSession = {
		s: 1,
		deck: outcome.deck,
		package: outcome.package,
		options: { format, fileName: `deck.${format}` },
		services: SERVICES,
		rangeSource: undefined,
		schedule: (_lane, task) => {
			tasks.push(task)
		},
		emit: event => {
			events.push(event)
		},
		onClose: listener => {
			closers.push(listener)
		}
	}
	const context: CallContext = {
		session: engine,
		signal: { aborted: false, onAbort: () => undefined },
		lane: "background",
		slicing: { pause: () => Promise.resolve(), sliceMs: 8, now: () => Date.now() }
	}

	return {
		session: engine,
		context,
		events,
		async runTasks() {
			for (const task of tasks.splice(0)) await task(context.slicing, context.signal)
		},
		async save(
			dependencies: SaveDependencies = SAVE_DEPENDENCIES
		): Promise<{ readonly result: SaveResult; readonly file: Uint8Array | undefined }> {
			const { port1, port2 } = new MessageChannel()
			const uploading = upload(port2)
			const result = await saveSession(context, { reason: "user", port: port1 as unknown as SavePortEnd }, dependencies)

			return { result, file: await uploading }
		},
		commit(saved: { readonly result: SaveResult; readonly file: Uint8Array | undefined }) {
			if (saved.result.kind !== "written" || saved.file === undefined) throw new Error("nothing to commit")

			return commitSavedSession(
				context,
				{
					file: { uuid: "saved", name: `deck.${format}` },
					port: { postMessage: () => undefined, close: () => undefined },
					size: saved.file.length,
					revision: saved.result.revision
				},
				SAVE_DEPENDENCIES
			)
		},
		close() {
			for (const closer of closers) closer()

			outcome.package.release?.()
		}
	}
}

// A plain deck: a one-slide pptx, or the ODP fixture's own package.
async function plainBytes(format: Format): Promise<Uint8Array> {
	if (format === "pptx") return minimalPptx("Plain")

	const unlocked = await unlockOdfPackage(bytesSource(new Uint8Array(readFileSync(ENCRYPTED_ODP))), ENCRYPTED_ODP_PASSWORD)

	if (!unlocked.ok) throw new Error(unlocked.reason)

	return unlocked.bytes
}

describe("password-protected ODP decks", () => {
	const encrypted = new Uint8Array(readFileSync(ENCRYPTED_ODP))

	it("asks for the password, asks again for a wrong one, and opens with the right one", async () => {
		expect(await openOdpCapability.open(request("odp", encrypted))).toEqual({ kind: "needsPassword" })
		expect(await openOdpCapability.open(request("odp", encrypted, "wrong"))).toEqual({ kind: "needsPassword" })

		const opened = await openOdpCapability.open(request("odp", encrypted, ENCRYPTED_ODP_PASSWORD))

		if (opened.kind !== "opened") throw new Error(opened.kind)

		expect(opened.deck.protection.encrypted).toEqual({ scheme: "odf" })
		expect(opened.deck.slides).toHaveLength(1)
		opened.package.release?.()
	})

	it("hands a flat deck's package over for its macros, with the Basic its office:scripts embeds", async () => {
		const flat = new TextEncoder().encode(
			'<?xml version="1.0" encoding="UTF-8"?>\n<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
				'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0" ' +
				'xmlns:ooo="http://openoffice.org/2004/office" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.presentation">' +
				'<office:scripts><office:script script:language="ooo:Basic"><ooo:libraries><ooo:library-embedded ooo:name="Standard">' +
				'<ooo:module ooo:name="Module1"><ooo:source-code>Sub Main\nEnd Sub\n</ooo:source-code></ooo:module>' +
				"</ooo:library-embedded></ooo:libraries></office:script></office:scripts>" +
				'<office:body><office:presentation><draw:page draw:name="One"/></office:presentation></office:body></office:document>'
		)
		const h = await session("odp", flat)
		const own = await macroCapability.macroPackage(h.context)

		expect(own).not.toBeNull()
		expect(Object.keys(unzipSync(own?.bytes ?? new Uint8Array(0)))).toEqual(
			expect.arrayContaining(["Basic/script-lc.xml", "Basic/Standard/script-lb.xml", "Basic/Standard/Module1.xml"])
		)
		h.close()
	})

	it("hands the decrypted package over for its macros, and nothing for a plain deck", async () => {
		const h = await session("odp", encrypted, ENCRYPTED_ODP_PASSWORD)
		const own = await macroCapability.macroPackage(h.context)

		expect(own).not.toBeNull()
		expect(own?.bytes).toEqual(await plainBytes("odp"))
		h.close()

		const plain = await session("odp", await plainBytes("odp"))

		expect(await macroCapability.macroPackage(plain.context)).toBeNull()
		plain.close()
	})

	it("keeps the deck sealed under its password when it saves", async () => {
		const h = await session("odp", encrypted, ENCRYPTED_ODP_PASSWORD)

		expect(await setDeckPassword(h.context, ENCRYPTED_ODP_PASSWORD)).toEqual({ ok: true, encrypted: true })

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")
		expect(await isSealedOdfPackage(saved.file!)).toBe(true)
		expect(await unlockOdfPackage(bytesSource(saved.file!), ENCRYPTED_ODP_PASSWORD)).toMatchObject({ ok: true })
		expect(await h.commit(saved)).toEqual({ dirty: false })
		h.close()
	})
})

describe("Encrypt with Password", () => {
	it.each(["pptx", "odp"] as const)("sets, changes and removes the password of a %s deck", { timeout: 60_000 }, async format => {
		const bytes = await plainBytes(format)
		const sealedAs = async (file: Uint8Array): Promise<boolean> =>
			format === "pptx" ? isSealedOfficeFile(file) : isSealedOdfPackage(file)
		const h = await session(format, bytes)

		// Removing a password the deck never had changes nothing.
		expect(await setDeckPassword(h.context, null)).toEqual({ ok: true, encrypted: false })
		expect(h.events).toHaveLength(0)
		expect(await h.save()).toMatchObject({ result: { kind: "unchanged" } })

		// Set: the deck reads dirty, and the next save (no edit) is sealed under the password.
		expect(await setDeckPassword(h.context, "first")).toEqual({ ok: true, encrypted: true })
		expect(h.events.at(-1)).toMatchObject({ type: "changed", dirty: true, info: { protection: { encrypted: true } } })

		const first = await h.save()

		expect(first.result.kind).toBe("written")
		expect(await sealedAs(first.file!)).toBe(true)
		expect(await opener(format).open(request(format, first.file!))).toEqual({ kind: "needsPassword" })

		const reopened = await opener(format).open(request(format, first.file!, "first"))

		expect(reopened.kind).toBe("opened")

		if (reopened.kind === "opened") reopened.package.release?.()

		expect(await h.commit(first)).toEqual({ dirty: false })
		// Saved: nothing more to write.
		expect(await h.save()).toMatchObject({ result: { kind: "unchanged" } })

		// Changed: the old password no longer opens it.
		await setDeckPassword(h.context, "second")

		const second = await h.save()

		expect(await sealedAs(second.file!)).toBe(true)
		expect(await opener(format).open(request(format, second.file!, "first"))).toEqual({ kind: "needsPassword" })
		expect((await opener(format).open(request(format, second.file!, "second"))).kind).toBe("opened")
		await h.commit(second)

		// Removed: the next save is the plain package.
		expect(await setDeckPassword(h.context, null)).toEqual({ ok: true, encrypted: false })
		expect(h.session.deck.protection.encrypted).toBeUndefined()

		const removed = await h.save()

		expect(await sealedAs(removed.file!)).toBe(false)

		if (format === "odp") expect(await odfPasswordState(bytesSource(removed.file!))).toBe("plain")

		expect((await opener(format).open(request(format, removed.file!))).kind).toBe("opened")
		expect(await h.commit(removed)).toEqual({ dirty: false })
		h.close()
	})

	it("refuses an empty password", async () => {
		const h = await session("pptx", minimalPptx("Plain"))

		expect(await setDeckPassword(h.context, "")).toEqual({ ok: false, refusal: "protectionInvalid" })
		h.close()
	})
})

describe("a save meeting a password change", () => {
	it.each(["pptx", "odp"] as const)("seals a %s deck as it was protected when the save began", { timeout: 60_000 }, async format => {
		const h = await session(format, await plainBytes(format))
		// Sealed only once `changed` resolves: the password changes between the save's turn and its seal.
		let changed = Promise.withResolvers<void>()
		const saver = SAVE_DEPENDENCIES.savers[format]!
		const hold = saver.seal!
		const late: SaveDependencies = {
			...SAVE_DEPENDENCIES,
			savers: {
				...SAVE_DEPENDENCIES.savers,
				[format]: {
					...saver,
					seal: (deck: Deck): HeldSeal => {
						const held = hold(deck)

						return {
							seal: async (zip: Uint8Array, slicing: Slicing) => {
								await changed.promise

								return held.seal(zip, slicing)
							},
							end: held.end
						}
					}
				}
			}
		}
		const sealed = async (file: Uint8Array): Promise<boolean> =>
			format === "pptx" ? isSealedOfficeFile(file) : isSealedOdfPackage(file)
		const opensWith = async (file: Uint8Array, password: string): Promise<boolean> =>
			(await sealed(file)) && (await opener(format).open(request(format, file, password))).kind === "opened"

		await setDeckPassword(h.context, "first")

		// Removed while the save writes: that save is still sealed under the password it began with.
		const removing = h.save(late)

		expect(await setDeckPassword(h.context, null)).toEqual({ ok: true, encrypted: false })
		changed.resolve()

		const first = await removing

		expect(first.result.kind).toBe("written")
		expect(await opensWith(first.file!, "first")).toBe(true)
		// The removal is not in the file yet: the deck stays dirty, and the next save writes it.
		expect(await h.commit(first)).toEqual({ dirty: true })

		const plain = await h.save()

		expect(await sealed(plain.file!)).toBe(false)
		expect((await opener(format).open(request(format, plain.file!))).kind).toBe("opened")
		expect(await h.commit(plain)).toEqual({ dirty: false })

		await setDeckPassword(h.context, "second")

		// Changed while the save writes: sealed under the password it began with, whose key outlives the change.
		changed = Promise.withResolvers<void>()

		const changing = h.save(late)

		await setDeckPassword(h.context, "third")
		changed.resolve()

		const second = await changing

		expect(second.result.kind).toBe("written")
		expect(await opensWith(second.file!, "second")).toBe(true)
		expect(await h.commit(second)).toEqual({ dirty: true })

		const third = await h.save()

		expect(await opensWith(third.file!, "third")).toBe(true)
		expect(await h.commit(third)).toEqual({ dirty: false })
		h.close()
	})
})

describe("media of a password-protected deck", () => {
	// Bytes an ISO BMFF sniff recognises (ftyp first), then noise.
	function mp4(size: number): Uint8Array {
		const bytes = new Uint8Array(size)
		let state = 1

		for (let k = 0; k < size; k++) {
			state = (state * 1_103_515_245 + 12_345) >>> 0
			bytes[k] = state >>> 24
		}

		bytes.set(
			[0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31],
			0
		)

		return bytes
	}

	// One slide playing the video, its entry stored or deflated.
	function videoDeck(video: Uint8Array, stored: boolean): Uint8Array {
		const pic =
			'<p:pic><p:nvPicPr><p:cNvPr id="4" name="Video 4"/><p:cNvPicPr/><p:nvPr><a:videoFile r:link="rId10"/>' +
			'<p:extLst><p:ext uri="{DAA4B4D4-6D71-4841-9C94-3DE7FCFB9230}"><p14:media xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" r:embed="rId11"/></p:ext></p:extLst></p:nvPr></p:nvPicPr>' +
			'<p:blipFill/><p:spPr><a:xfrm><a:off x="100" y="100"/><a:ext cx="4000" cy="3000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'

		const deck = buildPptx({
			slides: [
				{
					shapes: sp(2, "Title 1", 'type="title"', "", body(para("Media"))) + pic,
					rels: [
						["rId10", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/video", "../media/media1.mp4"],
						["rId11", "http://schemas.microsoft.com/office/2007/relationships/media", "../media/media1.mp4"]
					]
				}
			],
			parts: { "ppt/media/media1.mp4": { data: video, type: "video/mp4" } }
		})

		if (!stored) return deck

		return zipSync(
			Object.fromEntries(
				Object.entries(unzipSync(deck)).map(([name, data]) => [name, [data, { level: name.endsWith(".mp4") ? 0 : 6 }] as const])
			)
		)
	}

	it.each(["pptx", "odp"] as const)(
		"saves and opens a %s deck that inflates past the default zip limits, with an edit and without",
		{ timeout: budget(120_000) },
		async format => {
			const large =
				format === "pptx"
					? await withZeroFilledEntry(videoDeck(mp4(64), false), "ppt/media/media1.mp4", 516)
					: await withZeroFilledEntry(await plainBytes("odp"), "Media/media1.mp4", 516)
			const d = await driveSession(large, format)

			await setDeckPassword(d.context, "pw")

			const unedited = await d.save()

			expect(unedited.result.kind).toBe("written")
			expect(await opener(format).open(request(format, unedited.bytes!))).toEqual({ kind: "needsPassword" })

			const slide = d.session.deck.slides[0]!

			expect((await d.command({ family: "slide", kind: "hide", slides: [slide], hidden: true })).ok).toBe(true)

			const edited = await d.save()

			expect(edited.result.kind).toBe("written")

			const reopened = await opener(format).open(request(format, edited.bytes!, "pw"))

			if (reopened.kind !== "opened") throw new Error(JSON.stringify(reopened))

			expect(reopened.deck.slides).toHaveLength(1)
			reopened.package.release?.()
		}
	)

	// The deck sealed under `password`, opened again from its sealed file (not rebased onto a save of its own).
	async function sealedSession(video: Uint8Array, stored: boolean) {
		const plain = await session("pptx", videoDeck(video, stored))

		await setDeckPassword(plain.context, "pw")

		const sealed = await plain.save()

		plain.close()

		const h = await session("pptx", sealed.file!, "pw")
		const ref = h.session.deck.slides[0]!

		await pptxParts(h.session.deck)!.slide(ref)

		return h
	}

	async function served(h: Awaited<ReturnType<typeof sealedSession>>): Promise<(start: number, end: number) => Promise<Uint8Array>> {
		let serving = await mediaServing(h.session, "/ppt/media/media1.mp4")

		if (serving.kind === "refused" && serving.reason === "preparing") {
			await h.runTasks()
			serving = await mediaServing(h.session, "/ppt/media/media1.mp4")
		}

		if (serving.kind !== "ready") throw new Error(serving.reason)

		return (start, end) => serving.read(start, end, h.context.signal)
	}

	it.each([
		["a stored", false],
		["a deflated", true]
	] as const)("plays %s video from the decrypted package", { timeout: 60_000 }, async (_, compressible) => {
		const video = mp4(compressible ? 2_000_000 : 200_000)

		if (compressible) video.fill(7, 100_000, 1_900_000)

		const h = await sealedSession(video, !compressible)

		expect(h.session.package.archive?.get("ppt/media/media1.mp4")?.method).toBe(compressible ? 8 : 0)

		const read = await served(h)

		expect(await read(1000, 50_000)).toEqual(video.subarray(1000, 50_000))
		expect(await read(video.length - 10, video.length)).toEqual(video.subarray(video.length - 10))
		h.close()
	})
})
