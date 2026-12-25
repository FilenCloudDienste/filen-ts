import { describe, expect, it } from "vitest"
import { pasteShapesOp } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { viewCapability } from "../dom/presentation/engine/view"
import { DEFAULT_MASTER, odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"

// Placeholders whose look is their master's class styles, on a page that takes another master or pasted on one of another.

type Drive = Awaited<ReturnType<typeof driveSession>>

const frame = (kind: string, y: number): string =>
	`<draw:frame draw:name="${kind}" presentation:class="${kind}" presentation:user-transformed="true" svg:x="1cm" svg:y="${String(y)}cm" svg:width="8cm" svg:height="2cm"><draw:text-box><text:p>${kind}</text:p></draw:text-box></draw:frame>`
const style = (name: string, color: string): string =>
	["title", "outline1"]
		.map(
			suffix =>
				`<style:style style:name="${name}-${suffix}" style:family="presentation"><style:graphic-properties draw:fill="solid" draw:fill-color="${color}" draw:stroke="none"/></style:style>`
		)
		.join("")

async function open(bytes?: Uint8Array): Promise<Drive> {
	const drive = await driveSession(
		bytes ??
			odpBytes({
				body:
					'<draw:page draw:name="One" draw:master-page-name="M"/>' +
					`<draw:page draw:name="Two" draw:master-page-name="N">${frame("title", 1)}${frame("outline", 4)}</draw:page>`,
				styles: style("M", "#ff0000") + style("N", "#0000ff"),
				masters: DEFAULT_MASTER + DEFAULT_MASTER.replace('style:name="M"', 'style:name="N"')
			}),
		"odp"
	)

	await viewCapability.render(drive.context, drive.session.deck.slides)

	return drive
}

const slide = (drive: Drive, at: number): SlideRef => drive.session.deck.slides[at] as SlideRef
const node = (drive: Drive, at: number): SlideNode => drive.session.deck.nodes.get(slide(drive, at)) as SlideNode
const shapes = (drive: Drive, at: number): readonly ShapeNode[] => node(drive, at).shapes
const fills = (list: readonly ShapeNode[]): unknown[] =>
	list.map(({ children, props }) => (children === undefined ? props?.fill : fills(children)))

async function run(drive: Drive, op: DeckOp | string): Promise<void> {
	if (typeof op === "string") throw new Error(op)

	expect(await drive.command(op)).toMatchObject({ ok: true })
}

async function saved(drive: Drive): Promise<Uint8Array | undefined> {
	const { result, bytes } = await drive.save()

	expect(result).toMatchObject({ kind: "written" })

	return bytes
}

async function copied(drive: Drive, ids: readonly number[]): Promise<(at: number) => Promise<void>> {
	const taken = await clip(drive.context, { kind: "shapes", slide: slide(drive, 1), shapes: ids })

	if (!taken.ok || taken.clip.kind !== "shapes") throw new Error(JSON.stringify(taken))

	const shapeClip = taken.clip

	return at => run(drive, pasteShapesOp(shapeClip, { slide: slide(drive, at), boxes: [], sameDeck: true, format: "odp" }))
}

describe("odp: placeholders and their masters", () => {
	const kept: Readonly<Record<string, (drive: Drive, ids: readonly number[]) => Promise<void>>> = {
		"deleted, saved and put back": async (drive, ids) => {
			await run(drive, { family: "shape", kind: "delete", slide: slide(drive, 1), shapes: ids })
			await saved(drive)
			expect(await drive.undo()).toMatchObject({ ok: true })
		},
		"cut, saved and pasted": async (drive, ids) => {
			const paste = await copied(drive, ids)

			await run(drive, { family: "shape", kind: "delete", slide: slide(drive, 1), shapes: ids })
			await saved(drive)
			await paste(1)
		},
		"duplicated, the originals deleted": async (drive, ids) => {
			await run(drive, { family: "shape", kind: "duplicate", slide: slide(drive, 1), shapes: ids, dx: 0, dy: 0 })
			await run(drive, { family: "shape", kind: "delete", slide: slide(drive, 1), shapes: ids })
		}
	}

	for (const [what, edit] of Object.entries(kept))
		it(`${what}, their page takes another master after a save`, async () => {
			const drive = await open()

			await edit(
				drive,
				shapes(drive, 1).map(({ id }) => id)
			)
			await saved(drive)

			const before = fills(shapes(drive, 1))

			await run(drive, { family: "slide", kind: "setLayout", slide: slide(drive, 1), layout: node(drive, 0).parent as SlideRef })

			expect(fills(shapes(await open(await saved(drive)), 1))).toEqual(before)
		})

	it("in a group copied before its save, pasted after it on a page of another master", async () => {
		const drive = await open()

		await run(drive, {
			family: "shape",
			kind: "group",
			slide: slide(drive, 1),
			shapes: shapes(drive, 1).map(({ id }) => id),
			name: "Group"
		})

		const paste = await copied(drive, [shapes(drive, 1)[0]?.id ?? 0])

		await saved(drive)
		await paste(0)

		expect(fills(shapes(await open(await saved(drive)), 0))).toEqual(fills(shapes(drive, 1)))
	})
})
