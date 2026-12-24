import { describe, expect, it, vi } from "vitest"
import { PDF_DESKTOP_MEMORY } from "@filen/office/core/pdfedit"
import { PageViewport } from "@filen/office/react/pdfedit"

vi.mock("@/lib/keymap/kbd.logic", () => ({ isMacPlatform: () => false }))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }))

const { changedSpan, displayToSurface, displayTransform, surfaceToDisplay } = await import("@/features/pdf/textEdit/textEdit.logic")
const { signsInOneVersion, signWithCertificate } = await import("@/features/pdf/signing/signDocument")

type SigningDeps = import("@/features/pdf/signing/signDocument").PdfSigningDeps
type PdfSigningRequest = import("@/features/pdf/signing/signDocument").PdfSigningRequest

describe("what a text edit replaces", () => {
	it("is the changed word alone, its neighbours kept", () => {
		const before = "Hello brave new world"

		expect(changedSpan(before, "Hello bold new world")).toEqual({ start: 6, end: 11, text: "bold" })
		expect(changedSpan(before, "Hello braver new world")).toEqual({ start: 6, end: 11, text: "braver" })
		expect(changedSpan(before, "Hello brave new worlds")).toEqual({ start: 16, end: 21, text: "worlds" })
		expect(changedSpan(before, "Jello brave new world")).toEqual({ start: 0, end: 5, text: "Jello" })
		expect(changedSpan(before, before)).toBeNull()
	})

	it("spans several words when several changed, and deletes", () => {
		expect(changedSpan("one two three four", "one 2 3 four")).toEqual({ start: 4, end: 13, text: "2 3" })
		expect(changedSpan("Hello brave new world", "Hello new world")).toEqual({ start: 6, end: 12, text: "" })
	})

	it("anchors text inserted between words on the next word, or the last at the end", () => {
		expect(changedSpan("Hello world", "Hello big world")).toEqual({ start: 6, end: 11, text: "big world" })
		expect(changedSpan("Hello world", "Hello world again")).toEqual({ start: 6, end: 11, text: "world again" })
	})
})

describe("page surface and display space", () => {
	const viewport = (rotation: 0 | 90 | 180 | 270) => new PageViewport({ viewBox: [0, 0, 600, 800], scale: 2, rotation })

	it("maps a click to the engine's display space and back, at any view rotation", () => {
		for (const rotation of [0, 90, 180, 270] as const) {
			const geometry = viewport(rotation)
			const [x, y] = displayToSurface(geometry, 100, 50)
			const [dx, dy] = surfaceToDisplay(geometry, x, y)

			expect(dx).toBeCloseTo(100)
			expect(dy).toBeCloseTo(50)
		}

		expect(displayToSurface(viewport(0), 100, 50)).toEqual([200, 100])
	})

	it("lays content drawn at display × scale onto the page box", () => {
		expect(displayTransform(viewport(0))).toBe("matrix(1, 0, 0, 1, 0, 0)")

		const turned = displayTransform(viewport(90))
		const [a, b, c, d, e, f] = (/matrix\((.*)\)/.exec(turned)?.[1] ?? "").split(", ").map(Number)
		// Display (100, 50) drawn at scale 2 lands where displayToSurface puts it.
		const [x, y] = displayToSurface(viewport(90), 100, 50)

		expect((a ?? 0) * 200 + (c ?? 0) * 100 + (e ?? 0)).toBeCloseTo(x)
		expect((b ?? 0) * 200 + (d ?? 0) * 100 + (f ?? 0)).toBeCloseTo(y)
	})
})

