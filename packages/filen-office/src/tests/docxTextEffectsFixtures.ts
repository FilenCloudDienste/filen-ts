import { buildDocx } from "./docxSynthetic"

// Word's Text Effects and WordArt styles (w14 run properties, MS-DOCX §2.6) as Word writes them.

export const SHADOW =
	'<w14:shadow w14:blurRad="38100" w14:dist="19050" w14:dir="2700000" w14:sx="100000" w14:sy="100000" w14:kx="0" w14:ky="0" w14:algn="tl">' +
	'<w14:srgbClr w14:val="000000"><w14:alpha w14:val="60000"/></w14:srgbClr></w14:shadow>'
export const OUTLINE =
	'<w14:textOutline w14:w="9525" w14:cap="flat" w14:cmpd="sng" w14:algn="ctr"><w14:solidFill><w14:srgbClr w14:val="FF0000"/></w14:solidFill>' +
	'<w14:prstDash w14:val="solid"/><w14:round/></w14:textOutline>'
export const GRADIENT =
	'<w14:textFill><w14:gradFill><w14:gsLst><w14:gs w14:pos="100000"><w14:srgbClr w14:val="00FF00"><w14:lumMod w14:val="50000"/></w14:srgbClr></w14:gs>' +
	'<w14:gs w14:pos="0"><w14:srgbClr w14:val="0000FF"/></w14:gs></w14:gsLst><w14:lin w14:ang="5400000" w14:scaled="0"/></w14:gradFill></w14:textFill>'
export const GLOW = '<w14:glow w14:rad="63500"><w14:srgbClr w14:val="FFC000"><w14:alpha w14:val="40000"/></w14:srgbClr></w14:glow>'
export const REFLECTION =
	'<w14:reflection w14:blurRad="6350" w14:stA="55000" w14:stPos="0" w14:endA="300" w14:endPos="45500" w14:dist="0" w14:dir="5400000"/>'

export function docx(rPr: string): Uint8Array {
	return buildDocx({ body: `<w:p><w:r><w:rPr>${rPr}</w:rPr><w:t>Fancy</w:t></w:r><w:r><w:t> plain</w:t></w:r></w:p>` })
}
