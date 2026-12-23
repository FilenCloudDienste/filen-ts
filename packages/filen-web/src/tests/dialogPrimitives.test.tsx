// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { QueryClient } from "@tanstack/react-query"

vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import "@/lib/i18n"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { NameConflictPrompt } from "@/features/drive/components/nameConflictDialog"

// jsdom has no layout: these hold the classes that bound a dialog and break its text.

afterEach(() => {
	cleanup()
})

function dialog(className?: string): ReactNode {
	return (
		<Dialog open>
			<DialogContent className={className}>
				<DialogTitle>Title</DialogTitle>
				<DialogDescription>Description</DialogDescription>
			</DialogContent>
		</Dialog>
	)
}

function alertDialog(className?: string): ReactNode {
	return (
		<AlertDialog open>
			<AlertDialogContent className={className}>
				<AlertDialogTitle>Title</AlertDialogTitle>
				<AlertDialogDescription>Description</AlertDialogDescription>
			</AlertDialogContent>
		</AlertDialog>
	)
}

describe.each([
	{ name: "Dialog", role: "dialog", content: dialog },
	{ name: "AlertDialog", role: "alertdialog", content: alertDialog }
])("$name", ({ role, content }) => {
	it("breaks an unbroken word in the title and the description", () => {
		render(content())

		expect(screen.getByText("Title").classList).toContain("wrap-anywhere")
		expect(screen.getByText("Description").classList).toContain("wrap-anywhere")
	})

	it("stays within the viewport and scrolls", () => {
		render(content())

		const { classList } = screen.getByRole(role)

		expect(classList).toContain("max-h-[calc(100dvh-2rem)]")
		expect(classList).toContain("overflow-y-auto")
	})

	it("gives way to a caller's own height limit", () => {
		render(content("max-h-[85vh]"))

		const { classList } = screen.getByRole(role)

		expect(classList).toContain("max-h-[85vh]")
		expect(classList).not.toContain("max-h-[calc(100dvh-2rem)]")
	})
})

describe("NameConflictPrompt", () => {
	it("keeps the title clear of the close button", () => {
		render(
			<NameConflictPrompt
				ask={{
					id: "ask",
					operation: "upload",
					destination: "Docs",
					conflicts: [{ index: 0, name: "a.txt", isDirectory: false, existing: "file" }],
					versioning: true,
					settle: vi.fn()
				}}
			/>
		)

		expect(screen.getByRole("heading").classList).toContain("pr-8")
	})
})
