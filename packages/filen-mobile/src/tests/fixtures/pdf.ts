/** Builds small PDF files for tests that run the real pdf.js over them. */

/** Font object for form fields; `textAppearance` expects it as object 7. */
export const PDF_FONT = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"

/** Object N of the file is `objects[N - 1]`, and object 1 is the catalog. */
export function buildPdf(objects: string[]): Uint8Array<ArrayBuffer> {
	let body = "%PDF-1.7\n"
	const offsets: number[] = []

	objects.forEach((object, index) => {
		offsets.push(body.length)
		body += `${index + 1} 0 obj\n${object}\nendobj\n`
	})

	const xref = body.length

	body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
	body += offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
	body += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`

	return new Uint8Array(Buffer.from(body, "latin1"))
}

/** The drawn state of a text field, which pdf.js reads its displayed text from. */
export function textAppearance(text: string): string {
	const content = `/Tx BMC BT /Helv 12 Tf 2 5 Td (${text}) Tj ET EMC`

	return `<< /Type /XObject /Subtype /Form /BBox [0 0 250 20] /Resources << /Font << /Helv 7 0 R >> >> /Length ${content.length} >>\nstream\n${content}\nendstream`
}
