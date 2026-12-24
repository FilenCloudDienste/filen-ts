// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp, type Run } from "@filen/office/core/presentation"
import type { PresentationSessionApi } from "@filen/office/dom/presentation"
import { HeaderFooterDialog } from "@/features/presentation/components/ribbon/insertHeaderFooter"
import { previewPptxObjects } from "@/locales/en/previewPptx/objects"
import "@/lib/i18n"

// The Header and Footer dialog starts from what the slide shows: a date field, as any PowerPoint layout makes it, is a
// date updated automatically, and Apply sends it as one.

i18n.addResourceBundle("en", "preview", previewPptxObjects, true, false)

const ref = slideRef(256)
const live = vi.hoisted(() => ({ editor: undefined as unknown }))

vi.mock("@/features/presentation/hooks/usePresentationSession", async importOriginal => ({
	...(await importOriginal<Record<string, unknown>>()),
	usePresentationEditor: () => ({ editor: live.editor })
}))

const ops: DeckOp[] = []

beforeEach(() => {
	ops.length = 0
	live.editor = {
		editable: true,
		currentRef: ref,
		selection: [ref],
		document: {
			slides: [{ ref }],
			renders: new Map([[ref, { ref, layers: [{ box: { id: 5, placeholder: { type: "dt" } } }] }]])
		},
		command: (op: DeckOp) => {
			ops.push(op)

			return Promise.resolve({ ok: true })
		}
	}
})

afterEach(() => {
	cleanup()
})

async function open(run: Run): Promise<void> {
	const session = {
		textSeed: () => Promise.resolve({ body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [run] }] } })
	} as unknown as PresentationSessionApi

	await act(async () => {
		render(
			<HeaderFooterDialog
				session={session}
				onOpenChange={() => undefined}
			/>
		)
		await Promise.resolve()
	})
}

async function applied(): Promise<unknown> {
	await act(async () => {
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		await Promise.resolve()
	})

	return ops
}

describe("presentation Header and Footer dialog", () => {
	it.each(["datetime", "datetimeFigureOut"])("shows a %s field as a date updated automatically", async type => {
		await open({ kind: "fld", type, id: "{1}", text: "1/2/2020", rPr: { lang: "en-GB" } })

		expect(screen.getByRole("radio", { name: "Update automatically" }).getAttribute("aria-checked")).toBe("true")
		expect(await applied()).toMatchObject([
			{ kind: "setHeaderFooter", settings: { dateTime: { kind: "field", type: "datetime1", lang: "en-GB" } } }
		])
	})

	it("shows a typed date as fixed text", async () => {
		await open({ kind: "r", text: "1 May 2026", rPr: {} })

		expect(screen.getByRole("radio", { name: "Fixed" }).getAttribute("aria-checked")).toBe("true")
		expect(await applied()).toMatchObject([{ kind: "setHeaderFooter", settings: { dateTime: { kind: "fixed", text: "1 May 2026" } } }])
	})
})
