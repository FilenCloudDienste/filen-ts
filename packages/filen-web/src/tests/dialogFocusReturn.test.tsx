// @vitest-environment jsdom

import { useState } from "react"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { InputDialog } from "@/components/dialogs/inputDialog"

function Page({ kind, onSubmit }: { kind: "confirm" | "input"; onSubmit?: () => void }) {
	const [open, setOpen] = useState(false)
	const submit = (): void => {
		setOpen(false)
		onSubmit?.()
	}

	return (
		<>
			<button
				onClick={() => {
					setOpen(true)
				}}
			>
				Opener
			</button>
			<button>Other</button>
			{kind === "input" ? (
				<InputDialog
					open={open}
					pending={false}
					title="Rename"
					body="Body"
					label="Name"
					initialValue="a.txt"
					submitLabel="Save"
					validate={() => true}
					onOpenChange={setOpen}
					onSubmit={submit}
				/>
			) : (
				<ConfirmDialog
					open={open}
					pending={false}
					destructive
					title="Delete"
					body="Body"
					confirmLabel="Yes"
					cancelLabel="No"
					onOpenChange={setOpen}
					onConfirm={submit}
				/>
			)}
		</>
	)
}

async function openFrom(opener: HTMLElement, role: "alertdialog" | "dialog"): Promise<void> {
	opener.focus()
	fireEvent.click(opener)
	await screen.findByRole(role)
	expect(document.activeElement).not.toBe(opener)
}

async function gone(role: "alertdialog" | "dialog"): Promise<void> {
	await waitFor(() => {
		expect(screen.queryByRole(role)).toBeNull()
	})
}

async function settled(): Promise<void> {
	await new Promise(resolve => {
		setTimeout(resolve, 0)
	})
}

afterEach(cleanup)

describe("the focus after a dialog that opened with a field or button focused", () => {
	it.each([
		["input", "dialog"],
		["confirm", "alertdialog"]
	] as const)("goes back to what opened the %s dialog", async (kind, role) => {
		render(<Page kind={kind} />)

		const opener = screen.getByRole("button", { name: "Opener" })

		await openFrom(opener, role)
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
		await gone(role)
		await waitFor(() => {
			expect(document.activeElement).toBe(opener)
		})
	})

	it("stays where the caller put it meanwhile", async () => {
		render(
			<Page
				kind="input"
				onSubmit={() => {
					screen.getByRole("button", { name: "Other", hidden: true }).focus()
				}}
			/>
		)
		await openFrom(screen.getByRole("button", { name: "Opener" }), "dialog")
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		await gone("dialog")
		await settled()
		expect(document.activeElement).toBe(screen.getByRole("button", { name: "Other" }))
	})

	it("stays in what is shown in its place in the same step", async () => {
		function Replaced() {
			const [shown, setShown] = useState<"dialog" | "field" | null>(null)

			return (
				<>
					<button
						onClick={() => {
							setShown("dialog")
						}}
					>
						Opener
					</button>
					{shown === "dialog" ? (
						<InputDialog
							open
							pending={false}
							title="Name"
							body="Body"
							label="Name"
							submitLabel="Save"
							validate={() => true}
							onOpenChange={() => undefined}
							onSubmit={() => {
								setShown("field")
							}}
						/>
					) : null}
					{shown === "field" ? (
						<input
							autoFocus
							aria-label="Next"
						/>
					) : null}
				</>
			)
		}

		render(<Replaced />)
		await openFrom(screen.getByRole("button", { name: "Opener" }), "dialog")
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		await gone("dialog")
		await settled()
		expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Next" }))
	})

	it("goes back to the opener where the dialog's own rule asks for the default", async () => {
		function Ruled() {
			const [open, setOpen] = useState(false)

			return (
				<>
					<button
						onClick={() => {
							setOpen(true)
						}}
					>
						Opener
					</button>
					<ConfirmDialog
						open={open}
						pending={false}
						destructive
						title="Delete"
						body="Body"
						confirmLabel="Yes"
						cancelLabel="No"
						finalFocus={() => true}
						onOpenChange={setOpen}
						onConfirm={() => undefined}
					/>
				</>
			)
		}

		render(<Ruled />)

		const opener = screen.getByRole("button", { name: "Opener" })

		await openFrom(opener, "alertdialog")
		fireEvent.click(screen.getByRole("button", { name: "No" }))
		await gone("alertdialog")
		await waitFor(() => {
			expect(document.activeElement).toBe(opener)
		})
	})

	it("goes back past the dialogs before it to what opened the first", async () => {
		function Chain() {
			const [stage, setStage] = useState(0)

			return (
				<>
					<button
						onClick={() => {
							setStage(1)
						}}
					>
						Opener
					</button>
					{[1, 2].map(each => (
						<ConfirmDialog
							key={each}
							open={stage === each}
							pending={false}
							destructive
							title={`Stage ${String(each)}`}
							body="Body"
							confirmLabel={`Yes ${String(each)}`}
							cancelLabel={`No ${String(each)}`}
							onOpenChange={() => {
								setStage(0)
							}}
							onConfirm={() => {
								setStage(each + 1)
							}}
						/>
					))}
				</>
			)
		}

		render(<Chain />)

		const opener = screen.getByRole("button", { name: "Opener" })

		await openFrom(opener, "alertdialog")

		const next = screen.getByRole("button", { name: "Yes 1" })

		next.focus()
		fireEvent.click(next)
		await screen.findByText("Stage 2")
		await waitFor(() => {
			expect(screen.queryByText("Stage 1")).toBeNull()
		})
		await settled()
		fireEvent.click(screen.getByRole("button", { name: "No 2" }))
		await gone("alertdialog")
		await waitFor(() => {
			expect(document.activeElement).toBe(opener)
		})
	})
})
