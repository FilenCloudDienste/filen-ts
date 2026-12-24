import type { PdfEditEngine, PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { PdfChange } from "@/features/pdf/session/swap"

// Page numbers are taken from the pages as they show when a change is asked for, and used once it runs, after every
// change asked for before it. The pages' ids at both moments tell where each page went meanwhile.

// The page a change was asked for is gone: the change ends without being made, which is no failure to report.
class PageGoneError extends Error {}

type PagePosition = (page: number) => number | null

// Where the page numbered `page` in `asked` stands in `now` (null: it is gone); null when every page stands where it
// did. Without a single page of `asked` left the pages were numbered anew (an undo or redo), and asking throws.
export function pagePositions(asked: readonly string[], now: readonly string[]): PagePosition | null {
	if (asked.length === 0 || (asked.length === now.length && asked.every((id, index) => id === now[index]))) return null

	const positions = new Map(now.map((id, index) => [id, index]))

	if (!asked.some(id => positions.has(id))) {
		return () => {
			throw new Error("the pages the change was asked for are not known any more")
		}
	}

	return page => positions.get(asked[page] ?? "") ?? null
}

function existing(at: PagePosition, page: number): number {
	const now = at(page)

	if (now === null) throw new PageGoneError("the page is gone")

	return now
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
}

// A request's arguments with every `page` and `pages` in them, nested ones too, where the pages stand now. Of a list
// the pages that are gone are left out; nothing left, or a single page gone, throws PageGoneError.
function placed(value: unknown, at: PagePosition): unknown {
	if (Array.isArray(value)) {
		const list: readonly unknown[] = value

		// A list of numbers or words names no page.
		if (typeof list[0] !== "object") return value

		const left = list.filter(entry => !(isRecord(entry) && typeof entry["page"] === "number" && at(entry["page"]) === null))

		if (left.length === 0) throw new PageGoneError("the pages are gone")

		return left.map(entry => placed(entry, at))
	}

	if (!isRecord(value)) return value

	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => {
			if (key === "page" && typeof entry === "number") return [key, existing(at, entry)]

			if (key === "pages" && Array.isArray(entry) && entry.length > 0) {
				const left = entry.map((page: number) => at(page)).filter(page => page !== null)

				if (left.length === 0) throw new PageGoneError("the pages are gone")

				return [key, left]
			}

			return [key, placed(entry, at)]
		})
	)
}

// Requests answered with pages of the engine's own finding: a run that made one works on the present numbers.
const PRESENT_PAGES: ReadonlySet<string> = new Set(["redactMarks", "redactFind"])

const behind = new WeakMap<PdfEditSessionModel, PdfEditSessionModel>()

// The editor session itself, of one handed to a followed change (what is kept per session is keyed by it).
export function sessionBehind(session: PdfEditSessionModel): PdfEditSessionModel {
	return behind.get(session) ?? session
}

// `target` with the methods of `own` in place of its, its other methods running on it.
function withOwn<T extends object>(target: T, own: Partial<T>): T {
	return new Proxy(target, {
		get: (_target, key) => {
			if (Reflect.has(own, key)) return Reflect.get(own, key) as unknown

			const value: unknown = Reflect.get(target, key, target)

			return typeof value === "function" ? (value.bind(target) as unknown) : value
		}
	})
}

function followedSession(session: PdfEditSessionModel, at: PagePosition): PdfEditSessionModel {
	let present = false
	const now = <T>(args: T): T => (present ? args : (placed(args, at) as T))
	// Async: a page that is gone rejects like a refusal of the engine's.
	const call: PdfEditEngine["call"] = async (op, args, transfer) => {
		const sent = now(args)

		if (PRESENT_PAGES.has(op)) present = true

		return session.engine.call(op, sent, transfer)
	}
	const dispatch: PdfEditSessionModel["dispatch"] = async (command, args, op, transfer) =>
		session.dispatch(command, now(args), op, transfer)
	const dispatchText: PdfEditSessionModel["dispatchText"] = async (command, args, transfer) =>
		session.dispatchText(command, now(args), transfer)
	const followed = withOwn(session, { engine: withOwn(session.engine, { call }), dispatch, dispatchText })

	behind.set(followed, session)

	return followed
}

// `change`, asked for on the pages `asked`, for the pages `now` gives once it runs: on the session as it is while every
// page stands where it did, else with the page numbers of its commands and engine requests where those pages stand.
export function followPages(change: PdfChange, asked: readonly string[], now: () => readonly string[]): PdfChange {
	return async session => {
		const at = pagePositions(asked, now())

		if (at === null) return change(session)

		try {
			return await change(followedSession(session, at))
		} catch (error) {
			if (error instanceof PageGoneError) return undefined

			throw error
		}
	}
}
