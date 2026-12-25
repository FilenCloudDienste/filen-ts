import { describe, expect, it } from "vitest"
import { setDocumentProtection, type DocxEditorSession, type DocxProtectionSetting } from "@filen/office/core/docx/edit"
import { sessionOf } from "./docxEditFixtures"
import { p } from "./docxSynthetic"

// Protection started or stopped while a save is written or stored: what the save read is what it marks saved.

const READ_ONLY: DocxProtectionSetting = { edit: "readOnly", formatting: false }
const COMMENTS: DocxProtectionSetting = { edit: "comments", formatting: false }
const ENFORCED = '<w:documentProtection w:edit="comments" w:enforcement="1"/>'

// What a save reads as it starts, and the call once its file is stored.
function saving(session: DocxEditorSession): () => void {
	const doc = session.state.doc
	const tracking = session.context.review.tracking
	const protection = session.context.protectionChange ?? null

	return () => {
		session.markSaved(doc, tracking, protection)
	}
}

const protect = (session: DocxEditorSession, setting: DocxProtectionSetting | undefined): void => {
	expect(setDocumentProtection(session.context, [session], setting)).toBe(true)
}

describe("markSaved with the protection a save read", () => {
	it("leaves protection started or stopped meanwhile unsaved", async () => {
		for (const [settings, setting] of [
			["", READ_ONLY],
			["", COMMENTS],
			[ENFORCED, undefined]
		] as const) {
			const session = await sessionOf({ body: p("Some text"), settings })

			session.dispatch(session.state.tr.insertText("New ", 1))

			const stored = saving(session)

			protect(session, setting)
			stored()
			expect(session.snapshot().dirty).toBe(true)

			// The next save holds it.
			saving(session)()
			expect(session.snapshot().dirty).toBe(false)
		}
	})

	it("counts protection taken back meanwhile as an edit too", async () => {
		const session = await sessionOf({ body: p("Some text") })

		protect(session, READ_ONLY)

		const stored = saving(session)

		protect(session, undefined)
		stored()
		expect(session.snapshot().dirty).toBe(true)
	})

	it("takes the protection as it is when none is given, and changes nothing when all is saved", async () => {
		const session = await sessionOf({ body: p("Some text") })

		protect(session, READ_ONLY)
		session.markSaved()
		expect(session.snapshot().dirty).toBe(false)
		protect(session, undefined)
		session.markSaved(session.state.doc)
		expect(session.snapshot().dirty).toBe(false)

		const version = session.snapshot().version

		saving(session)()
		expect(session.snapshot().version).toBe(version)
	})
})
