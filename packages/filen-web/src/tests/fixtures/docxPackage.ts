import { strToU8, zipSync } from "fflate"

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
const R = "http://schemas.openxmlformats.org/package/2006/relationships"
const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

export function documentXml(body: string): string {
	return `<w:document xmlns:w="${W}" xmlns:r="${OFFICE}"><w:body>${body}</w:body></w:document>`
}

function relationships(targets: Readonly<Record<string, string>>): string {
	const entries = Object.entries(targets).map(
		([type, target], index) =>
			`<Relationship Id="rId${String(index + 1)}" Type="${OFFICE}/${type}" Target="${target}"${target.includes("://") ? ' TargetMode="External"' : ""}/>`
	)

	return `<Relationships xmlns="${R}">${entries.join("")}</Relationships>`
}

// A small Word package without [Content_Types].xml: the engine refuses it and docx-preview reads it. `parts` adds to or
// replaces its parts, `related` names the main part's relationships ({ styles: "styles.xml" }).
export function barePackage(
	parts: Readonly<Record<string, string | Uint8Array>> = {},
	related: Readonly<Record<string, string>> = {}
): Uint8Array {
	const all = {
		"_rels/.rels": relationships({ officeDocument: "word/document.xml" }),
		"word/_rels/document.xml.rels": relationships(related),
		"word/document.xml": documentXml("<w:p><w:r><w:t>Hello doc</w:t></w:r></w:p>"),
		...parts
	}

	return zipSync(Object.fromEntries(Object.entries(all).map(([name, data]) => [name, typeof data === "string" ? strToU8(data) : data])), {
		level: 1
	})
}

// The offsets of `name`'s central record in a zip without a comment.
function centralRecord(zip: Uint8Array, name: string): number {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
	let at = view.getUint32(zip.length - 6, true)

	while (view.getUint32(at, true) === 0x02014b50) {
		const length = view.getUint16(at + 28, true)

		if (new TextDecoder().decode(zip.subarray(at + 46, at + 46 + length)) === name) {
			return at
		}

		at += 46 + length + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
	}

	throw new Error(`no entry ${name}`)
}

// The same package with `name` declaring `size` bytes instead of what it inflates to.
export function understated(zip: Uint8Array, name: string, size: number): Uint8Array {
	const out = zip.slice()
	const view = new DataView(out.buffer)
	const at = centralRecord(out, name)

	view.setUint32(at + 24, size, true)
	view.setUint32(view.getUint32(at + 42, true) + 22, size, true)

	return out
}

// The same package with a wrong checksum for `name`.
export function mischecksummed(zip: Uint8Array, name: string): Uint8Array {
	const out = zip.slice()
	const view = new DataView(out.buffer)
	const at = centralRecord(out, name)

	view.setUint32(at + 16, view.getUint32(at + 16, true) ^ 1, true)

	return out
}
