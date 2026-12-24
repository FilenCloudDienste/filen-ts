import { AudioSample } from "mediabunny"
import { isMidiHead, synthCap, type AudioSynthKind } from "@filen/shared"
import { BLOCK_BYTES } from "@filen/shared/videos"
import { BlockCache } from "@/lib/media/blockCache"
import { BLOCK_INPUT_PROFILES, type BlockInputProfile } from "@/lib/media/blockInput"
import { rangePortReader } from "@/lib/media/rangePort"
import { REMUX_WORKER_IDLE_MS, SourceReadError, SYNTH_HEAD_BYTES, type RemuxStats } from "@/lib/media/remuxTypes"
import soundFontUrl from "@/assets/soundfonts/GeneralUser-GS-2.0.3.sf3?url"
import MidiWorker from "@/workers/synth/midi.worker.ts?worker"
import ModuleWorker from "@/workers/synth/module.worker.ts?worker"
import { compileLibopenmpt } from "@/workers/synth/libopenmptWasm"
import { NestedWorker } from "@/workers/nestedWorker"
import { AudioUnsupportedError, openAudioInput, type AudioInput } from "@/workers/remux/audioInput"
import type { SampleItem, SampleReader } from "@/workers/remux/audioTranscode"
import { SYNTH_SOURCE_ERROR, SYNTH_UNSUPPORTED_PREFIX, type SynthRequest, type SynthResponse } from "@/workers/synth/protocol"

// Audio a synthesizer renders rather than a decoder decodes: tracker modules (libopenmpt) and MIDI (spessasynth). The file
// is read whole once, into one buffer per file key that the player's input and the crossfade analysis's share while
// either is open; each reader renders the song on its own in the nested synthesizer worker.

export interface SynthHint {
	kind: AudioSynthKind
	// The file's identity: inputs of the same key share its bytes.
	key: string
}

const SAMPLE_RATE = 48_000
const CHANNELS = 2
// Frames per render: about 85 ms, a few dozen messages a second of playback at most.
const RENDER_FRAMES = 4096
// How long a synthesizer may take before it is taken for stuck and dropped (Retry starts another): a load parses the
// file and works out its length, an open builds a renderer (decoding a module's samples, or fetching the MIDI
// synthesizer's sound bank on its first), a seek or a render is a fraction of a second's work.
const LOAD_TIMEOUT_MS = 20_000
const OPEN_TIMEOUT_MS: Readonly<Record<AudioSynthKind, number>> = { module: 20_000, midi: 60_000 }
const RENDER_TIMEOUT_MS = 5_000
const PROBE_TIMEOUT_MS = 5_000

// A wasm heap never shrinks: an instance whose heap grew past this is replaced, new files going to a fresh one while
// what it holds plays on there until its inputs close, which a playlist of modules otherwise never lets happen.
const RECYCLE_HEAP_BYTES = 96 * 1024 * 1024

// The buffer behind `bytes`, transferable as it is when they span it whole (a range read hands its bytes over that
// way), else a copy of them.
export function standalone(bytes: Uint8Array): ArrayBuffer {
	return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
		? bytes.buffer
		: bytes.slice().buffer
}

// A file key the synthesizer worker holds, and how many inputs use it there.
interface Held {
	worker: Worker
	users: number
	// Settles once the bytes are in the worker, with the song's length: a second input opens only after.
	loaded: Promise<number>
}

// What a new instance is told before anything else.
type Setup = () => Promise<SynthRequest>

// A file as the synthesizer reads it: its first bytes, checked before the whole of it is taken.
interface SynthSource {
	size: number
	head(): Promise<Uint8Array>
	read(): Promise<Uint8Array>
}

class Synth {
	public readonly kind: AudioSynthKind
	public readonly nested: NestedWorker<SynthRequest, SynthResponse>
	private readonly held = new Map<string, Held>()
	// A renderer a closed reader left, by key: the next reader of the key seeks it rather than opening another, which
	// would parse the song again (and, for a module, decode every sample). One per key, so it costs one renderer.
	private readonly parked = new Map<string, { worker: Worker; handle: number }>()
	// What a new instance is told first (the compiled libopenmpt, the MIDI synthesizer's sound bank), and each
	// instance's telling.
	private readonly setup: Setup
	private readonly told = new WeakMap<Worker, Promise<void>>()

