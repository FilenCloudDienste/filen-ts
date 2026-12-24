// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import type { AssistantDocumentCoverage } from "@filen/shared/assistant"

const { sendAssistantMessage } = vi.hoisted(() => ({ sendAssistantMessage: vi.fn() }))

vi.mock("@/features/assistant/store/assistantSession", () => ({ sendAssistantMessage, actOnAssistantReply: vi.fn() }))

import { AssistantReplyFooter } from "@/features/assistant/components/assistantReplyFooter"

function renderCoverage(coverage: AssistantDocumentCoverage): void {
	render(
		<AssistantReplyFooter
			row={{
				kind: "footer",
				id: "footer:t1",
				turnId: "t1",
				coverage: [{ id: "t1:call", subject: "budget.xlsx", coverage }],
				actions: null,
				reply: "Done."
			}}
		/>
	)
}

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe("AssistantReplyFooter", () => {
	it("notes a cut last sheet without offering a rest that would read the same start again", () => {
		renderCoverage({ kind: "sheet", from: 1, to: 0, units: 1, end: 1 })

		expect(screen.getByText("Covered part of sheet 1 of 1.")).toBeDefined()
		expect(screen.queryByRole("button")).toBeNull()
	})

	it("asks for the sheets after the one that was cut", () => {
		renderCoverage({ kind: "sheet", from: 1, to: 0, units: 5, end: 5 })
		fireEvent.click(screen.getByRole("button", { name: "Read the rest" }))

		expect(sendAssistantMessage).toHaveBeenCalledWith("Read budget.xlsx from sheet 2 to 5")
	})

	it("lets the draft button shrink to the panel, so a long chat name is cut with an ellipsis", () => {
		render(
			<AssistantReplyFooter
				row={{
					kind: "footer",
					id: "footer:t1",
					turnId: "t1",
					coverage: [],
					actions: { sourceName: null, draftChat: "Q4 Marketing campaign planning and launch" },
					reply: "Done."
				}}
			/>
		)

		const button = screen.getByRole("button", { name: 'Draft reply in "Q4 Marketing campaign planning and launch"' })

		expect(button.classList.contains("max-w-full")).toBe(true)
		expect(button.classList.contains("shrink-0")).toBe(false)
	})
})
