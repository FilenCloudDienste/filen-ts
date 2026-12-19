import { odpBytes, page } from "../../odpFixtures"
import { buildZip, text } from "../../zipBuilder"

// OpenDocument files carrying LibreOffice Basic libraries (Basic/script-lc.xml, each library's script-lb.xml and its
// modules' XML), for the macro tests and the end-to-end specs: a spreadsheet, a presentation and a text document,
// with the shapes, form buttons and event bindings a test writes.

export interface OdfMacroModule {
	readonly name: string
	// Basic source, LF line ends.
	readonly source: string
}

export interface OdfMacroLibrary {
	readonly name: string
	readonly modules?: readonly OdfMacroModule[]
	// A library linked from outside the document (library:link="true"): listed in script-lc.xml only.
	readonly linked?: boolean
}

export interface OdfMacroFixture {
	readonly libraries: readonly OdfMacroLibrary[]
}

const LIBRARY_NS = 'xmlns:library="http://openoffice.org/2000/library"'
const MODULE_NS = 'xmlns:script="http://openoffice.org/2000/script"'

const ODF_NS = [
	'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
	'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
	'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
	'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
	'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
	'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
	'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
	'xmlns:xlink="http://www.w3.org/1999/xlink"',
	'xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0"',
	'xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0"',
	'xmlns:dom="http://www.w3.org/2001/xml-events"',
	'xmlns:ooo="http://openoffice.org/2004/office"'
].join(" ")

function escaped(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

// The Basic/ entries of `libraries`.
function basicEntries(libraries: readonly OdfMacroLibrary[]): { readonly name: string; readonly data: Uint8Array }[] {
	const list = libraries
		.map(
			library =>
				`<library:library library:name="${escaped(library.name)}" library:link="${library.linked === true ? "true" : "false"}"/>`
		)
		.join("")
	const entries = [
		{
			name: "Basic/script-lc.xml",
			data: text(
				`<?xml version="1.0" encoding="UTF-8"?><library:libraries ${LIBRARY_NS} xmlns:xlink="http://www.w3.org/1999/xlink">${list}</library:libraries>`
			)
		}
	]

	for (const library of libraries) {
		if (library.linked === true) continue

		const modules = library.modules ?? []

		entries.push({
			name: `Basic/${library.name}/script-lb.xml`,
			data: text(
				`<?xml version="1.0" encoding="UTF-8"?><library:library ${LIBRARY_NS} library:name="${escaped(library.name)}" library:readonly="false" library:passwordprotected="false">${modules
					.map(module => `<library:element library:name="${escaped(module.name)}"/>`)
					.join("")}</library:library>`
			)
		})

		for (const module of modules) {
			entries.push({
				name: `Basic/${library.name}/${module.name}.xml`,
				data: text(
					`<?xml version="1.0" encoding="UTF-8"?><script:module ${MODULE_NS} script:name="${escaped(module.name)}" script:language="StarBasic" script:moduleType="normal">${escaped(module.source)}</script:module>`
				)
			})
		}
	}

	return entries
}

// An office:event-listeners list binding `event` ("dom:click", "form:performaction", "dom:mouseover"…) to a Basic
// procedure of the document (`target`: Lib.Module.Proc).
export function basicListeners(event: string, target = "Standard.Module1.Main"): string {
	return `<office:event-listeners><script:event-listener script:language="ooo:script" script:event-name="${event}" xlink:href="vnd.sun.star.script:${escaped(target)}?language=Basic&amp;location=document" xlink:type="simple"/></office:event-listeners>`
}

function packageOf(mediaType: string, content: string, styles: string, libraries: readonly OdfMacroLibrary[]): Uint8Array {
	const basic = basicEntries(libraries)
	const manifest = `<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="${mediaType}"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>${basic.map(entry => `<manifest:file-entry manifest:full-path="${entry.name}" manifest:media-type="text/xml"/>`).join("")}</manifest:manifest>`

	return buildZip([
		{ name: "mimetype", data: text(mediaType), method: 0 },
		{ name: "content.xml", data: text(content) },
		{ name: "styles.xml", data: text(styles) },
		...basic,
		{ name: "META-INF/manifest.xml", data: text(manifest) }
	])
}

export interface OdsMacroFixture extends OdfMacroFixture {
	// table:table-row elements of the first sheet ("Sheet1").
	readonly rows?: string
	// The sheet's office:forms content (form:form elements).
	readonly forms?: string
	// table:shapes content: shapes and draw:control frames on the page.
	readonly shapes?: string
	// office:automatic-styles of content.xml (graphic styles of the shapes).
	readonly automatic?: string
	// The document's office:scripts content (document event listeners such as dom:load).
	readonly scripts?: string
}

export function macroOds(fixture: OdsMacroFixture): Uint8Array {
	const forms = fixture.forms === undefined ? "" : `<office:forms>${fixture.forms}</office:forms>`
	const shapes = fixture.shapes === undefined ? "" : `<table:shapes>${fixture.shapes}</table:shapes>`
	const content = `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${ODF_NS} office:version="1.3">${fixture.scripts === undefined ? "" : `<office:scripts>${fixture.scripts}</office:scripts>`}<office:automatic-styles>${fixture.automatic ?? ""}</office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Sheet1">${forms}${shapes}<table:table-column table:number-columns-repeated="6"/>${fixture.rows ?? "<table:table-row><table:table-cell/></table:table-row>"}</table:table></office:spreadsheet></office:body></office:document-content>`
	const styles = `<?xml version="1.0" encoding="UTF-8"?><office:document-styles ${ODF_NS} office:version="1.3"><office:styles><style:style style:name="Default" style:family="table-cell"/></office:styles></office:document-styles>`

	return packageOf("application/vnd.oasis.opendocument.spreadsheet", content, styles, fixture.libraries)
}

export interface OdpMacroFixture extends OdfMacroFixture {
	// The first slide's shapes (master page "M", 28 × 21 cm).
	readonly shapes: string
	readonly automatic?: string
}

export function macroOdp(fixture: OdpMacroFixture): Uint8Array {
	return odpBytes({
		body: page(fixture.shapes),
		...(fixture.automatic === undefined ? {} : { automatic: fixture.automatic }),
		extra: basicEntries(fixture.libraries).map(entry => ({ ...entry, mediaType: "text/xml" }))
	})
}

export interface OdtMacroFixture extends OdfMacroFixture {
	// The body's paragraphs, as plain text.
	readonly paragraphs: readonly string[]
	// Markup after them: paragraphs holding shapes and draw:control frames.
	readonly body?: string
	// The body's office:forms content (form:form elements).
	readonly forms?: string
	// office:automatic-styles of content.xml (graphic styles of the shapes).
	readonly automatic?: string
}

export function macroOdt(fixture: OdtMacroFixture): Uint8Array {
	const paragraphs = fixture.paragraphs.map(paragraph => `<text:p>${escaped(paragraph)}</text:p>`).join("")
	const forms = fixture.forms === undefined ? "" : `<office:forms>${fixture.forms}</office:forms>`
	const content = `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${ODF_NS} office:version="1.3"><office:automatic-styles>${fixture.automatic ?? ""}</office:automatic-styles><office:body><office:text>${forms}${paragraphs}${fixture.body ?? ""}</office:text></office:body></office:document-content>`
	const styles = `<?xml version="1.0" encoding="UTF-8"?><office:document-styles ${ODF_NS} office:version="1.3"><office:styles/></office:document-styles>`

	return packageOf("application/vnd.oasis.opendocument.text", content, styles, fixture.libraries)
}