describe("signing with a certificate", () => {
	const MIB = 1024 * 1024

	it("keeps unsaved changes and the signature in one version when they fit together", () => {
		expect(signsInOneVersion(false, false, 300 * MIB, PDF_DESKTOP_MEMORY)).toBe(true)
		expect(signsInOneVersion(true, true, 300 * MIB, PDF_DESKTOP_MEMORY)).toBe(true)
		expect(signsInOneVersion(true, false, 10 * MIB, PDF_DESKTOP_MEMORY)).toBe(true)
		expect(signsInOneVersion(true, false, 120 * MIB, PDF_DESKTOP_MEMORY)).toBe(false)
	})

	// `saves`: how each save ends, true and false for saved and failed.
	function harness(options: {
		dirty: boolean
		size: number
		saves: (boolean | "cancelled")[]
		protecting?: boolean
		redacting?: boolean
		behind?: boolean
		reopens?: boolean
	}) {
		const calls: string[] = []
		const signer = {
			unlock: vi.fn(),
			sign: vi.fn(),
			terminate: vi.fn(() => {
				calls.push("terminate")
			})
		}
		const session = {
			getSnapshot: () => ({
				state: {
					dirty: options.dirty,
					fileBehind: options.behind === true,
					signatures: { fields: [] },
					security: { pending: options.protecting === true ? "protect" : null },
					redacting: options.redacting === true
				}
			}),
			dispatch: vi.fn((command: string, _args: unknown) => {
				calls.push(command)

				return Promise.resolve({})
			}),
			discardSignature: vi.fn(() => {
				calls.push("discard")

				return Promise.resolve({})
			})
		}
		const deps: SigningDeps = {
			session: read => read(session as never),
			fileSize: () => options.size,
			memory: PDF_DESKTOP_MEMORY,
			save: job => {
				calls.push(job === null ? "save" : "signedSave")

				const outcome = options.saves.shift() ?? false

				return Promise.resolve(outcome === "cancelled" ? outcome : outcome ? "saved" : "failed")
			},
			job: (jobSigner, digest) => ({
				signer: jobSigner,
				digest,
				hints: () => Promise.resolve([])
			}),
			reopen: () => {
				calls.push("reopen")

				return Promise.resolve(options.reopens !== false)
			},
			onSaveChangesFirst: () => calls.push("notice"),
			onFailed: error => calls.push(`failed ${error instanceof Error ? error.message : ""}`)
		}
		const request: PdfSigningRequest = {
			signer,
			summary: { digest: "SHA-256", capacity: 4000 } as unknown as PdfSigningRequest["summary"],
			field: {
				placement: { kind: "rect" as const, page: 0, rect: [0, 0, 100, 40] },
				visual: null,
				lines: [],
				name: null,
				reason: null,
				location: null,
				certify: null
			}
		}

		return { calls, deps, request, session }
	}

	it("places, signs as the save's last step and terminates the signer", async () => {
		const { calls, deps, request, session } = harness({ dirty: true, size: 1000, saves: [true] })

		expect(await signWithCertificate(deps, request)).toBe(true)
		expect(calls).toEqual(["sign.addField", "signedSave", "terminate"])
		expect(session.dispatch.mock.calls[0]?.[1]).toMatchObject({ capacity: 4000, placement: request.field.placement })
	})

	it("saves the changes first when they and the signature do not fit together, and says so", async () => {
		const { calls, deps, request } = harness({ dirty: true, size: 200 * MIB, saves: [true, true] })

		expect(await signWithCertificate(deps, request)).toBe(true)
		expect(calls).toEqual(["notice", "save", "sign.addField", "signedSave", "terminate"])
	})

	it("saves new protection or redactions with a plain Save first, whatever their size", async () => {
		for (const pending of [{ protecting: true }, { redacting: true }]) {
			const { calls, deps, request } = harness({ dirty: true, size: 1000, saves: [true, true], ...pending })

			expect(await signWithCertificate(deps, request)).toBe(true)
			expect(calls).toEqual(["notice", "save", "sign.addField", "signedSave", "terminate"])
		}
	})

	it("takes the placed signature back when the signed save did not happen", async () => {
		const { calls, deps, request } = harness({ dirty: false, size: 1000, saves: [false] })

		expect(await signWithCertificate(deps, request)).toBe(false)
		expect(calls).toEqual(["sign.addField", "signedSave", "terminate", "discard"])
	})

	it("stops before placing when the changes could not be saved first", async () => {
		const { calls, deps, request } = harness({ dirty: true, size: 200 * MIB, saves: [false] })

		expect(await signWithCertificate(deps, request)).toBe(false)
		expect(calls).toEqual(["notice", "save", "terminate"])
	})

	it("says once that the save failed when it could not start, and takes the signature back", async () => {
		const { calls, deps, request } = harness({ dirty: false, size: 1000, saves: ["cancelled"] })

		expect(await signWithCertificate(deps, request)).toBe(false)
		expect(calls).toEqual(["sign.addField", "signedSave", "failed previewPdfSaveFailed", "terminate", "discard"])
	})

	it("says once that the save failed when the changes' own save could not start", async () => {
		const { calls, deps, request } = harness({ dirty: true, size: 200 * MIB, saves: ["cancelled"] })

		expect(await signWithCertificate(deps, request)).toBe(false)
		expect(calls).toEqual(["notice", "save", "failed previewPdfSaveFailed", "terminate"])
	})

	it("opens the editor again on the saved file when the document is still on the one before and the rewrite does not fit", async () => {
		const large = harness({ dirty: false, behind: true, size: 120 * MIB, saves: [true] })

		expect(await signWithCertificate(large.deps, large.request)).toBe(true)
		expect(large.calls).toEqual(["reopen", "sign.addField", "signedSave", "terminate"])

		// The rewrite and the signature fit together: nothing is read again.
		const small = harness({ dirty: false, behind: true, size: 10 * MIB, saves: [true] })

		expect(await signWithCertificate(small.deps, small.request)).toBe(true)
		expect(small.calls).toEqual(["sign.addField", "signedSave", "terminate"])

		// Unsaved changes too: their own save brings the editor onto the file.
		const dirty = harness({ dirty: true, behind: true, size: 120 * MIB, saves: [true, true] })

		expect(await signWithCertificate(dirty.deps, dirty.request)).toBe(true)
		expect(dirty.calls).toEqual(["notice", "save", "sign.addField", "signedSave", "terminate"])
	})

	describe("text Helvetica cannot show", () => {
		const LINES = ["山田 太郎 によるデジタル署名", "日付: 2026年12月24日"]

		function laidOut(prepare: () => Promise<unknown>, options: Parameters<typeof harness>[0]) {
			const built = harness(options)
			const engine = {
				call: vi.fn((op: string, _args: unknown) => {
					built.calls.push(op)

					return prepare()
				})
			}
			const onMissingGlyphs = vi.fn()

			Object.assign(built.session, { engine, onMissingGlyphs })

			return {
				...built,
				engine,
				onMissingGlyphs,
				request: { ...built.request, language: "ja", field: { ...built.request.field, lines: LINES } }
			}
		}

		it("lays it out right before placing, after the changes' own save", async () => {
			const prepared = {
				bytes: new Uint8Array([1]),
				width: 140,
				extents: [
					[0, 140],
					[0, 90]
				],
				missing: false
			}
			const { calls, deps, request, session, engine, onMissingGlyphs } = laidOut(() => Promise.resolve(prepared), {
				dirty: true,
				size: 200 * MIB,
				saves: [true, true]
			})

			expect(await signWithCertificate(deps, request)).toBe(true)
			expect(calls).toEqual(["notice", "save", "textPrepare", "sign.addField", "signedSave", "terminate"])
			expect(engine.call.mock.calls[0]?.[1]).toMatchObject({
				text: LINES.join("\n"),
				style: { language: "ja" },
				source: { frame: { width: null } }
			})
			expect(session.dispatch.mock.calls[0]?.[1]).toMatchObject({
				lines: LINES,
				layout: { bytes: prepared.bytes, extents: prepared.extents }
			})
			expect(onMissingGlyphs).not.toHaveBeenCalled()
		})

		it("places nothing when its font does not load", async () => {
			const { calls, deps, request } = laidOut(() => Promise.reject(new Error("no font")), {
				dirty: false,
				size: 1000,
				saves: [true]
			})

			expect(await signWithCertificate(deps, request)).toBe(false)
			expect(calls).toEqual(["textPrepare", "failed no font", "terminate"])
		})

		it("says so when no font has one of its characters", async () => {
			const { deps, request, onMissingGlyphs } = laidOut(
				() =>
					Promise.resolve({
						bytes: new Uint8Array([1]),
						width: 1,
						extents: [
							[0, 1],
							[0, 1]
						],
						missing: true
					}),
				{ dirty: false, size: 1000, saves: [true] }
			)

			expect(await signWithCertificate(deps, request)).toBe(true)
			expect(onMissingGlyphs).toHaveBeenCalledTimes(1)
		})
	})

	it("places nothing when the editor does not open again on the saved file", async () => {
		const { calls, deps, request } = harness({ dirty: false, behind: true, size: 120 * MIB, saves: [true], reopens: false })

		expect(await signWithCertificate(deps, request)).toBe(false)
		expect(calls).toEqual(["reopen", "failed the editor is not on the saved file", "terminate"])
	})
})
