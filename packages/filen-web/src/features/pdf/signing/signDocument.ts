import { estimateSavePeak, fitsBudget, type PdfMemoryProfile } from "@filen/office/core/pdfedit"
import type { PdfDigestName } from "@filen/office/core/pdfsign"
import type { PdfSignatureFieldHint } from "@filen/office/dom/pdf"
import type { PdfSignFieldArgs } from "@filen/office/dom/pdfedit"
import { prepareSignatureText } from "@filen/office/dom/pdfedit/signText"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { PdfSigner } from "@/features/pdf/signing/signerClient"
import type { PdfSignerSummary } from "@/features/pdf/workers/pdfSignerCore"
import type { PdfToolSaveOutcome } from "@/features/pdf/tools/registry"
import type { PdfChangeKind } from "@/features/pdf/session/swap"
import { SaveRefusedError } from "@/features/drive/lib/previewSave.logic"
import { log } from "@/lib/log"

// Signing with a certificate, from the placed signature to the saved file. Unsaved changes go into the signed file
// when the rewrite they need and the signing save fit the engine's memory together (one new version); otherwise they
// are saved first as a version of their own, then the signed version (the user is told). A document whose changes are
// saved but which still reads the file before that save needs the same rewrite: where that does not fit, the editor is
// opened again on the saved file first, which a signature is only appended to. The signature is placed (one
// step, sign.addField), then the save signs it as its last step: the signer worker makes the CMS, our verifier checks
// the written file (the new signature unchanged) before anything is uploaded, and the signer is terminated (its key
// goes with it) whatever happened. A signature not saved goes again (signDiscard), so no placeholder ever stays.

export interface PdfSigningRequest {
	readonly signer: PdfSigner
	readonly summary: PdfSignerSummary
	// Where and how the signature shows; its /M time and /Contents room are added here.
	readonly field: Omit<PdfSignFieldArgs, "capacity" | "time" | "layout">
	// BCP 47 language of its lines: picks the face of Chinese, Japanese and Korean text.
	readonly language?: string
}

// What a signing save needs besides a plain save's dependencies (pdfSave.ts signPdfVersion).
export interface PdfSignedSaveJob {
	readonly signer: PdfSigner
	readonly digest: PdfDigestName
	// The signatures of the file the signature is appended to, as the viewer's parser saw them (pdf.js), or the
	// engine's own reading of a file a save here wrote: the verifier cross-checks its reading against them. Null when
	// pdf.js could not tell.
	readonly hints: () => Promise<readonly PdfSignatureFieldHint[] | null>
}

export interface PdfSigningDeps {
	readonly session: <T>(run: (session: PdfEditSessionModel) => Promise<T>, kind?: PdfChangeKind) => Promise<T>
	// The open file's size.
	readonly fileSize: () => number
	readonly memory: PdfMemoryProfile
	// Saves a new version (the preview overlay's Save), signing as its last step with `job`: how it ended.
	readonly save: (job: PdfSignedSaveJob | null) => Promise<PdfToolSaveOutcome["status"]>
	readonly job: (signer: PdfSigner, digest: PdfDigestName) => PdfSignedSaveJob
	// Opens the editor again on the file as last saved; false when it is not on it (unsaved changes, or it did not open).
	readonly reopen: () => Promise<boolean>
	// The changes are saved as a version of their own first.
	readonly onSaveChangesFirst: () => void
	readonly onFailed: (error: unknown) => void
}

// Whether the changes the file being appended to lacks (`changed`) and the signature can go into one file.
export function signsInOneVersion(changed: boolean, signed: boolean, fileSize: number, memory: PdfMemoryProfile): boolean {
	const rewrite = changed && !signed

	return !rewrite || fitsBudget(estimateSavePeak(fileSize, true), memory)
}

export async function signWithCertificate(deps: PdfSigningDeps, request: PdfSigningRequest): Promise<boolean> {
	const { signer, summary } = request
	let placed = false
	// A save that failed was told by the overlay; one that could not start (another save, a dialog open) is told here.
	const saved = (status: PdfToolSaveOutcome["status"]): boolean => {
		if (status === "cancelled") deps.onFailed(new SaveRefusedError("previewPdfSaveFailed"))

		return status === "saved"
	}

	try {
		const state = await deps.session(session => Promise.resolve(session.getSnapshot().state), "read")
		const fits = signsInOneVersion(state.dirty || state.fileBehind, state.signatures.fields.length > 0, deps.fileSize(), deps.memory)

		// New protection and redactions are saved by a plain Save first (the signing save refuses them).
		if (state.security.pending !== null || state.redacting || (state.dirty && !fits)) {
			deps.onSaveChangesFirst()

			if (!saved(await deps.save(null))) return false
		} else if (!fits && !(await deps.reopen())) throw new Error("the editor is not on the saved file")

		await deps.session(async session => {
			// Last before the placing, on the editor it is placed with. A font that does not load ends the signing here.
			const text = await prepareSignatureText(request.field.lines, request.language, args => session.engine.call("textPrepare", args))

			await session.dispatch("sign.addField", {
				...request.field,
				...(text === null ? {} : { layout: { bytes: text.bytes, extents: text.extents } }),
				time: Date.now(),
				capacity: summary.capacity
			})

			if (text?.missing === true) session.onMissingGlyphs?.()
		})
		placed = true

		if (!saved(await deps.save(deps.job(signer, summary.digest)))) return false

		placed = false

		return true
	} catch (error) {
		log.warn("pdf", "signing failed", { error })
		deps.onFailed(error)

		return false
	} finally {
		signer.terminate()

		if (placed) {
			await deps
				.session(session => session.discardSignature())
				.catch((error: unknown) => {
					log.warn("pdf", "the unsigned signature was not removed", { error })
				})
		}
	}
}
