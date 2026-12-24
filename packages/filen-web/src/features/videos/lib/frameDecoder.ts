import type { DecoderSetup } from "@filen/shared/videos"

// The browser's decoder for a file's keyframes, as the frame worker configures it and as the page asks about it.

export function decoderConfig(setup: DecoderSetup): VideoDecoderConfig {
	return {
		codec: setup.codec,
		codedWidth: setup.codedWidth,
		codedHeight: setup.codedHeight,
		optimizeForLatency: true,
		...(setup.description === null ? {} : { description: setup.description })
	}
}

// Configuration → the browser's answer, asked once per session.
const answers = new Map<string, Promise<boolean>>()

async function ask(setup: DecoderSetup): Promise<boolean> {
	try {
		return (await VideoDecoder.isConfigSupported(decoderConfig(setup))).supported === true
	} catch {
		// No WebCodecs, or a configuration it does not parse.
		return false
	}
}

// Whether this browser decodes such keyframes: a local question, no read of the file.
export function decodesFrames(setup: DecoderSetup): Promise<boolean> {
	const key = [setup.codec, setup.codedWidth, setup.codedHeight, setup.description ?? ""].join(":")
	let answer = answers.get(key)

	if (answer === undefined) {
		answer = ask(setup)
		answers.set(key, answer)
	}

	return answer
}
