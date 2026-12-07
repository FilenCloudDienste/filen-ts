import { log } from "@/lib/log"

// The service worker instance this page last heard from (sw.ts's SW_INSTANCE). Read off answers the page gets anyway
// (acks, /__sw/version), never asked for: an older worker answers without it, which changes nothing.
let known: string | null = null

const INSTANCE_PATTERN = /^[0-9a-f]{8}$/

// Logs once per instance: the first one heard, then each change (the worker was stopped and started again, or another
// took over). `answer` is any reply from the worker.
export function noteSwInstance(answer: unknown): void {
	if (typeof answer !== "object" || answer === null || !("instance" in answer)) {
		return
	}

	const id = answer.instance

	if (typeof id !== "string" || !INSTANCE_PATTERN.test(id) || id === known) {
		return
	}

	const up =
		"startedAt" in answer && typeof answer.startedAt === "number" ? ` upMs=${String(Math.max(0, Date.now() - answer.startedAt))}` : ""

	log.info("sw", known === null ? `sw instance id=${id}${up}` : `sw instance changed ${known}→${id}${up}`)
	known = id
}
