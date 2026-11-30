// What the one-off tray icon generators share: reading and writing .ico files, and a hidden window whose canvas draws
// an overlay script over each PNG. Bundled into each generator; nothing runs it at build time.
import { app, BrowserWindow } from "electron"

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47])
const DATA_URL = "data:image/png;base64,"

function pngSize(png: Buffer): number {
	if (!png.subarray(0, 4).equals(PNG_MAGIC)) {
		throw new Error("not a PNG")
	}

	// IHDR's width, right after the signature and the chunk's length and type.
	return png.readUInt32BE(16)
}

// `script` is an async function's source, called in the window as (source, size, template, ...args): `source` is the
// PNG as a data URL, `size` its width. It returns the new PNG as a data URL.
export async function overlay(
	window: BrowserWindow,
	script: string,
	png: Buffer,
	template: boolean,
	args: readonly unknown[] = []
): Promise<Buffer> {
	const parameters = [`${DATA_URL}${png.toString("base64")}`, pngSize(png), template, ...args].map(value => JSON.stringify(value))
	const result: unknown = await window.webContents.executeJavaScript(`(${script})(${parameters.join(", ")})`)

	if (typeof result !== "string" || !result.startsWith(DATA_URL)) {
		throw new Error("the overlay returned no PNG")
	}

	return Buffer.from(result.slice(DATA_URL.length), "base64")
}

export interface IcoEntry {
	header: Buffer
	png: Buffer
}

// ICONDIR (6 bytes), then one 16-byte ICONDIRENTRY per image; every entry here holds PNG data.
export function readIco(ico: Buffer): IcoEntry[] {
	const count = ico.readUInt16LE(4)

	return Array.from({ length: count }, (_, index) => {
		const header = ico.subarray(6 + index * 16, 6 + (index + 1) * 16)
		const length = header.readUInt32LE(8)
		const offset = header.readUInt32LE(12)

		return { header, png: ico.subarray(offset, offset + length) }
	})
}

export function writeIco(entries: readonly IcoEntry[]): Buffer {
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

// Every image of an .ico through the overlay, in the same sizes.
export async function overlayIco(window: BrowserWindow, script: string, ico: Buffer, args: readonly unknown[] = []): Promise<Buffer> {
	const entries: IcoEntry[] = []

	for (const { header, png } of readIco(ico)) {
		entries.push({ header, png: await overlay(window, script, png, false, args) })
	}

	return writeIco(entries)
}

// Runs `generate` with a hidden window once Electron is ready, then exits with its outcome.
export function runInHiddenWindow(generate: (window: BrowserWindow) => Promise<void>): void {
	app.dock?.hide()

	// Not a top-level await: Electron fires ready only once the main module has finished evaluating.
	void app.whenReady().then(async () => {
		const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } })

		try {
			await window.loadURL("about:blank")
			await generate(window)
			window.destroy()
			app.exit(0)
		} catch (error) {
			console.error(error)
			window.destroy()
			app.exit(1)
		}
	})
}
