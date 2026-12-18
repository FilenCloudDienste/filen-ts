import { describe, expect, it } from "vitest"
import { parseDocxEditorCommand } from "@filen/office/core/docx/edit"
import {
	bulletPictureBytes,
	listDefineCommand,
	listDefineForm,
	listDefineKind,
	updateListLevel,
	validBullet
} from "@/features/preview/components/docxListDefine.logic"
import type { PreparedPicture } from "@/features/preview/lib/docxImages.logic"

describe("docx list definition dialogs", () => {
	it("makes a multilevel definition the editor parses, with the levels above where asked", () => {
		let form = listDefineForm("multilevel", "in")

		form = updateListLevel({ ...form, level: 2 }, { withAbove: true, format: "upperRoman", before: "§", after: "" })
		form = updateListLevel({ ...form, level: 1 }, { format: "bullet", bullet: "➤" })

		const command = listDefineCommand(form, "in")

		expect(command).not.toBeNull()
		expect(parseDocxEditorCommand(command ?? {})).toEqual(command)

		if (command?.type !== "list.define") throw new Error("no definition")

		expect(command.levels).toHaveLength(9)
		expect(command.levels[0]).toEqual({ format: "decimal", text: "%1.", start: 1, jc: "left", left: 720, hanging: 360 })
		expect(command.levels[1]).toMatchObject({ format: "bullet", text: "➤" })
		expect(command.levels[2]).toMatchObject({ format: "upperRoman", text: "§%1.%2.%3", left: 2160 })
	})

	it("refuses fields no level can hold", () => {
		const form = listDefineForm("numbered", "cm")

		expect(listDefineCommand(updateListLevel(form, { start: "40000" }), "cm")).toBeNull()
		expect(listDefineCommand(updateListLevel(form, { after: "%" }), "cm")).toBeNull()
		expect(listDefineCommand(updateListLevel(form, { before: "\t" }), "cm")).toBeNull()
		expect(listDefineCommand(updateListLevel(form, { after: "\ud800" }), "cm")).toBeNull()
		expect(listDefineCommand(updateListLevel(listDefineForm("multilevel", "cm"), { left: "x" }), "cm")).toBeNull()
		expect(listDefineCommand(updateListLevel(form, { format: "none", before: "Note", after: "" }), "cm")).toEqual({
			type: "list.define",
			levels: [{ format: "none", text: "Note", start: 1, jc: "left" }]
		})
	})

	it("takes one character as a bullet", () => {
		expect(validBullet("•")).toBe(true)
		expect(validBullet("😀")).toBe(true)
		expect(validBullet("✔️")).toBe(true)
		expect(validBullet("ab")).toBe(false)
		expect(validBullet("")).toBe(false)
		expect(validBullet("%")).toBe(false)
		expect(validBullet("\t")).toBe(false)
		expect(validBullet("\ud83d")).toBe(false)
		expect(validBullet("e\u0301")).toBe(false)
	})

	it("makes a picture bullet with its character for where the picture cannot show", () => {
		const form = updateListLevel(listDefineForm("bullet", "in"), { bullet: "★", picture: { handle: 4, url: "blob:picture" } })
		const command = listDefineCommand(form, "in")

		expect(command).toEqual({ type: "list.define", levels: [{ format: "bullet", text: "★", start: 1, jc: "left", picture: 4 }] })
		expect(parseDocxEditorCommand(command ?? {})).toEqual(command)
		// A level numbered instead keeps no picture.
		const numbered = listDefineCommand(
			updateListLevel(listDefineForm("multilevel", "in"), { picture: { handle: 4, url: "blob:picture" } }),
			"in"
		)

		expect(numbered?.type === "list.define" ? numbered.levels[0] : undefined).not.toHaveProperty("picture")
	})

	it("takes pictures the dialog shows as they are, an SVG as its PNG, and no others", () => {
		const picture = (format: PreparedPicture["info"]["format"], fallback?: Uint8Array): PreparedPicture => ({
			bytes: new Uint8Array([1]),
			info: { format, contentType: `image/${format}`, extension: format, width: 1, height: 1, dpiX: 96, dpiY: 96 },
			...(fallback === undefined ? {} : { fallback })
		})

		expect(bulletPictureBytes(picture("png"))).toEqual({ bytes: new Uint8Array([1]), contentType: "image/png" })
		expect(bulletPictureBytes(picture("gif"))).toEqual({ bytes: new Uint8Array([1]), contentType: "image/gif" })
		expect(bulletPictureBytes(picture("svg", new Uint8Array([2])))).toEqual({ bytes: new Uint8Array([2]), contentType: "image/png" })
		expect(bulletPictureBytes(picture("svg"))).toBeUndefined()
		expect(bulletPictureBytes(picture("emf"))).toBeUndefined()
		expect(bulletPictureBytes(picture("tiff"))).toBeUndefined()
	})

	it("reads the kind a request names", () => {
		expect(listDefineKind("bullet")).toBe("bullet")
		expect(listDefineKind("multilevel")).toBe("multilevel")
		expect(listDefineKind(undefined)).toBe("numbered")
		expect(listDefineKind("other")).toBe("numbered")
	})
})
