import { useEffect, useRef } from "react"
import { usePreventRemove } from "expo-router"
import { useTranslation } from "react-i18next"
import { run } from "@filen/shared"
import prompts from "@/lib/prompts"
import alerts from "@/lib/alerts"
import logger from "@/lib/logger"
import { holdUnsavedEdits } from "@/lib/unsavedEdits"

export type UnsavedChangesGuard = {
	dirty: boolean
	message: string
	// False while offline: leaves only Discard / Cancel.
	canSave: boolean
	// True once saved. After a false the user stays, so it has already said why.
	save: () => Promise<boolean>
	// Makes `dirty` false, after a save or a discard.
	clear: () => void
	// The user stays on the screen.
	onStay?: () => void
	logTag: string
}

/**
 * Asks Save / Discard / Cancel before the calling screen is left with unsaved edits. Every way out (header
 * button, Android back, swipe) funnels through the route's removal, so one prevention intercepts them all.
 */
export default function useUnsavedChangesGuard(guard: UnsavedChangesGuard): void {
	const { t } = useTranslation()
	const { dirty } = guard
	// The connection or the edited data can change while the question is open.
	const guardRef = useRef(guard)
	const askingRef = useRef<boolean>(false)

	useEffect(() => {
		guardRef.current = guard
	})

	useEffect(() => {
		return dirty ? holdUnsavedEdits() : undefined
	}, [dirty])

	const confirmLeave = async (): Promise<boolean> => {
		const { message, canSave, logTag } = guardRef.current

		const promptResult = await run(async () => {
			return await prompts.choose<"save" | "discard">({
				title: t("unsaved_changes"),
				message,
				choices: [
					...(canSave ? [{ value: "save" as const, text: t("save") }] : []),
					{ value: "discard", text: t("discard"), destructive: true }
				],
				cancelText: t("cancel")
			})
		})

		if (!promptResult.success) {
			logger.error(logTag, "unsaved-changes prompt failed", { error: promptResult.error })
			alerts.error(promptResult.error)

			return false
		}

		if (promptResult.data !== "save") {
			return promptResult.data === "discard"
		}

		if (!guardRef.current.canSave) {
			alerts.error(new Error(t("youre_offline")))

			return false
		}

		// A rejection must not escape: onStay would be skipped, and a caller that latched its way out keeps it latched.
		const saveResult = await run(async () => await guardRef.current.save())

		if (!saveResult.success) {
			logger.error(logTag, "saving before leaving threw", { error: saveResult.error })
			alerts.error(saveResult.error)

			return false
		}

		return saveResult.data
	}

	// The router blocks the removal while this is true; repeat() re-dispatches the blocked action.
	usePreventRemove(dirty, ({ repeat }) => {
		// A second attempt (a double tap on back) would queue the same question behind the open one.
		if (askingRef.current) {
			return
		}

		askingRef.current = true

		void (async () => {
			const leave = await confirmLeave()

			askingRef.current = false

			if (!leave) {
				guardRef.current.onStay?.()

				return
			}

			// Lifts the prevention.
			guardRef.current.clear()
			repeat()
		})()
	})
}
