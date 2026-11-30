// One-off generator of the offline tray icons: each idle icon with a cloud-off glyph in its bottom-right corner, in
// the same sizes and formats. Its output in build/tray is committed; nothing runs it at build time. Self-contained,
// as Electron runs it transformed but unbundled, from packages/filen-desktop:
//   pnpm exec esbuild scripts/trayOfflineIcons.ts --platform=node --format=esm --outfile=/tmp/trayOfflineIcons.mjs
//   pnpm exec electron /tmp/trayOfflineIcons.mjs
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { app, BrowserWindow } from "electron"

const TRAY_DIR = path.resolve("build", "tray")

// lucide cloud-off (ISC), 24×24 viewBox, as lucide-react 1.61.0 ships it.
const CLOUD_OFF = [
	"M10.94 5.274A7 7 0 0 1 15.71 10h1.79a4.5 4.5 0 0 1 4.222 6.057",
	"M18.796 18.81A4.5 4.5 0 0 1 17.5 19H9A7 7 0 0 1 5.79 5.78",
	"m2 2 20 20"
]

// Runs in the hidden window: clears a disc in the bottom-right quarter and draws the glyph there. A template gets the
// glyph alone in solid black (macOS reads its alpha only). Any other icon gets an opaque badge, as its syncing and
// attention variants have: a grey disc with the glyph in white, which reads on light and dark taskbars alike.
const OVERLAY = `async (source, size, template, glyph) => {
	const image = new Image()
	image.src = source
	await image.decode()

	const canvas = document.createElement("canvas")
	canvas.width = size
	canvas.height = size

	const context = canvas.getContext("2d", { colorSpace: "srgb" })
	context.drawImage(image, 0, 0, size, size)

	context.globalCompositeOperation = "destination-out"
	context.beginPath()
	context.arc(0.75 * size, 0.75 * size, 0.3 * size, 0, 2 * Math.PI)
	context.fill()
	context.globalCompositeOperation = "source-over"

	if (!template) {
		context.fillStyle = "#6b6b6b"
		context.beginPath()
		context.arc(0.75 * size, 0.75 * size, 0.3 * size, 0, 2 * Math.PI)
		context.fill()
	}

	// The glyph centred on the disc: 0.5 × size alone, 0.4 × size inside a badge, with a heavier line to stay legible.
	const scale = template ? 0.5 : 0.4
	context.translate((0.75 - scale / 2) * size, (0.75 - scale / 2) * size)
	context.scale((scale * size) / 24, (scale * size) / 24)
	context.lineWidth = template ? 2 : 3
	context.lineCap = "round"
	context.lineJoin = "round"
	context.strokeStyle = template ? "#000000" : "#ffffff"

	for (const d of glyph) {
		context.stroke(new Path2D(d))
	}

	return canvas.toDataURL("image/png")
}`

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47])

function pngSize(png: Buffer): number {
	if (!png.subarray(0, 4).equals(PNG_MAGIC)) {
		throw new Error("not a PNG")
	}

	// IHDR's width, right after the signature and the chunk's length and type.
	return png.readUInt32BE(16)
}

async function overlay(window: BrowserWindow, png: Buffer, template: boolean): Promise<Buffer> {
	const size = pngSize(png)
	const source = `data:image/png;base64,${png.toString("base64")}`
	const result: unknown = await window.webContents.executeJavaScript(
		`(${OVERLAY})(${JSON.stringify(source)}, ${size}, ${template}, ${JSON.stringify(CLOUD_OFF)})`
	)

	if (typeof result !== "string" || !result.startsWith("data:image/png;base64,")) {
		throw new Error("the overlay returned no PNG")
	}

	return Buffer.from(result.slice("data:image/png;base64,".length), "base64")
}

interface IcoEntry {
	header: Buffer
	png: Buffer
}

// ICONDIR (6 bytes), then one 16-byte ICONDIRENTRY per image; every entry here holds PNG data.
function readIco(ico: Buffer): IcoEntry[] {
	const count = ico.readUInt16LE(4)

	return Array.from({ length: count }, (_, index) => {
		const header = ico.subarray(6 + index * 16, 6 + (index + 1) * 16)
		const length = header.readUInt32LE(8)
		const offset = header.readUInt32LE(12)

		return { header, png: ico.subarray(offset, offset + length) }
	})
}

function writeIco(entries: readonly IcoEntry[]): Buffer {
	const directory = Buffer.alloc(6 + entries.length * 16)
	let offset = directory.length

	directory.writeUInt16LE(0, 0)
	directory.writeUInt16LE(1, 2)
	directory.writeUInt16LE(entries.length, 4)

	entries.forEach(({ header, png }, index) => {
		const entry = Buffer.from(header)

		entry.writeUInt32LE(png.length, 8)
		entry.writeUInt32LE(offset, 12)
		entry.copy(directory, 6 + index * 16)
		offset += png.length
	})

	return Buffer.concat([directory, ...entries.map(entry => entry.png)])
}

const PNGS: readonly { from: string; to: string; template: boolean }[] = [
	{ from: "tray.png", to: "tray-offline.png", template: false },
	{ from: "trayTemplate.png", to: "trayOfflineTemplate.png", template: true },
	{ from: "trayTemplate@2x.png", to: "trayOfflineTemplate@2x.png", template: true }
]

async function generate(): Promise<void> {
	const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } })

	try {
		await window.loadURL("about:blank")

		for (const { from, to, template } of PNGS) {
			writeFileSync(path.join(TRAY_DIR, to), await overlay(window, readFileSync(path.join(TRAY_DIR, from)), template))
		}

		const entries: IcoEntry[] = []

		for (const { header, png } of readIco(readFileSync(path.join(TRAY_DIR, "tray.ico")))) {
			entries.push({ header, png: await overlay(window, png, false) })
		}

		writeFileSync(path.join(TRAY_DIR, "tray-offline.ico"), writeIco(entries))
	} finally {
		window.destroy()
	}
}

app.dock?.hide()

// Not a top-level await: Electron fires ready only once the main module has finished evaluating.
void app.whenReady().then(async () => {
	try {
		await generate()
		app.exit(0)
	} catch (error) {
		console.error(error)
		app.exit(1)
	}
})
