import { describe, expect, it } from "vitest"
import { effectPreset } from "../core/anim/presets/effects/index"
import { cloneModel } from "../core/presentation/edit/changes"
import { addEffectsOp, slideEffects } from "../core/presentation/edit/commands/timing"
import type { Paragraph, SlideNode, TextBody } from "../core/presentation/model"
import { paragraphMap } from "../core/presentation/edit/apply/timing"
import type { TimeNode, TimingTree } from "../core/anim/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { authoringDeck } from "./animAuthoringFixtures"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text } from "./odpWriteFixtures"
import { rng } from "./mulberry32"

// A text edit that adds or deletes paragraphs moves the body's by-paragraph effects with their paragraphs: a deleted
// paragraph's effect goes, the rest follow their paragraphs, a paragraph inserted inside the run gets the run's effect,
// and an undo (before a save or after one) writes the timing as it was.

const PAGE =
	'<draw:page draw:name="a" draw:master-page-name="M">' +
	'<draw:frame draw:name="Body" presentation:class="outline" svg:x="2cm" svg:y="5cm" svg:width="24cm" svg:height="9cm"><draw:text-box><text:list><text:list-item><text:p>One</text:p></text:list-item><text:list-item><text:p>Two</text:p></text:list-item></text:list></draw:text-box></draw:frame>' +
	'<draw:custom-shape draw:name="Box" svg:x="18cm" svg:y="15cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>' +
	"</draw:page>"

function preset(presetClass: string, id: number) {
	const found = effectPreset(presetClass, id)

	if (found === undefined) throw new Error("no preset")

	return found
}

type Format = "pptx" | "odp"

async function animatedSession(format: Format) {
	const bytes = format === "pptx" ? authoringDeck() : odpBytes({ body: PAGE })
	const h = await driveSession(bytes, format)
	const slide = async (): Promise<SlideNode> => {
		const deck = h.session.deck
		const parts = format === "pptx" ? pptxParts(deck) : odpParts(deck)
		const node = await parts?.slide(deck.slides[0] ?? (0 as never))

		if (node === undefined) throw new Error("no slide")

		return node as SlideNode
	}
	const first = await slide()
	const body = format === "pptx" ? 3 : (first.shapes.find(shape => shape.name === "Body")?.id ?? -1)
	const box = format === "pptx" ? 4 : (first.shapes.find(shape => shape.name === "Box")?.id ?? -1)
	const op = addEffectsOp(first.ref, [], [{ id: body, paragraphs: 2 }], { preset: preset("entr", 10), byParagraph: true, aspect: 4 / 3 })

	if (op === undefined) throw new Error("no op")

	expect(await h.command(op)).toMatchObject({ ok: true })

	const part = format === "pptx" ? "ppt/slides/slide1.xml" : "content.xml"
	const partOf = async (saved: Uint8Array | undefined): Promise<string> => {
		if (saved === undefined) throw new Error("no bytes")

		return text((await entriesOf(saved)).get(part))
	}
	const rows = async (): Promise<unknown> => {
		const effects = slideEffects((await slide()).timing)

		return effects.kind === "effects" ? effects.rows.map(row => [row.shape, row.paragraph]) : effects
	}
	const edit = async (change: (paragraphs: Paragraph[]) => void): Promise<void> => {
		const node = await slide()
		const shape = node.shapes.find(candidate => candidate.id === body)

		if (shape?.text === undefined) throw new Error("no body text")

		const edited: TextBody = cloneModel(shape.text)

		change(edited.paragraphs)
		expect(await h.command({ family: "text", kind: "setText", target: { slide: node.ref, id: body }, body: edited })).toMatchObject({
			ok: true
		})
	}
	const addOnBox = async (): Promise<void> => {
		const node = await slide()
		const effects = slideEffects(node.timing)
		const add = addEffectsOp(node.ref, effects.kind === "effects" ? effects.rows : [], [{ id: box }], {
			preset: preset("entr", 10),
			aspect: 4 / 3
		})

		if (add === undefined) throw new Error("no op")

		expect(await h.command(add)).toMatchObject({ ok: true })
	}

	return { h, body, slide, partOf, rows, edit, addOnBox }
}