	public constructor(kind: AudioSynthKind, spawn: () => Worker, name: string, setup: Setup) {
		this.kind = kind
		this.setup = setup
		this.nested = new NestedWorker(spawn, {
			name,
			idleMs: REMUX_WORKER_IDLE_MS,
			acknowledges: true,
			toError: message =>
				message.startsWith(SYNTH_UNSUPPORTED_PREFIX)
					? new AudioUnsupportedError(message.slice(SYNTH_UNSUPPORTED_PREFIX.length))
					: message === SYNTH_SOURCE_ERROR
						? new SourceReadError(new Error(`the ${name} lost the file`))
						: new Error(message),
			// A crash or a trap in the synthesizer is the source's failure to the player: Retry starts a fresh one.
			toLostError: message => new SourceReadError(new Error(message))
		})
	}

	// Tells a new instance its setup before anything else is asked of it (answered in order).
	private tell(worker: Worker): Promise<void> {
		let telling = this.told.get(worker)

		if (telling === undefined) {
			telling = this.setup().then(
				request => {
					this.nested.request(worker, request).catch(() => undefined)
				},
				(error: unknown) => {
					// The next user tells it again.
					this.told.delete(worker)

					throw error
				}
			)
			this.told.set(worker, telling)
		}

		return telling
	}

	// The worker holding `key`'s bytes, loaded from `source` when it does not yet (or no longer: a worker that failed
	// took them with it), and the song's length. A file of more than a block is read whole only once its head reads as
	// the synthesizer's (a camcorder's `.mod` never is). Balanced by one release.
	public async acquire(key: string, source: SynthSource): Promise<{ worker: Worker; duration: number }> {
		// The instance holding the key's bytes, though it was retired since: another input of the key (the crossfade
		// analysis of the playing track) is served there rather than loading the file into a second heap.
		const holding = this.held.get(key)?.worker
		const worker = holding !== undefined && this.nested.join(holding) ? holding : this.nested.acquire()
		let counted = false

		try {
			await this.tell(worker)

			// Looked up once told: an input of the same key that came meanwhile may have started its load.
			let entry = this.held.get(key)

			counted = true

			if (entry?.worker === worker) {
				entry.users++
			} else {
				const load = async (): Promise<number> => {
					await this.sniff(worker, await source.head(), source.size)

					const data = standalone(await source.read())
					const loaded = await this.nested.request(worker, { type: "load", key, data }, [data], LOAD_TIMEOUT_MS)
					const { duration } = loaded

					this.recycle(worker, loaded)

					if (duration === undefined || !Number.isFinite(duration) || duration <= 0) {
						throw new AudioUnsupportedError("the song has no length")
					}

					return duration
				}

				entry = { worker, users: 1, loaded: load() }
				this.held.set(key, entry)
			}

			return { worker, duration: await entry.loaded }
		} catch (error) {
			if (counted) {
				this.release(key, worker)
			} else {
				this.nested.release(worker)
			}

			throw error
		}
	}

	// Whether a file of `size` bytes whose first bytes are `head` is one this synthesizer reads, from the head alone.
	public async reads(head: Uint8Array, size: number): Promise<boolean> {
		if (this.kind === "midi") {
			return isMidiHead(head)
		}

		const worker = this.nested.acquire()

		try {
			await this.tell(worker)

			return await this.probe(worker, head, size)
		} finally {
			this.nested.release(worker)
		}
	}

	private async probe(worker: Worker, head: Uint8Array, size: number): Promise<boolean> {
		const copy = head.slice().buffer
		const { found } = await this.nested.request(worker, { type: "probe", head: copy, size }, [copy], PROBE_TIMEOUT_MS)

		return found === true
	}

