import { utf8 } from "./objects"

// The PDF/A parts and conformance levels the writer produces: level B (visual appearance) of PDF/A-2 and PDF/A-3.
export type PdfAConformance = "2b" | "3b"

// What an archival export writes: PDF/A-2b keeps transparency and OpenType fonts, and embeds no files (PDF/A-3).
export const ARCHIVAL_PDFA: PdfAConformance = "2b"

// The PDF/A extension schema (ISO 19005-1 §6.7.8, kept by parts 2 and 3) describing pdfuaid:part.
const PDFUA_EXTENSION =
	'<rdf:Description rdf:about="" xmlns:pdfaExtension="http://www.aiim.org/pdfa/ns/extension/" xmlns:pdfaSchema="http://www.aiim.org/pdfa/ns/schema#" xmlns:pdfaProperty="http://www.aiim.org/pdfa/ns/property#">\n' +
	'<pdfaExtension:schemas><rdf:Bag><rdf:li rdf:parseType="Resource">\n' +
	"<pdfaSchema:schema>PDF/UA Universal Accessibility Schema</pdfaSchema:schema>\n" +
	"<pdfaSchema:namespaceURI>http://www.aiim.org/pdfua/ns/id/</pdfaSchema:namespaceURI>\n" +
	"<pdfaSchema:prefix>pdfuaid</pdfaSchema:prefix>\n" +
	'<pdfaSchema:property><rdf:Seq><rdf:li rdf:parseType="Resource">\n' +
	"<pdfaProperty:name>part</pdfaProperty:name>\n" +
	"<pdfaProperty:valueType>Integer</pdfaProperty:valueType>\n" +
	"<pdfaProperty:category>internal</pdfaProperty:category>\n" +
	"<pdfaProperty:description>Indicates which part of ISO 14289 the file conforms to</pdfaProperty:description>\n" +
	"</rdf:li></rdf:Seq></pdfaSchema:property>\n" +
	"</rdf:li></rdf:Bag></pdfaExtension:schemas>\n" +
	"</rdf:Description>\n"

// The document's XMP metadata stream (ISO 32000-1 §14.3.2; ISO 16684-1): title, author, subject, keywords and
// producer as the Info dictionary has them (§14.3.3: dc:creator, dc:description, pdf:Keywords), and for tagged
// output the PDF/UA identification ISO 14289-1 §5 requires (pdfuaid:part). A PDF/A file (ISO 19005-2 and -3)
// adds its identification (pdfaid:part, pdfaid:conformance), the modification and metadata dates the Info
// dictionary's ModDate matches, and an extension schema for pdfuaid, which is not one of PDF/A's predefined schemas.
export function xmpMetadata(options: {
	readonly title: string | undefined
	readonly author?: string | undefined
	readonly subject?: string | undefined
	readonly keywords?: string | undefined
	// The Info dictionary's CreationDate (§14.3.3: xmp:CreateDate); none in deterministic output.
	readonly created?: Date | undefined
	readonly lang: string | undefined
	readonly pdfua: boolean
	readonly pdfa?: PdfAConformance | undefined
}): Uint8Array {
	const title =
		options.title === undefined
			? ""
			: `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(options.title)}</rdf:li></rdf:Alt></dc:title>\n`
	const author =
		options.author === undefined ? "" : `<dc:creator><rdf:Seq><rdf:li>${escapeXml(options.author)}</rdf:li></rdf:Seq></dc:creator>\n`
	const subject =
		options.subject === undefined
			? ""
			: `<dc:description><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(options.subject)}</rdf:li></rdf:Alt></dc:description>\n`
	const keywords = options.keywords === undefined ? "" : `<pdf:Keywords>${escapeXml(options.keywords)}</pdf:Keywords>\n`
	const language =
		options.lang === undefined ? "" : `<dc:language><rdf:Bag><rdf:li>${escapeXml(options.lang)}</rdf:li></rdf:Bag></dc:language>\n`
	// ISO 8601 to the second in UTC, as the Info date is written.
	const instant = options.created === undefined ? undefined : options.created.toISOString().replace(/\.\d+Z$/u, "Z")
	const pdfa = options.pdfa
	const created =
		instant === undefined
			? ""
			: `<xmp:CreateDate>${instant}</xmp:CreateDate>\n` +
				(pdfa === undefined ? "" : `<xmp:ModifyDate>${instant}</xmp:ModifyDate>\n<xmp:MetadataDate>${instant}</xmp:MetadataDate>\n`)
	const pdfua = options.pdfua ? "<pdfuaid:part>1</pdfuaid:part>\n" : ""
	const pdfaid =
		pdfa === undefined
			? ""
			: `<pdfaid:part>${pdfa.charAt(0)}</pdfaid:part>\n<pdfaid:conformance>${pdfa.charAt(1).toUpperCase()}</pdfaid:conformance>\n`
	const extension = pdfa !== undefined && options.pdfua ? PDFUA_EXTENSION : ""

	return utf8(
		'<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>\n' +
			'<x:xmpmeta xmlns:x="adobe:ns:meta/">\n' +
			'<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n' +
			'<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" xmlns:xmp="http://ns.adobe.com/xap/1.0/">\n' +
			"<dc:format>application/pdf</dc:format>\n" +
			title +
			author +
			subject +
			language +
			keywords +
			"<pdf:Producer>Filen</pdf:Producer>\n" +
			created +
			pdfua +
			pdfaid +
			"</rdf:Description>\n" +
			extension +
			"</rdf:RDF>\n</x:xmpmeta>\n" +
			'<?xpacket end="w"?>'
	)
}

// XML character data: markup characters escaped, and characters XML 1.0 forbids dropped (a title holds only
// what the document said; a forbidden control character has no XML form).
function escapeXml(text: string): string {
	return text
		.replace(/[^\t\n\r -\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
}
