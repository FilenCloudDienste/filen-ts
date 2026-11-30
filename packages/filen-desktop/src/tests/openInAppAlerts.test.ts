import { describe, expect, test, vi } from "vitest"
import { ALERT_BATCH_MS, ALERT_GAP_MS, createOpenInAppAlerts } from "../main/openInApp/alerts.ts"
import { shellPlural, shellText } from "../main/shellStrings.ts"

function setup() {
	let clock = 0
	const timers: { at: number; run: () => void; cancelled: boolean }[] = []
	const shown: { title: string; body: string; onClick: () => void }[] = []
	const open = vi.fn()
	const lock = { locked: false }
	const alerts = createOpenInAppAlerts({
		notify: (title, body, onClick) => {
			shown.push({ title, body, onClick })
		},
		open,
		locked: () => lock.locked,
		now: () => clock,
		setTimer: (run, ms) => {
			const timer = { at: clock + ms, run, cancelled: false }

			timers.push(timer)

			return () => {
				timer.cancelled = true
			}
		},
		text: shellText,
		plural: shellPlural
	})
	const advance = (ms: number) => {
		const until = clock + ms

		for (;;) {
			const next = timers.filter(timer => !timer.cancelled && timer.at <= until).sort((a, b) => a.at - b.at)[0]

			if (next === undefined) {
				break
			}

			next.cancelled = true
			clock = next.at
			next.run()
		}

		clock = until
	}

	alerts.account("u1")

	return { alerts, shown, open, advance, lock }
}

describe("open in app: alerts", () => {
	test("alerts batch for 10 s and notify at most once a minute; a click opens the attention group", () => {
		const { alerts, shown, open, advance } = setup()

		alerts.raise("u1", "fileGone", "a.docx")
		advance(ALERT_BATCH_MS - 1)
		alerts.raise("u1", "storageFull", "b.docx")
		expect(shown).toHaveLength(0)

		advance(1)
		expect(shown).toEqual([
			{
				title: "Some edits need your attention",
				body: "2 edited files could not be saved to Filen. Open Filen to choose what to do.",
				onClick: expect.any(Function)
			}
		])

		shown[0]?.onClick()
		expect(open).toHaveBeenCalledTimes(1)

		// Within the minute: held back, then shown once with everything gathered meanwhile.
		alerts.raise("u1", "refused", "c.docx")
		advance(ALERT_BATCH_MS)
		alerts.raise("u1", "parentGone", "d.docx")
		advance(ALERT_BATCH_MS)
		expect(shown).toHaveLength(1)

		advance(ALERT_GAP_MS)
		expect(shown).toHaveLength(2)
		expect(shown[1]?.body).toBe("2 edited files could not be saved to Filen. Open Filen to choose what to do.")
	})

	test("a single edited copy names both files; stop drops what is gathered", () => {
		const { alerts, shown, advance } = setup()

		alerts.raise("u1", "editedCopy", "report.docx", "report (edited copy).docx")
		advance(ALERT_BATCH_MS)
		expect(shown[0]?.body).toBe(
			"report.docx changed in Filen while it was open, so your changes were saved as report (edited copy).docx."
		)

		alerts.raise("u1", "fileGone", "a.docx")
		alerts.stop()
		advance(ALERT_GAP_MS * 2)
		expect(shown).toHaveLength(1)

		alerts.raise("u1", "fileGone", "a.docx")
		advance(ALERT_BATCH_MS)
		// One edit alone reads as its Needs attention entry does.
		expect(shown[1]?.body).toBe("a.docx was removed from Filen. Your edits are kept on this device.")
	})

	test("one edit alone is worded as its Needs attention entry, per kind", () => {
		const bodies: [Parameters<ReturnType<typeof setup>["alerts"]["raise"]>[1], string][] = [
			["parentGone", "The directory of a.docx was removed from Filen. Your edits are kept on this device."],
			["storageFull", "a.docx could not be saved: your storage is full."],
			["refused", "a.docx could not be saved to Filen."],
			["unreadable", "a.docx could not be read in Filen. Your edits are kept on this device."],
			["copyMissing", "The copy of a.docx on this device can no longer be found, so edits not yet saved to Filen can't be saved."]
		]

		for (const [kind, body] of bodies) {
			const { alerts, shown, advance } = setup()

			alerts.raise("u1", kind, "a.docx")
			advance(ALERT_BATCH_MS)
			expect(shown[0]?.body).toBe(body)
		}
	})

	test("a batch says which edits went up as copies and which need the user", () => {
		const { alerts, shown, advance } = setup()

		alerts.raise("u1", "editedCopy", "a.docx", "a (edited copy).docx")
		alerts.raise("u1", "editedCopy", "b.docx", "b (edited copy).docx")
		advance(ALERT_BATCH_MS)
		expect(shown[0]?.body).toBe("2 edited files changed in Filen while they were open, so your changes were saved as copies.")

		advance(ALERT_GAP_MS)
		alerts.raise("u1", "editedCopy", "c.docx", "c (edited copy).docx")
		alerts.raise("u1", "fileGone", "d.docx")
		alerts.raise("u1", "storageFull", "e.docx")
		advance(ALERT_BATCH_MS)
		expect(shown[1]?.body).toBe(
			"1 edited file changed in Filen while it was open, so your changes were saved as a copy. 2 edited files could not be saved to Filen. Open Filen to choose what to do."
		)
	})
	test("while locked, one edit is told without its name, decided when shown", () => {
		const { alerts, shown, advance, lock } = setup()

		lock.locked = true
		alerts.raise("u1", "storageFull", "secret.pdf")
		advance(ALERT_BATCH_MS)
		expect(shown[0]?.body).toBe(shellPlural("shellOpenInAppAttentionBody", 1))

		advance(ALERT_GAP_MS)
		alerts.raise("u1", "editedCopy", "secret.pdf", "secret (edited copy).pdf")
		advance(ALERT_BATCH_MS)
		expect(shown[1]?.body).toBe(shellPlural("shellOpenInAppEditedCopiesBody", 1))

		// Raised unlocked, locked before it shows: still nameless.
		lock.locked = false
		advance(ALERT_GAP_MS)
		alerts.raise("u1", "fileGone", "secret.pdf")
		lock.locked = true
		advance(ALERT_BATCH_MS)
		expect(shown[2]?.body).toBe(shellPlural("shellOpenInAppAttentionBody", 1))

		for (const { title, body } of shown) {
			expect(title + body).not.toContain("secret")
		}
	})

	test("what was gathered for an account that is no longer signed in is never shown", () => {
		const { alerts, shown, advance } = setup()

		alerts.raise("u1", "fileGone", "a.docx")
		alerts.account("u2")
		advance(ALERT_BATCH_MS)
		expect(shown).toHaveLength(0)

		alerts.raise("u1", "fileGone", "a.docx")
		alerts.raise("u2", "fileGone", "b.docx")
		advance(ALERT_BATCH_MS)
		expect(shown.map(({ body }) => body)).toEqual(["b.docx was removed from Filen. Your edits are kept on this device."])

		alerts.account(null)
		alerts.raise("u2", "fileGone", "b.docx")
		advance(ALERT_GAP_MS)
		expect(shown).toHaveLength(1)
	})
})