	private async sniff(worker: Worker, head: Uint8Array, size: number): Promise<void> {
		if (!(this.kind === "midi" ? isMidiHead(head) : await this.probe(worker, head, size))) {
			throw new AudioUnsupportedError(this.kind === "midi" ? "not a MIDI file" : "not a module libopenmpt reads")
		}
	}

	// A renderer for `key` in `worker`: the one a closed reader left, else a new one.
	public async renderer(worker: Worker, key: string): Promise<number> {
		const idle = this.parked.get(key)

		if (idle !== undefined) {
			this.parked.delete(key)

			if (idle.worker === worker) {
				return idle.handle
			}

			// Left in an instance since replaced: not this reader's.
			this.closeIn(idle.worker, idle.handle)
		}

		const response = await this.nested.request(worker, { type: "open", key, sampleRate: SAMPLE_RATE }, [], OPEN_TIMEOUT_MS[this.kind])

		if (response.handle === undefined) {
			throw new Error("the synthesizer opened no renderer")
		}

		this.recycle(worker, response)

		return response.handle
	}

	// Keeps a closed reader's renderer for the key's next reader, while the key is held there and none is kept yet;
	// closes it otherwise.
	public park(worker: Worker, key: string, handle: number): void {
		if (!this.nested.current(worker)) {
			return
		}

		const kept = this.parked.get(key)

		if (this.held.get(key)?.worker === worker && kept?.worker !== worker) {
			// One kept in an instance since replaced gives way.
			if (kept !== undefined) {
				this.closeIn(kept.worker, kept.handle)
			}

			this.parked.set(key, { worker, handle })

			return
		}

		this.closeIn(worker, handle)
	}

	private closeIn(worker: Worker, handle: number): void {
		if (!this.nested.current(worker)) {
			return
		}

		this.nested
			.request(worker, { type: "close", handle })
			.then(response => {
				this.recycle(worker, response)
			})
			.catch(() => undefined)
	}

	public release(key: string, worker: Worker): void {
		const held = this.held.get(key)

		if (held?.worker === worker && --held.users <= 0) {
			this.held.delete(key)

			const idle = this.parked.get(key)

			if (idle?.worker === worker) {
				this.parked.delete(key)
			}

			if (this.nested.current(worker)) {
				// Closed ahead of the unload, answered in order: the unload then finds nothing rendering.
				if (idle?.worker === worker) {
					this.nested.request(worker, { type: "close", handle: idle.handle }).catch(() => undefined)
				}

				this.nested
					.request(worker, { type: "unload", key })
					.then(response => {
						this.recycle(worker, response)
					})
					.catch(() => undefined)
			}
		}

		this.nested.release(worker)
	}

	// Retires an instance that answered a heap grown past RECYCLE_HEAP_BYTES: the next input starts a fresh one, and
	// this one ends with the inputs it has, a playing track and the next one prefetched alike.
	public recycle(worker: Worker, response: SynthResponse): void {
		if ((response.heap ?? 0) > RECYCLE_HEAP_BYTES) {
			this.nested.retire(worker)
		}
	}
}

const synths: Partial<Record<AudioSynthKind, Synth>> = {}

export function synthFor(kind: AudioSynthKind): Synth {
	if (kind === "module") {
		synths.module ??= new Synth(
			"module",
			() => new ModuleWorker({ name: "module-synth" }),
			"module synthesizer",
			async () => ({
				type: "init",
				wasm: await compileLibopenmpt()
			})
		)

		return synths.module
	}

	// The bundled SoundFont, same-origin: never fetched from anywhere else.
	synths.midi ??= new Synth(
		"midi",
		() => new MidiWorker({ name: "midi-synth" }),
		"MIDI synthesizer",
		() => Promise.resolve({ type: "bank", url: new URL(soundFontUrl, self.location.href).href })
	)

	return synths.midi
}