// Every effect's target names an element the saved file has.
function danglingTargets(format: Format, xml: string): unknown[] {
	if (format === "odp") {
		const ids = new Set([...xml.matchAll(/xml:id="([^"]*)"/gu)].map(match => match[1]))

		return [...xml.matchAll(/smil:targetElement="([^"]*)"/gu)].map(match => match[1]).filter(target => !ids.has(target))
	}

	const paragraphs =
		(/<p:sp>(?:(?!<\/p:sp>).)*?<p:cNvPr id="3"(?:(?!<\/p:sp>).)*<\/p:sp>/su.exec(xml)?.[0] ?? "").match(/<a:p>|<a:p /gu)?.length ?? 0

	return [...xml.matchAll(/<p:pRg st="(\d+)" end="(\d+)"/gu)].map(match => Number(match[2])).filter(end => end >= paragraphs)
}

const timingOf = (format: Format, xml: string): string | undefined =>
	(format === "pptx"
		? /<p:timing>.*<\/p:timing>/su
		: /<anim:par [^>]*presentation:node-type="timing-root".*?<\/anim:par>(?=<\/draw:page>|<presentation:notes)/su
	).exec(xml)?.[0]

describe("by-paragraph effects across text edits", () => {
	it("matches paragraphs by their source, then by content, then in order", () => {
		const src = (node: number) => ({ format: "pptx", part: "/ppt/slides/slide1.xml", node, epoch: 0 }) as const
		const p = (text: string, node?: number): Paragraph => ({
			pPr: {},
			runs: [{ kind: "r", text, rPr: {} }],
			...(node === undefined ? {} : { src: src(node) })
		})

		// A source paragraph deleted, one edited, one kept.
		expect([...paragraphMap([p("a", 1), p("b", 2), p("c", 3)], [p("a!", 1), p("c", 3)])]).toEqual([0, -1, 1])
		// Paragraphs without a source: the unchanged ends match, the middle pairs up in order (a split keeps its first half).
		expect([...paragraphMap([p("a"), p("b"), p("c")], [p("a"), p("b1"), p("b2"), p("c")])]).toEqual([0, 1, 3])
		expect([...paragraphMap([p("a"), p("b"), p("c")], [p("a"), p("c")])]).toEqual([0, -1, 1])
	})

	it("follows a paragraph moved past others, by its source or its content", () => {
		const src = (node: number) => ({ format: "pptx", part: "/ppt/slides/slide1.xml", node, epoch: 0 }) as const
		const p = (text: string, node?: number): Paragraph => ({
			pPr: {},
			runs: [{ kind: "r", text, rPr: {} }],
			...(node === undefined ? {} : { src: src(node) })
		})

		expect([...paragraphMap([p("a", 1), p("b", 2)], [p("b", 2), p("a", 1)])]).toEqual([1, 0])
		// The first past two others, edited; the last to the front.
		expect([...paragraphMap([p("a", 1), p("b", 2), p("c", 3)], [p("b", 2), p("c", 3), p("a!", 1)])]).toEqual([2, 0, 1])
		expect([...paragraphMap([p("a", 1), p("b", 2), p("c", 3)], [p("c", 3), p("a", 1), p("b", 2)])]).toEqual([1, 2, 0])
		// Not saved yet: without a source, by content.
		expect([...paragraphMap([p("a"), p("b"), p("c")], [p("b"), p("a"), p("c")])]).toEqual([1, 0, 2])
		expect([...paragraphMap([p("a", 1), p("b")], [p("b"), p("a", 1)])]).toEqual([1, 0])
		// Sources only one side has name nothing on the other: by content.
		expect([...paragraphMap([p("a", 1), p("b", 2), p("c", 3)], [p("b"), p("a"), p("c", 3)])]).toEqual([1, 0, 2])
		expect([...paragraphMap([p("b"), p("a"), p("c", 3)], [p("a", 1), p("b", 2), p("c", 3)])]).toEqual([1, 0, 2])
		// A paragraph moved while the one after it became another: no index is taken twice.
		expect([...paragraphMap([p("a", 1), p("b", 2), p("c")], [p("d"), p("b", 2), p("a", 1)])]).toEqual([2, 1, -1])
		// Two copies of one source: one of them is the paragraph.
		expect([...paragraphMap([p("a", 1), p("a", 1)], [p("a", 1)])]).toEqual([0, -1])
	})

	for (const format of ["pptx", "odp"] as const) {
		for (const saveBefore of [false, true]) {
			const label = `${format}, a save before: ${String(saveBefore)}`
			// The body's effects as [paragraph's text, duration, start], in play order.
			const played = async (session: Awaited<ReturnType<typeof animatedSession>>): Promise<unknown> => {
				const node = await session.slide()
				const paragraphs = node.shapes.find(shape => shape.id === session.body)?.text?.paragraphs ?? []
				const effects = slideEffects(node.timing)

				return effects.kind === "effects"
					? effects.rows.map(row => {
							const run = paragraphs[row.paragraph ?? -1]?.runs[0]

							return [run?.kind === "r" ? run.text : undefined, row.durationMs, row.start]
						})
					: effects
			}
			const effectOf = async (session: Awaited<ReturnType<typeof animatedSession>>, row: number) => {
				const node = await session.slide()
				const effects = slideEffects(node.timing)
				const id = effects.kind === "effects" ? effects.rows[row]?.id : undefined

				if (id === undefined) throw new Error("no effect")

				return { family: "timing", slide: node.ref, node: id } as const
			}
			const swap = (paragraphs: Paragraph[]): void => void paragraphs.reverse()

			it(`plays a list animated alike top to bottom after a paragraph moved (${label})`, async () => {
				const session = await animatedSession(format)

				if (saveBefore) expect((await session.h.save()).result.kind).toBe("written")

				await session.edit(swap)
				expect(await played(session)).toEqual([
					["Two", 500, "click"],
					["One", 500, "click"]
				])
			})

			it(`moves an effect's own settings with its paragraph, and undoes it (${label})`, async () => {
				const session = await animatedSession(format)
				const { h } = session

				await h.command({ ...(await effectOf(session, 1)), kind: "setEffectTiming", timing: { durationMs: 3000, start: "with" } })

				if (saveBefore) expect((await h.save()).result.kind).toBe("written")

				const before = await played(session)

				await session.edit(swap)
				// The list still begins on a click.
				expect(await played(session)).toEqual([
					["Two", 3000, "click"],
					["One", 500, "with"]
				])

				const saved = await h.save()

				expect(saved.result.kind).toBe("written")
				expect(danglingTargets(format, await session.partOf(saved.bytes))).toEqual([])
				expect(await h.undo()).toMatchObject({ ok: true })
				expect(await played(session)).toEqual(before)
			})

			it(`keeps the only animated paragraph's effect when it or its neighbour moves (${label})`, async () => {
				for (const only of [0, 1]) {
					const session = await animatedSession(format)

					await session.h.command({ ...(await effectOf(session, 1 - only)), kind: "removeEffect" })

					if (saveBefore) expect((await session.h.save()).result.kind).toBe("written")

					await session.edit(swap)
					expect(await played(session)).toEqual([[only === 0 ? "One" : "Two", 500, "click"]])
				}
			})
		}

		// The body's effects as [paragraph's text, duration], in play order; the second effect made 3000 ms long.
		const timed = async () => {
			const session = await animatedSession(format)
			const { h, body, slide } = session
			const effects = slideEffects((await slide()).timing)
			const second = effects.kind === "effects" ? effects.rows[1]?.id : undefined
			const played = async (): Promise<unknown> => {
				const node = await slide()
				const paragraphs = node.shapes.find(shape => shape.id === body)?.text?.paragraphs ?? []
				const read = slideEffects(node.timing)

				return read.kind === "effects"
					? read.rows.map(row => {
							const run = paragraphs[row.paragraph ?? -1]?.runs[0]

							return [run?.kind === "r" ? run.text : undefined, row.durationMs]
						})
					: read
			}
			const type = (texts: Readonly<Record<string, string>>): Promise<void> =>
				session.edit(paragraphs => {
					for (const [k, paragraph] of paragraphs.entries()) {
						const run = paragraph.runs[0]

						if (run?.kind === "r") paragraphs[k] = { ...paragraph, runs: [{ ...run, text: texts[run.text] ?? run.text }] }
					}
				})

			await h.command({
				family: "timing",
				slide: (await slide()).ref,
				node: second ?? -1,
				kind: "setEffectTiming",
				timing: { durationMs: 3000 }
			})
			expect((await h.save()).result.kind).toBe("written")

			return { ...session, played, type }
		}

		for (const [label, texts, first] of [
			["", { One: "Uno" }, "Uno"],
			[", both paragraphs alike", { One: "Two" }, "Two"]
		] as const)
			it(`follows a paragraph moved in a body put back after a save, and undoes it (${format}${label})`, async () => {
				const { h, body, slide, edit, played, type } = await timed()

				await type(texts)
				expect(await h.command({ family: "shape", kind: "delete", slide: (await slide()).ref, shapes: [body] })).toMatchObject({
					ok: true
				})
				expect((await h.save()).result.kind).toBe("written")
				expect(await h.undo()).toMatchObject({ ok: true })

				const before = [
					[first, 500],
					["Two", 3000]
				]

				expect(await played()).toEqual(before)
				await edit(paragraphs => void paragraphs.reverse())
				expect(await played()).toEqual([
					["Two", 3000],
					[first, 500]
				])
				expect(await h.undo()).toMatchObject({ ok: true })
				expect(await played()).toEqual(before)

				// A redo has the paragraphs' content only: two alike it cannot tell apart.
				if (first === "Two") return

				expect(await h.redo()).toMatchObject({ ok: true })
				expect(await played()).toEqual([
					["Two", 3000],
					[first, 500]
				])
			})

		it(`leaves the effects where they are when typing that gave each paragraph the other's text is undone (${format})`, async () => {
			const { h, played, type } = await timed()

			await type({ One: "Two", Two: "One" })
			expect(await played()).toEqual([
				["Two", 500],
				["One", 3000]
			])
			expect((await h.save()).result.kind).toBe("written")
			expect(await h.undo()).toMatchObject({ ok: true })
			expect(await played()).toEqual([
				["One", 500],
				["Two", 3000]
			])
		})

		it(`leaves an order the user gave the effects when a paragraph moves (${format})`, async () => {
			const { h, body, edit, slide, rows } = await animatedSession(format)
			const effects = slideEffects((await slide()).timing)
			const second = effects.kind === "effects" ? effects.rows[1]?.id : undefined

			await h.command({ family: "timing", kind: "moveEffect", slide: (await slide()).ref, node: second ?? -1, to: 0 })
			expect(await rows()).toEqual([
				[body, 1],
				[body, 0]
			])
			await edit(paragraphs => void paragraphs.reverse())
			expect(await rows()).toEqual([
				[body, 0],
				[body, 1]
			])
		})

		it(`drops a deleted paragraph's effect and moves the rest with their paragraphs (${format})`, async () => {
			const { h, body, rows, edit, partOf, addOnBox } = await animatedSession(format)

			expect((await h.save()).result.kind).toBe("written")
			await edit(paragraphs => void paragraphs.splice(0, 1))
			expect(await rows()).toEqual([[body, 0]])

			const saved = await h.save()

			expect(saved.result.kind).toBe("written")
			expect(danglingTargets(format, await partOf(saved.bytes))).toEqual([])

			// A later timing edit on the page still saves.
			await addOnBox()

			const again = await h.save()

			expect(again.result.kind).toBe("written")
			expect(danglingTargets(format, await partOf(again.bytes))).toEqual([])
		})

		it(`gives a paragraph inserted inside the run the run's effect (${format})`, async () => {
			const { h, body, rows, edit, partOf } = await animatedSession(format)

			expect((await h.save()).result.kind).toBe("written")
			await edit(paragraphs => {
				const copy = cloneModel(paragraphs[0] as Paragraph)

				delete copy.src
				paragraphs.splice(1, 0, copy)
			})
			expect(await rows()).toEqual([
				[body, 0],
				[body, 1],
				[body, 2]
			])

			// Typing at the end of the body adds a paragraph the run reaches too.
			await edit(paragraphs => void paragraphs.push({ pPr: {}, runs: [{ kind: "r", text: "Four", rPr: {} }] }))
			expect(await rows()).toEqual([
				[body, 0],
				[body, 1],
				[body, 2],
				[body, 3]
			])

			// Two at once, at either end: each its own effect, in paragraph order.
			await edit(paragraphs => {
				const word = (text: string): Paragraph => ({ pPr: {}, runs: [{ kind: "r", text, rPr: {} }] })

				paragraphs.unshift(word("Zero"))
				paragraphs.push(word("Five"), word("Six"))
			})
			expect(await rows()).toEqual(Array.from({ length: 7 }, (_, paragraph) => [body, paragraph]))

			const saved = await h.save()

			expect(saved.result.kind).toBe("written")
			expect(danglingTargets(format, await partOf(saved.bytes))).toEqual([])
		})

		for (const saveBetween of [false, true])
			it(`undoes the edit's timing exactly (${format}, a save between: ${String(saveBetween)})`, async () => {
				const { h, slide, edit, partOf, rows } = await animatedSession(format)
				const before = await h.save()
				const want = timingOf(format, await partOf(before.bytes))
				const effects = await rows()
				const timing = (await slide()).timing

				expect(want).toBeDefined()
				await edit(paragraphs => void paragraphs.splice(0, 1))

				if (saveBetween) expect((await h.save()).result.kind).toBe("written")

				expect(await h.undo()).toMatchObject({ ok: true })
				expect(await rows()).toEqual(effects)

				const after = await h.save()

				if (saveBetween) {
					expect(after.result.kind).toBe("written")
					expect(timingOf(format, await partOf(after.bytes))).toBe(want)
				} else {
					// The undo returns the history to the saved marker: nothing to write, and the model is the one saved.
					expect(after.result.kind).toBe("unchanged")
					expect((await slide()).timing).toEqual(timing)
				}
			})
	}

	describe("a paragraph with an entrance and an exit, moved past others", () => {
		// The body animated as `effects` say, in order, then its paragraphs put in the order `to` says.
		const moved = async (
			format: Format,
			effects: readonly (readonly [text: string, cls: "entr" | "exit", start: "click" | "with" | "after"])[],
			to: readonly string[],
			sameGroup = false
		): Promise<unknown> => {
			const { h, slide, body, edit } = await animatedSession(format)
			const start = await slide()
			const rowsOf = (node: SlideNode) => {
				const read = slideEffects(node.timing)

				if (read.kind !== "effects") throw new Error("no effects")

				return read.rows
			}

			for (const row of rowsOf(start)) await h.command({ family: "timing", kind: "removeEffect", slide: start.ref, node: row.id })

			await edit(paragraphs => {
				const third = cloneModel(paragraphs[1] as Paragraph)
				const run = third.runs[0]

				if (run?.kind !== "r") throw new Error("no run")

				delete third.src
				third.runs = [{ ...run, text: "Three" }]
				paragraphs.push(third)
			})
			await h.save()

			const texts = ["One", "Two", "Three"]

			for (const [at, [name, cls, how]] of effects.entries()) {
				const node = await slide()
				const add = addEffectsOp(node.ref, rowsOf(node), [{ id: body, paragraphs: 3 }], {
					preset: preset(cls, 10),
					byParagraph: true,
					aspect: 4 / 3
				})
				const all = add?.kind === "addEffect" ? [add] : ((add as { ops?: readonly unknown[] } | undefined)?.ops ?? [])
				const one = cloneModel(all[texts.indexOf(name)]) as {
					at: number
					effect: { ctn: { nodeType: string; grpId?: number } }
				}

				one.at = at
				one.effect.ctn.nodeType = `${how}Effect`
				one.effect.ctn.grpId = sameGroup || cls === "entr" ? 0 : 1
				expect(await h.command(one as never)).toMatchObject({ ok: true })
			}

			const played = async (): Promise<string[]> => {
				const node = await slide()
				const paragraphs = node.shapes.find(shape => shape.id === body)?.text?.paragraphs ?? []

				return rowsOf(node).map(row => {
					const run = paragraphs[row.paragraph ?? -1]?.runs[0]

					return `${run?.kind === "r" ? run.text : "?"} ${String(row.presetClass)} ${row.start}`
				})
			}

			expect(await played()).toEqual(effects.map(effect => effect.join(" ")))
			await edit(paragraphs => {
				const old = [...paragraphs]

				paragraphs.splice(0, 3, ...to.map(name => old[texts.indexOf(name)] as Paragraph))
			})

			return await played()
		}

		for (const format of ["pptx", "odp"] as const)
			for (const sameGroup of [false, true])
				it(`moves both together (${format}, one group: ${String(sameGroup)})`, async () => {
					expect(
						await moved(
							format,
							[
								["One", "entr", "click"],
								["One", "exit", "after"],
								["Two", "entr", "click"],
								["Three", "entr", "with"]
							],
							["Two", "Three", "One"],
							sameGroup
						)
					).toEqual(["Two entr click", "Three entr with", "One entr click", "One exit after"])
				})

		it("keeps a paragraph appearing with the one above it when both move past another", async () => {
			const enter = [
				["One", "entr", "click"],
				["Two", "entr", "with"],
				["Three", "entr", "click"]
			] as const
			const leave = [
				["One", "exit", "click"],
				["Two", "exit", "with"],
				["Three", "exit", "click"]
			] as const
			const entered = ["Three entr click", "One entr click", "Two entr with"]

			expect(await moved("pptx", enter, ["Three", "One", "Two"])).toEqual(entered)
			expect(await moved("pptx", [...enter, ...leave], ["Three", "One", "Two"])).toEqual([
				...entered,
				"Three exit click",
				"One exit click",
				"Two exit with"
			])
			// Back below the pair.
			expect(
				await moved(
					"pptx",
					[
						["One", "entr", "click"],
						["Two", "entr", "click"],
						["Three", "entr", "with"]
					],
					["Two", "Three", "One"]
				)
			).toEqual(["Two entr click", "Three entr with", "One entr click"])
		})

		it("puts a list entering in order again and leaves an exit played later", async () => {
			expect(
				await moved(
					"pptx",
					[
						["One", "entr", "click"],
						["Two", "entr", "click"],
						["Three", "entr", "click"],
						["One", "exit", "click"]
					],
					["Two", "One", "Three"]
				)
			).toEqual(["Two entr click", "One entr click", "Three entr click", "One exit click"])
		})

		// Each paragraph leaves as the next one enters; the last one stays.
		const CHAIN = [
			["One", "entr", "click"],
			["Two", "entr", "click"],
			["One", "exit", "with"],
			["Three", "entr", "click"],
			["Two", "exit", "with"]
		] as const

		it("keeps what plays with what when the paragraphs that trade places are animated alike", async () => {
			expect(await moved("pptx", CHAIN, ["Two", "One", "Three"])).toEqual([
				"Two entr click",
				"One entr click",
				"Two exit with",
				"Three entr click",
				"One exit with"
			])
		})

		it("leaves the order when moving a paragraph would let it enter and leave at once", async () => {
			expect(await moved("pptx", CHAIN, ["One", "Three", "Two"])).toEqual(CHAIN.map(effect => effect.join(" ")))
		})

		it("never lets a paragraph leave before it enters, nor on the same click unless the one in its place did", async () => {
			const next = rng(7)
			const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T
			// The click an effect plays on, by "text class".
			const clicks = (played: readonly string[]): Map<string, readonly [at: number, click: number]> => {
				let click = 0

				return new Map(
					played.map((effect, at) => {
						const [name, cls, start] = effect.split(" ")

						if (start === "click") click++

						return [`${String(name)} ${String(cls)}`, [at, click]]
					})
				)
			}

			for (let round = 0; round < 80; round++) {
				const effects: [string, "entr" | "exit", "click" | "with" | "after"][] = []

				for (const name of ["One", "Two", "Three"]) {
					const at = Math.floor(next() * (effects.length + 1))

					effects.splice(round % 2 === 0 ? effects.length : at, 0, [name, "entr", pick(["click", "click", "with", "after"])])
				}
				for (const name of ["One", "Two", "Three"]) {
					const from = effects.findIndex(effect => effect[0] === name) + 1

					if (next() < 0.7)
						effects.splice(from + Math.floor(next() * (effects.length - from + 1)), 0, [
							name,
							"exit",
							pick(["click", "with", "after"])
						])
				}

				// An effect that starts the slide has nothing to start with or after.
				;(effects[0] as (typeof effects)[number])[2] = "click"

				const played = effects.map(effect => effect.join(" "))
				const to = pick([
					["Two", "One", "Three"],
					["One", "Three", "Two"],
					["Three", "One", "Two"],
					["Three", "Two", "One"]
				])
				const now = (await moved("pptx", effects, to, round % 3 === 0)) as string[]
				const label = `${played.join(", ")} -> ${to.join(", ")}: ${now.join(", ")}`
				const was = clicks(played)
				const is = clicks(now)

				expect([...is.keys()].sort(), label).toEqual([...was.keys()].sort())

				// Per paragraph, the clicks it enters and leaves on.
				const pairs = (of: ReturnType<typeof clicks>): string[] =>
					to.map(name => `${String(of.get(`${name} entr`)?.[1])}-${String(of.get(`${name} exit`)?.[1])}`).sort()
				const traded = pairs(was).join() === pairs(is).join()

				for (const name of to) {
					const entered = is.get(`${name} entr`) ?? [0, 0]
					const left = is.get(`${name} exit`)

					if (left === undefined) continue

					expect(entered[0], label).toBeLessThan(left[0])

					if (!traded && (was.get(`${name} entr`)?.[1] ?? 0) < (was.get(`${name} exit`)?.[1] ?? 0))
						expect(entered[1], label).toBeLessThan(left[1])
				}
			}
		}, 60_000)

		it("leaves a build in the order the user gave it beside one put in order again", async () => {
			expect(
				await moved(
					"pptx",
					[
						["One", "entr", "click"],
						["Two", "entr", "click"],
						["Three", "entr", "click"],
						["Three", "exit", "click"],
						["Two", "exit", "click"],
						["One", "exit", "click"]
					],
					["Two", "One", "Three"]
				)
			).toEqual(["Two entr click", "One entr click", "Three entr click", "Three exit click", "Two exit click", "One exit click"])
		})
	})

	it("copies a run's effect with its sound and its after-effect, each naming the new effect's node", async () => {
		const { h, body, edit, slide, rows } = await animatedSession("pptx")
		const timing = cloneModel((await slide()).timing) as TimingTree
		const effectNodes: TimeNode[] = []
		const visit = (node: TimeNode): void => {
			if (node.ctn.presetClass !== undefined) effectNodes.push(node)
			else for (const child of node.ctn.children) visit(child)
		}

		visit(timing.root)

		// As PowerPoint writes them: sub-nodes without ids; the last condition names a node outside the effect.
		for (const node of effectNodes) {
			const target = {
				kind: "text",
				shape: body,
				unit: "para",
				start: effectNodes.indexOf(node),
				end: effectNodes.indexOf(node)
			} as const

			node.ctn.subTnLst = [
				{
					kind: "behavior",
					behavior: { type: "audio", target: { kind: "sound", embed: "rId9", name: "chimes.wav" } },
					ctn: {
						id: 0,
						fill: "remove",
						stCondLst: [{ evt: "begin", delay: 0, tn: node.ctn.id }],
						endCondLst: [{ evt: "onStopAudio", delay: 0, tgtEl: { kind: "slide" } }],
						children: []
					}
				},
				{
					kind: "behavior",
					behavior: { type: "set", common: { target, attrNames: ["style.visibility"] }, to: "hidden" },
					ctn: {
						id: 0,
						dur: 1,
						fill: "hold",
						stCondLst: [
							{ evt: "end", delay: 0, tn: node.ctn.id },
							{ evt: "end", delay: 0, tn: timing.root.ctn.id }
						],
						endCondLst: [],
						children: []
					}
				}
			]
		}

		expect(await h.command({ family: "timing", kind: "setTiming", slide: (await slide()).ref, timing })).toMatchObject({ ok: true })
		await edit(paragraphs => {
			const copy = cloneModel(paragraphs[0] as Paragraph)

			delete copy.src
			paragraphs.splice(1, 0, copy)
		})
		expect(await rows()).toEqual([
			[body, 0],
			[body, 1],
			[body, 2]
		])

		const found: unknown[] = []
		const conditions = (node: TimeNode): void => {
			if (node.ctn.presetClass !== undefined)
				found.push(
					node.ctn.subTnLst?.map(sub => sub.ctn.stCondLst.map(condition => (condition.tn === node.ctn.id ? "own" : condition.tn)))
				)

			for (const child of node.ctn.children) conditions(child)
		}

		conditions(((await slide()).timing as TimingTree).root)
		expect(found).toEqual(Array.from({ length: 3 }, () => [["own"], ["own", timing.root.ctn.id]]))
	})

	for (const format of ["pptx", "odp"] as const)
		for (const [label, saved, typed, undone] of [
			["a paragraph typed after the last save", true, "add", false],
			["a paragraph's text changed and that undone too", false, "type", true],
			["a paragraph deleted after the last save and that undone too", true, "delete", true]
		] as const)
			it(`saves the effects of a body put back after a save on its paragraphs: ${label} (${format})`, async () => {
				const { h, body, slide, edit, partOf, rows } = await animatedSession(format)

				if (saved) expect((await h.save()).result.kind).toBe("written")

				await edit(paragraphs => {
					const first = paragraphs[0] as Paragraph
					const word = (text: string): Paragraph["runs"] => [{ kind: "r", text, rPr: {} }]

					if (typed === "add") paragraphs.push({ pPr: {}, runs: word("Three") })
					else if (typed === "type") paragraphs[0] = { ...first, runs: word("Uno") }
					else paragraphs.splice(0, 1)
				})
				expect(await h.command({ family: "shape", kind: "delete", slide: (await slide()).ref, shapes: [body] })).toMatchObject({
					ok: true
				})
				expect((await h.save()).result.kind).toBe("written")
				expect(await h.undo()).toMatchObject({ ok: true })

				if (undone) expect(await h.undo()).toMatchObject({ ok: true })

				const file = await h.save()

				expect(file.result.kind).toBe("written")
				expect(await rows()).toHaveLength(typed === "add" ? 3 : 2)
				expect(danglingTargets(format, await partOf(file.bytes))).toEqual([])
			})

	it("leaves the timing alone when the paragraphs only change their text", async () => {
		const { slide, edit } = await animatedSession("pptx")
		const timing = (await slide()).timing

		await edit(paragraphs => {
			const run = paragraphs[0]?.runs[0]

			const first = paragraphs[0]

			if (first !== undefined && run?.kind === "r") paragraphs[0] = { ...first, runs: [{ ...run, text: "Uno" }] }
		})
		expect((await slide()).timing).toBe(timing)
	})
})
