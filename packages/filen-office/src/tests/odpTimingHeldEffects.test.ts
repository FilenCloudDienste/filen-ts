import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { effectPreset } from "../core/anim/presets/effects/index"
import {
	addEffectsOp,
	effectTimingOp,
	moveEffectOp,
	removeEffectsOp,
	replaceEffectOp,
	slideEffects,
	type EffectRow
} from "../core/presentation/edit/commands/timing"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, TextBody } from "../core/presentation/model"
import { review } from "../dom/presentation/engine/review"
import { reopened } from "./modelVsFile"
import { odpBytes } from "./odpFixtures"

// What the model does not hold of LibreOffice's effects (a physics animation, a snake wipe's type and direction), through
// an edit or a copy after an undo that went back past a save.

const box = (n: number): string =>
	`<draw:custom-shape draw:name="B${String(n)}" xml:id="id${String(n)}" draw:id="id${String(n)}" svg:x="${String(n * 5)}cm" svg:y="2cm" svg:width="4cm" svg:height="3cm"><text:p>t${String(n)}</text:p><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
const effect = (inner: string): string =>
	`<anim:par smil:begin="next" smil:fill="hold"><anim:par smil:begin="0s" smil:fill="hold"><anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="emphasis" presentation:preset-id="libo-physics-fall">${inner}</anim:par></anim:par></anim:par>`
const physics = (n: number): string =>
	`<loext:animatePhysics smil:dur="4s" smil:fill="hold" smil:targetElement="id${String(n)}" loext:density="1" loext:bounciness="0.6"/>`
const WIPE = 'smil:type="snakeWipe" smil:subtype="topLeftVertical" smil:direction="reverse"'
const PAGE =
	`<draw:page draw:name="a" draw:master-page-name="M">${box(1)}${box(2)}` +
	'<anim:par smil:dur="indefinite" smil:restart="never" presentation:node-type="timing-root"><anim:seq smil:dur="indefinite" presentation:node-type="main-sequence">' +
	effect(physics(1)) +
	effect(`${physics(2)}<anim:transitionFilter smil:dur="0.5s" smil:targetElement="id2" ${WIPE}/>`) +
	"</anim:seq></anim:par></draw:page>"

async function session(page = PAGE) {
	const d = await reopened(odpBytes({ body: page }), "odp")
	const ref = d.session.deck.slides[0]

	if (ref === undefined) throw new Error("no slide")

	await review(d.context, ref)

	const slide = () => {
		const node = d.session.deck.nodes.get(ref)

		if (node === undefined) throw new Error("no slide")

		return node
	}
	const command = async (op: DeckOp | undefined): Promise<void> => {
		if (op === undefined) throw new Error("no op")

		expect(await d.command(op)).toMatchObject({ ok: true })
	}

	const rows = (): readonly EffectRow[] => {
		const effects = slideEffects(slide().timing)

		return effects.kind === "effects" ? effects.rows : []
	}

	return {
		rows,
		shapes: (): readonly ShapeNode[] => slide().shapes,
		undo: async (): Promise<void> => expect(await d.undo()).toMatchObject({ ok: true }),
		command,
		ref,
		time: (at: readonly number[], timing: { readonly delayMs?: number; readonly durationMs?: number }): Promise<void> =>
			command(
				effectTimingOp(
					ref,
					at.map(k => rows()[k]?.id ?? -1),
					timing
				)
			),
		content: async (): Promise<string> => {
			const { bytes } = await d.save()

			return strFromU8(unzipSync(bytes ?? new Uint8Array())["content.xml"] ?? new Uint8Array())
		}
	}
}

const click = (...groups: readonly string[]): string =>
	`<anim:par smil:begin="next" smil:fill="hold">${groups.map(group => `<anim:par smil:begin="0s" smil:fill="hold">${group}</anim:par>`).join("")}</anim:par>`
const played = (id: string, inner: string, name = "", type = "on-click"): string =>
	`<anim:par ${name}smil:begin="0s" smil:fill="hold" presentation:node-type="${type}" presentation:preset-class="entrance" presentation:preset-id="${id}">${inner}</anim:par>`
const wipe = (n: number): string =>
	`<anim:transitionFilter smil:dur="0.5s" smil:targetElement="id${String(n)}" smil:type="barWipe" smil:subtype="leftToRight"/>`
const hide = (begin: string): string =>
	`<anim:par smil:begin="${begin}" smil:fill="hold" presentation:master-element="fx2"><anim:set smil:begin="0s" smil:dur="0.001s" smil:fill="hold" smil:targetElement="id2" smil:attributeName="visibility" smil:to="hidden"/></anim:par>`
const slide = (...clicks: readonly string[]): string =>
	`<draw:page draw:name="a" draw:master-page-name="M">${box(1)}${box(2)}${box(3)}<anim:par smil:dur="indefinite" smil:restart="never" presentation:node-type="timing-root"><anim:seq smil:dur="indefinite" presentation:node-type="main-sequence">${clicks.join("")}</anim:seq></anim:par></draw:page>`
const FALL = played("libo-physics-fall", physics(1))
const RISE = played("libo-physics-rise", physics(3))
const HIDDEN = played("ooo-entrance-wipe", wipe(2), 'xml:id="fx2" ')

// The main sequence's effects in order, each with the shapes its physics and its other animations play on ("hide": an
// after-effect), by click.
function clicksOf(content: string): string[] {
	const [, sequence = ""] = /<anim:seq [^>]*>(.*)<\/anim:seq>/su.exec(content) ?? []

	return sequence.split(/(?=<anim:par [^>]*smil:begin="(?:next|indefinite)"(?![^>]*master-element)[^>]*>)/u).map(each =>
		[
			...each.matchAll(
				/preset-id="[a-z]+-(\w+-\w+)"|(master-element)|:(animatePhysics|transitionFilter)\b[^>]*targetElement="id(\d)"/gu
			)
		]
			.map(([, effect, after, kind, shape]) =>
				effect !== undefined
					? ` ${effect}`
					: after !== undefined
						? " hide"
						: `:${kind === "animatePhysics" ? "physics" : "wipe"}${shape ?? ""}`
			)
			.join("")
			.trim()
	)
}

const targetsOf = (content: string): string[] => [...content.matchAll(/smil:targetElement="([^"]*)"/gu)].map(([, id]) => id ?? "")

function expectKept(content: string): void {
	expect(content).toContain(physics(1))
	expect(content).toContain(physics(2))
	expect(content).toContain(WIPE)
}

describe("LibreOffice's effects edited after an undo past a save", () => {
	it("keeps the physics of a shape an undo put back, an effect of it or of another edited", async () => {
		for (const row of [0, 1]) {
			const s = await session()
			const [shape] = s.shapes()
			const body: TextBody | undefined = structuredClone(shape?.text)
			const run = body?.paragraphs[0]?.runs[0]

			if (shape === undefined || body === undefined || run === undefined || !("text" in run)) throw new Error("no text")

			Object.assign(run, { text: "changed" })
			await s.command({ family: "text", kind: "setText", target: { slide: s.ref, id: shape.id }, body })
			expectKept(await s.content())
			await s.undo()
			await s.time([row], { delayMs: 700 })

			const content = await s.content()

			expectKept(content)
			expect(content).toContain('smil:begin="0.7s"')
		}
	})

	it("keeps the physics of two shapes grouped, saved and taken apart by an undo", async () => {
		const s = await session()

		await s.command({ family: "shape", kind: "group", slide: s.ref, shapes: s.shapes().map(({ id }) => id) })
		expectKept(await s.content())
		await s.undo()
		await s.time([0], { delayMs: 700 })
		expectKept(await s.content())
	})

	it("keeps the physics of an effect edited before its shape was deleted, saved and put back by an undo", async () => {
		for (const row of [0, 1]) {
			for (const timing of row === 0 ? [{ delayMs: 700 }] : [{ delayMs: 700 }, { durationMs: 900 }]) {
				const s = await session()
				const shape = s.shapes()[row]

				if (shape === undefined) throw new Error("no shape")

				await s.time([row], timing)
				await s.command({ family: "shape", kind: "delete", slide: s.ref, shapes: [shape.id] })
				await s.content()
				await s.undo()

				const content = await s.content()

				expectKept(content)
				expect(content).toContain("delayMs" in timing ? 'smil:begin="0.7s"' : 'smil:dur="0.9s"')
			}
		}
	})

	it("gives an effect that takes the place of one an undo put back nothing of that one", async () => {
		const preset = effectPreset("entr", 1)

		if (preset === undefined) throw new Error("no preset")

		for (const replaced of [true, false]) {
			const s = await session()
			const [first, second] = s.shapes()

			if (first === undefined || second === undefined) throw new Error("no shapes")

			await s.command({ family: "shape", kind: "delete", slide: s.ref, shapes: [second.id] })
			await s.content()
			await s.undo()

			const row = s.rows()[1]

			if (row === undefined) throw new Error("no effect")

			if (replaced) await s.command(replaceEffectOp(s.ref, s.rows(), row, { preset, aspect: 1 }))
			else {
				await s.command(addEffectsOp(s.ref, s.rows(), [{ id: first.id }], { preset, aspect: 1 }))
				await s.command(moveEffectOp(s.ref, s.rows()[2]?.id ?? -1, 1))
			}

			const content = await s.content()

			expect(content.split("<loext:animatePhysics")).toHaveLength(replaced ? 2 : 3)
			expect(content.split("snakeWipe")).toHaveLength(replaced ? 1 : 2)
			expect(content).toContain(physics(1))
		}
	})

	it("names the copy's own shape in the physics of a slide copied after an undo put the shape back", async () => {
		const s = await session()
		const shape = s.shapes()[1]

		if (shape === undefined) throw new Error("no shape")

		await s.command({ family: "shape", kind: "delete", slide: s.ref, shapes: [shape.id] })
		await s.content()
		await s.undo()
		await s.command({ family: "slide", kind: "duplicate", slide: s.ref })

		const pages = (await s.content()).split("<draw:page ").slice(1)
		const named = pages.map(
			page => /<loext:animatePhysics[^>]*smil:targetElement="([^"]*)"[^>]*\/><anim:transitionFilter/u.exec(page)?.[1]
		)

		expect(pages).toHaveLength(2)
		expect(named[0]).toBe("id2")
		expect(named[1]).not.toBe("id2")
		expect(pages[1]).toContain(`xml:id="${named[1] ?? ""}"`)
		expect(pages[1]).toContain(`<anim:transitionFilter smil:dur="0.5s" smil:targetElement="${named[1] ?? ""}" ${WIPE}/>`)
	})

	it("keeps the physics and the wipe of an effect edited, saved, put back by an undo and edited again", async () => {
		for (const timing of [{ delayMs: 700 }, { durationMs: 900 }]) {
			const s = await session()

			await s.time([1], timing)
			await s.time([0], { delayMs: 300 })
			expectKept(await s.content())
			await s.undo()
			await s.undo()
			await s.time([1], "delayMs" in timing ? { delayMs: 900 } : { durationMs: 1200 })
			await s.time([0], { delayMs: 500 })
			expectKept(await s.content())
		}
	})

	it("keeps the physics and the wipe of an effect edited, removed, saved and put back by an undo", async () => {
		for (const timing of [{ delayMs: 700 }, { durationMs: 900 }]) {
			const s = await session()

			await s.time([1], timing)
			await s.command(removeEffectsOp(s.ref, [s.rows()[1]?.id ?? -1]))
			expect(await s.content()).not.toContain(physics(2))
			await s.undo()

			const content = await s.content()

			expectKept(content)
			expect(content).toContain("delayMs" in timing ? 'smil:begin="0.7s"' : 'smil:dur="0.9s"')
		}
	})

	it("leaves each effect its own physics where another hides its shape on the next click", async () => {
		const page = slide(click(FALL), click(RISE), click(HIDDEN), click(played("ooo-entrance-plus", wipe(3)) + hide("0s")))
		const read = ["physics-fall:physics1", "physics-rise:physics3", "entrance-wipe:wipe2", "entrance-plus:wipe3 hide"]
		const cases: readonly (readonly [from: number, to: number, moved: readonly string[]])[] = [
			[2, 0, ["entrance-wipe:wipe2", "physics-fall:physics1 hide", "physics-rise:physics3", "entrance-plus:wipe3"]],
			[0, 2, ["physics-rise:physics3", "entrance-wipe:wipe2", "physics-fall:physics1 hide", "entrance-plus:wipe3"]],
			// (With no next click the hiding waits in the effect it is of.)
			[3, 0, ["entrance-plus:wipe3", "physics-fall:physics1", "physics-rise:physics3", "entrance-wipe:wipe2 hide"]]
		]

		for (const [from, to, moved] of cases) {
			for (const undone of [true, false]) {
				const s = await session(page)

				await s.command(moveEffectOp(s.ref, s.rows()[from]?.id ?? -1, to))
				expect(clicksOf(await s.content())).toEqual(moved)

				if (undone) await s.undo()
				else await s.time([1], { delayMs: 700 })

				expect(clicksOf(await s.content())).toEqual(undone ? read : moved)
			}
		}
	})

	it("keeps an after-effect beside its effect or in the next group of its click as another effect changes", async () => {
		const last = click(played("ooo-entrance-plus", wipe(3)))

		for (const [own, read] of [
			[click(HIDDEN + hide("fx2.end")), "entrance-wipe:wipe2 hide"],
			[
				click(HIDDEN, played("libo-physics-rise", physics(3), "", "after-previous") + hide("0s")),
				"entrance-wipe:wipe2 physics-rise:physics3 hide"
			]
		] as const) {
			const s = await session(slide(click(FALL), own, last))

			await s.time([0], { delayMs: 700 })

			const content = await s.content()

			expect(clicksOf(content)).toEqual(["physics-fall:physics1", read, "entrance-plus:wipe3"])
			expect(content).toContain(own.replace('"next"', '"indefinite"'))
		}
	})

	it("puts an after-effect back once and where it was by undoing two edits, saves between them or not", async () => {
		const plus = played("ooo-entrance-plus", wipe(3))
		const triggered = (...clicks: readonly string[]): string =>
			`</anim:seq><anim:seq presentation:node-type="interactive-sequence" smil:fill="hold">${clicks.join("").replaceAll('"next"', '"id1.click"')}`
		const pages: readonly string[] = [
			// In the next click, one of its own, its effect's group, the next group and the next click of a triggered sequence.
			slide(click(played("ooo-entrance-plus", wipe(1))), click(HIDDEN), click(plus + hide("0s"))),
			slide(click(FALL), click(RISE), click(HIDDEN), click(hide("0s"))),
			slide(click(FALL), click(HIDDEN + hide("fx2.end")), click(plus)),
			slide(click(FALL), click(HIDDEN, plus + hide("0s")), click(RISE)),
			slide(click(FALL), click(RISE), triggered(click(HIDDEN), click(plus + hide("0s"))))
		]
		const partsOf = (content: string): string[] =>
			[
				...content.matchAll(
					/smil:begin="(?:next|id1\.click)"|<anim:par smil:begin="[^"]*" smil:fill="hold">|preset-id="[^"]*"|<anim:par [^>]*master-element="[^"]*"|<[\w:]+ [^>]*targetElement="[^"]*"/gu
				)
			].map(([part]) => part)

		for (const page of pages) {
			const edits = [
				...[0, 1, 2].map(k => async (s: Awaited<ReturnType<typeof session>>): Promise<void> => {
					const id = s.shapes().find(shape => shape.name === `B${String(k + 1)}`)?.id ?? -1

					await s.command({ family: "shape", kind: "delete", slide: s.ref, shapes: [id] })
				}),
				(s: Awaited<ReturnType<typeof session>>): Promise<void> => s.time([0], { delayMs: 700 })
			]

			for (const first of edits) {
				for (const second of edits) {
					if (first === second) continue

					for (const between of [true, false]) {
						const s = await session(page)

						// (Two clicks of a triggered sequence are no effects to edit.)
						if (first === edits[3] && s.rows().length === 0) continue

						await first(s)
						if (between) await s.content()
						if (second === edits[3] && s.rows().length === 0) continue

						await second(s)
						await s.content()
						await s.undo()
						await s.undo()
						expect(partsOf(await s.content())).toEqual(partsOf(page))

						// (And each effect stays bound to its own element.)
						const shape = s.shapes()[1]

						if (shape?.xfrm === undefined) throw new Error("no shape")

						await s.command({
							family: "shape",
							kind: "setXfrm",
							target: { slide: s.ref, id: shape.id },
							xfrm: { ...shape.xfrm, x: shape.xfrm.x + 36000 }
						})
						expect(partsOf(await s.content())).toEqual(partsOf(page))
					}
				}
			}
		}
	})

	it("names the shape or paragraph physics plays on as the file does after a deletion, a save and an undo", async () => {
		// The names of a page's elements, what its physics plays on by the shape (or paragraph) it is, and what its other
		// animations and after-effects name that nothing on the page is.
		const read = (content: string) =>
			content
				.split("<draw:page ")
				.slice(1)
				.map(markup => {
					const names = new Map<string, string>()

					for (const [, shape = "", id = "", inner = ""] of markup.matchAll(
						/<draw:custom-shape draw:name="(B\d)"[^>]*?xml:id="([^"]*)"[^>]*>(.*?)<\/draw:custom-shape>/gsu
					)) {
						names.set(id, shape)
						for (const [, paragraph = ""] of inner.matchAll(/<text:p\b[^>]*?xml:id="([^"]*)"/gu))
							names.set(paragraph, `${shape} text`)
					}

					const effects = new Set([...markup.matchAll(/<anim:par\b[^>]*?xml:id="([^"]*)"/gu)].map(([, id]) => id))

					return {
						physics: [...markup.matchAll(/<loext:animatePhysics\b[^>]*targetElement="([^"]*)"/gu)].map(([, id = ""]) =>
							names.get(id)
						),
						dangling: [
							...targetsOf(markup).filter(id => !names.has(id)),
							...[...markup.matchAll(/master-element="([^"]*)"/gu)].map(([, id]) => id).filter(id => !effects.has(id))
						]
					}
				})
		const hidden = (begin: string): string => hide(begin).replace("fx2", "fx1").replace("id2", "id1")
		const last = click(played("ooo-entrance-plus", wipe(3)))

		for (const [on, shape] of [
			["id1", "B1"],
			["p1", "B1 text"]
		] as const) {
			const own = physics(1).replace("id1", on)
			const effectOf = (inner: string): string => played("libo-physics-fall", inner, 'xml:id="fx1" ')

			for (const clicks of [
				[click(effectOf(own)), click(HIDDEN), last],
				[click(effectOf(own)), click(HIDDEN + hidden("0s")), last],
				[click(effectOf(own + wipe(1))), click(HIDDEN + hidden("0s")), last],
				[click(effectOf(own) + hidden("fx1.end")), click(HIDDEN), last]
			]) {
				for (const then of ["delete", "duplicate", "text"] as const) {
					const s = await session(slide(...clicks).replace("<text:p>t1</text:p>", '<text:p xml:id="p1">t1</text:p>'))
					const id = (k: number): number => s.shapes().find(({ name }) => name === `B${String(k)}`)?.id ?? -1
					const remove = (k: number): Promise<void> =>
						s.command({ family: "shape", kind: "delete", slide: s.ref, shapes: [id(k)] })

					await remove(1)
					await s.content()
					await s.undo()

					if (then === "delete") await remove(2)
					else if (then === "duplicate") await s.command({ family: "slide", kind: "duplicate", slide: s.ref })
					else {
						const body: TextBody | undefined = structuredClone(s.shapes().find(({ name }) => name === "B1")?.text)

						Object.assign(body?.paragraphs[0]?.runs[0] ?? {}, { text: "changed" })
						if (body === undefined) throw new Error("no text")
						await s.command({ family: "text", kind: "setText", target: { slide: s.ref, id: id(1) }, body })
					}

					const page = { physics: [shape], dangling: [] }

					expect(read(await s.content())).toEqual(then === "duplicate" ? [page, page] : [page])

					// (Nothing of the step undone is lost either.)
					await s.undo()
					if (then !== "duplicate") expect(read(await s.content())).toEqual([page])
				}
			}
		}
	})

	it("names an after-effect's master as it goes by after an undo during a save", async () => {
		const s = await session(slide(click(FALL), click(HIDDEN), click(played("ooo-entrance-plus", wipe(3)) + hide("0s"))))
		const shape = s.shapes()[1]

		if (shape === undefined) throw new Error("no shape")

		await s.command({ family: "shape", kind: "delete", slide: s.ref, shapes: [shape.id] })

		const running = s.content()

		await s.undo()
		await running
		await s.time([0], { delayMs: 700 })
		await s.content()
		await s.undo()
		await s.time([2], { delayMs: 300 })

		const content = await s.content()
		const [, master] = /master-element="([^"]*)"/u.exec(content) ?? []

		expect(clicksOf(content)).toEqual(["physics-fall:physics1", "entrance-wipe:wipe2", "entrance-plus:wipe3 hide"])
		expect(content).toContain(`<anim:par xml:id="${master ?? ""}"`)
	})

	it("writes an effect whose after-effect is in the next click as the bytes it was once an undo puts it back", async () => {
		const own = click(
			played(
				"ooo-entrance-snake",
				`${physics(2)}<anim:transitionFilter smil:dur="0.5s" smil:targetElement="id2" ${WIPE}/>`,
				'xml:id="fx2" '
			)
		)
		const s = await session(slide(click(FALL), own, click(RISE + hide("0s"))))

		for (const name of ["B2", "B1"])
			await s.command({
				family: "shape",
				kind: "delete",
				slide: s.ref,
				shapes: [s.shapes().find(shape => shape.name === name)?.id ?? -1]
			})

		await s.content()
		await s.undo()
		await s.undo()
		expect(await s.content()).toContain(click(FALL) + own + click(RISE + hide("0s")))
	})

	it("takes out an effect of physics on a deleted paragraph alone, its after-effect on the shape with it", async () => {
		const own = played("libo-physics-fall", physics(1).replace("id1", "p1") + hide("indefinite").replace("id2", "id1"), 'xml:id="fx2" ')
		const s = await session(
			slide(click(RISE), click(own)).replace(
				"<text:p>t1</text:p>",
				'<text:p xml:id="p1">one</text:p><text:p xml:id="p2">two</text:p>'
			)
		)
		const [shape] = s.shapes()
		const body: TextBody | undefined = structuredClone(shape?.text)

		if (shape === undefined || body === undefined) throw new Error("no text")

		await s.command({
			family: "text",
			kind: "setText",
			target: { slide: s.ref, id: shape.id },
			body: { ...body, paragraphs: body.paragraphs.slice(1) }
		})
		expect(targetsOf(await s.content())).toEqual(["id3"])
		await s.undo()
		expect(targetsOf(await s.content())).toEqual(["id3", "p1", "id1"])
	})

	it("takes the physics of a deleted shape or paragraph out, and puts them back by an undo", async () => {
		const paragraph = physics(1).replace("id1", "p1")
		const page = slide(click(FALL), click(RISE), click(played("libo-physics-fall", paragraph)), click(HIDDEN)).replace(
			"<text:p>t3</text:p>",
			'<text:p xml:id="p1">one</text:p><text:p>two</text:p>'
		)

		for (const edited of [false, true]) {
			for (const saved of [false, true]) {
				const s = await session(page)

				if (edited) await s.time([0, 1, 2], { delayMs: 700 })
				if (saved && edited) await s.content()

				const [first, , third] = s.shapes()
				const body: TextBody | undefined = structuredClone(third?.text)

				if (first === undefined || third === undefined || body === undefined) throw new Error("no shapes")

				await s.command({ family: "shape", kind: "delete", slide: s.ref, shapes: [first.id] })
				await s.command({
					family: "text",
					kind: "setText",
					target: { slide: s.ref, id: third.id },
					body: { ...body, paragraphs: body.paragraphs.slice(1) }
				})
				expect(s.rows()).toHaveLength(2)

				if (saved) {
					const content = await s.content()

					expect(targetsOf(content)).toEqual(["id3", "id2"])
				}

				await s.undo()
				await s.undo()
				expect(s.rows()).toHaveLength(4)
				if (!saved && !edited) continue

				const content = await s.content()

				expect(targetsOf(content)).toEqual(["id1", "id3", "p1", "id2"])
				expect(content.split('smil:begin="0.7s"')).toHaveLength(edited ? 4 : 1)
			}
		}
	})

	it("names the paragraph physics plays on by its text once the paragraphs moved, pasted or not", async () => {
		const texts = ["one", "two", "three"]
		const page = slide(
			...texts.map((_, k) => click(played("libo-physics-fall", physics(1).replace("id1", `p${String(k + 1)}`))))
		).replace("<text:p>t1</text:p>", texts.map((text, k) => `<text:p xml:id="p${String(k + 1)}">${text}</text:p>`).join(""))
		type Paragraph = TextBody["paragraphs"][number]
		// A paragraph as a paste makes it: nothing of the file is known of it.
		const text = (paragraph: Paragraph | undefined, words: string): Paragraph => {
			if (paragraph === undefined) throw new Error("no paragraph")

			return { pPr: paragraph.pPr, runs: [{ kind: "r", text: words, rPr: {} }] }
		}
		type Plan = (paragraphs: readonly (Paragraph | undefined)[]) => (Paragraph | undefined)[]

		// Pasted over the whole text with a line before it; the first one cut and pasted lower.
		const plans: readonly Plan[] = [
			([a, b, c]) => [text(a, "new"), text(a, "one"), text(b, "two"), text(c, "three")],
			([a, b, c]) => [b, text(a, "one"), c],
			([a, b, c]) => [b, c, text(a, "one")]
		]

		for (const plan of plans) {
			const s = await session(page)
			const [shape] = s.shapes()

			if (shape?.text === undefined) throw new Error("no text")

			await s.command({
				family: "text",
				kind: "setText",
				target: { slide: s.ref, id: shape.id },
				body: { ...shape.text, paragraphs: plan(shape.text.paragraphs) as Paragraph[] }
			})

			const content = await s.content()
			const named = new Map(
				[...content.matchAll(/<text:p\b[^>]*?xml:id="([^"]*)"[^>]*>(.*?)<\/text:p>/gsu)].map(([, id, inner = ""]) => [
					id,
					inner.replace(/<[^>]*>/gu, "")
				])
			)

			expect(targetsOf(content).map(id => named.get(id))).toEqual(texts)
		}
	})

	it("gives an effect an undo put back another id where a shape has its own by now, its after-effect with it", async () => {
		for (const inner of [physics(9), wipe(9)]) {
			const own = 'xml:id="id3" anim:id="id3" '
			const after = hide("id3.end").replace("fx2", "id3").replace("id2", "id9")
			const page = slide(click(played("libo-physics-fall", inner, own) + after))
				.replaceAll('"id1"', '"id9"')
				.replaceAll(/ (?:xml|draw):id="id[23]"/gu, "")
			const s = await session(page)
			const preset = effectPreset("entr", 22)
			const [first, second] = s.shapes()

			if (first === undefined || second === undefined || preset === undefined) throw new Error("no shapes")

			await s.command({ family: "shape", kind: "delete", slide: s.ref, shapes: [first.id] })
			await s.content()
			await s.undo()
			await s.command(addEffectsOp(s.ref, s.rows(), [{ id: second.id }], { preset, aspect: 4 / 3 }, "click"))

			const content = await s.content()
			const ids = [...content.matchAll(/\sxml:id="([^"]*)"/gu)].map(([, id]) => id)
			const [, effectId = ""] = /<anim:par [^>]*?xml:id="([^"]*)"/u.exec(content) ?? []

			expect(new Set(ids).size).toBe(ids.length)
			expect(content).toContain(`smil:begin="${effectId}.end"`)
			expect(content).toContain(`presentation:master-element="${effectId}"`)
			expect(content).toContain(inner)
		}
	})

	it("writes no physics of a shape gone from an effect that animates another", async () => {
		const s = await session(slide(click(played("libo-physics-fall", wipe(1) + wipe(2) + physics(2))), click(RISE)))
		const shape = s.shapes()[1]

		if (shape === undefined) throw new Error("no shape")

		await s.command({ family: "shape", kind: "delete", slide: s.ref, shapes: [shape.id] })
		expect(targetsOf(await s.content())).toEqual(["id1", "id3"])
	})
})
