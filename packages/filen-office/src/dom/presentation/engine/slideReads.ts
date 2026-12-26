import type { SliceClock } from "../../../core/opc/index"
import { PresentationError, type PresentationRefusal, type SlideNode, type SlideRef } from "../../../core/presentation/model"
import type { EngineSession } from "../engine"
import { useSlide } from "./residency"
import type { ViewParts } from "./view"

// A slide's own markup refused by the reader; any other failure (an abort, a read of the file) is the call's.
const UNREADABLE: ReadonlySet<PresentationRefusal> = new Set(["malformed", "tooLarge", "tooDeep"])

// The slides one call reads across the deck: each parsed when reached, the least recently used beyond the session's
// budget let go of. A slide that cannot be read is passed over, as the rest of the deck stays open without it; a call
// that could read none of its slides ends with the first one's refusal (settle).
export class SlideReads {
	// A slide was read, or answered without being read.
	answered = false
	private refusal: PresentationError | undefined
	private readonly session: EngineSession
	private readonly parts: ViewParts | undefined

	constructor(session: EngineSession, parts: ViewParts | undefined) {
		this.session = session
		this.parts = parts
	}

	// The slide, or undefined when it cannot be read.
	async node(ref: SlideRef, clock: SliceClock): Promise<SlideNode | undefined> {
		let node = this.session.deck.nodes.get(ref)

		if (node === undefined && this.parts !== undefined) {
			try {
				node = await this.parts.slide(ref, clock)
			} catch (error) {
				if (!(error instanceof PresentationError) || !UNREADABLE.has(error.reason)) throw error

				this.refusal ??= error
			}
		}

		if (node !== undefined) {
			this.answered = true
			useSlide(this.session, ref)
		}

		return node
	}

	// A slide was passed over.
	get refused(): boolean {
		return this.refusal !== undefined
	}

	settle(): void {
		if (!this.answered && this.refusal !== undefined) throw this.refusal
	}
}