// The song from `time` on, rendered in RENDER_FRAMES chunks by a renderer of its own.
function synthReader(synth: Synth, worker: Worker, key: string, isCancelled: () => boolean): SampleReader {
	let opening: Promise<number> | null = null
	let closed = false

	const opened = (): Promise<number> => {
		opening ??= synth.renderer(worker, key)

		return opening
	}

	const chunk = async (timestamp: number): Promise<SampleItem | null> => {
		if (closed || isCancelled()) {
			return null
		}

		const id = await opened()
		const response = await synth.nested.request(worker, { type: "render", handle: id, frames: RENDER_FRAMES }, [], RENDER_TIMEOUT_MS)
		const frames = response.frames ?? 0

		if (frames === 0 || response.data === undefined) {
			return null
		}

		const sample = new AudioSample({
			data: response.data,
			format: "f32",
			numberOfChannels: CHANNELS,
			sampleRate: SAMPLE_RATE,
			timestamp
		})

		return { sample, timestamp, duration: frames / SAMPLE_RATE, type: "key" }
	}

	return {
		first: async time => {
			const id = await opened()
			// The renderer reports where it landed (a row boundary), which the first item's time is.
			const { position } = await synth.nested.request(worker, { type: "seek", handle: id, seconds: time }, [], RENDER_TIMEOUT_MS)

			return chunk(position ?? time)
		},
		next: item => chunk(item.timestamp + item.duration),
		close: () => {
			closed = true
			// Its renderer, once an open still under way lands, goes to the key's next reader or is closed: one no reader
			// holds would stay in the worker.
			opening
				?.then(handle => {
					synth.park(worker, key, handle)
				})
				.catch(() => undefined)

			return Promise.resolve()
		}
	}
}

// A synthesizer's input over the file `port` serves. Rejects with AudioUnsupportedError when the synthesizer does not
// read the file, and with SourceReadError when its bytes did not arrive.
export async function synthAudioInput(port: MessagePort, size: number, profile: BlockInputProfile, hint: SynthHint): Promise<AudioInput> {
	const reader = rangePortReader(port)
	const cache = new BlockCache(
		size,
		(start, end, signal) =>
			reader.readRange(start, end, signal).catch((error: unknown) => {
				throw signal.aborted ? error : new SourceReadError(error)
			}),
		BLOCK_INPUT_PROFILES[profile]
	)
	const synth = synthFor(hint.kind)
	let worker: Worker | null = null

	// Refused before a byte is read, whoever asks: the player, a playlist, the crossfade analysis.
	if (size === 0 || size > synthCap(hint.kind)) {
		reader.close()

		throw new AudioUnsupportedError(size === 0 ? "the file is empty" : `larger than the ${hint.kind} synthesizer reads`)
	}

	// A file within one block, read whole for its head (which costs the same download), until it is handed over.
	let whole: Uint8Array | null = null

	const close = (): void => {
		cache.abort()
		reader.close()
	}

	try {
		const acquired = await synth.acquire(hint.key, {
			size,
			head: async () => {
				if (size > BLOCK_BYTES) {
					return cache.readThrough(0, SYNTH_HEAD_BYTES)
				}

				whole = await cache.readThrough(0, size)

				return whole.subarray(0, SYNTH_HEAD_BYTES)
			},
			read: () => {
				const bytes = whole

				whole = null

				return bytes === null ? cache.readThrough(0, size) : Promise.resolve(bytes)
			}
		})

		worker = acquired.worker
		// The file's bytes are in the synthesizer: the port is not read again.
		close()

		const held = worker
		const { duration } = acquired

		let released = false

		return {
			info: { codec: hint.kind, sampleRate: SAMPLE_RATE, channels: CHANNELS, duration, header: null },
			cache,
			reader: (_stats: RemuxStats, isCancelled) => synthReader(synth, held, hint.key, isCancelled),
			close: () => {
				if (!released) {
					released = true
					synth.release(hint.key, held)
				}

				return Promise.resolve()
			}
		}
	} catch (error) {
		close()

		if (worker !== null) {
			synth.release(hint.key, worker)
		}

		throw error
	}
}

// The input playback and analysis read: a synthesizer's for a file the hint names one for, else the decoders'.
export function playbackAudioInput(port: MessagePort, size: number, profile: BlockInputProfile, hint?: SynthHint): Promise<AudioInput> {
	return hint === undefined ? openAudioInput(port, size, profile) : synthAudioInput(port, size, profile, hint)
}
