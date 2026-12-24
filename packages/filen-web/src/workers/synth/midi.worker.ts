/// <reference lib="webworker" />
import { BasicMIDI, BasicSample, SoundBankLoader, SpessaSynthProcessor, SpessaSynthSequencer, type BasicSoundBank } from "spessasynth_core"
import { MIDI_MAX_EVENTS, midiEventCount, synthCap } from "@filen/shared"
import { SampleBudget } from "@/workers/synth/sampleBudget"
import {
	SYNTH_SOURCE_ERROR,
	SynthSourceLost,
	SynthUnsupported,
	serveSynth,
	type SynthRequest,
	type SynthResponse
} from "@/workers/synth/protocol"

// MIDI songs rendered by spessasynth with the bundled SoundFont, started by the remux worker for MIDI playback and
// analysis. The bank is fetched and parsed once per worker and kept across songs; its samples decode lazily under a
// budget the worker's renderers share, released when a renderer closes. Each song is parsed once per file key, with
// the sound bank an RMI carries, and each renderer plays it on a synthesizer of its own.

const scope = self as unknown as DedicatedWorkerGlobalScope

// Decoded sample data the worker keeps alive, in bytes, a cap no decode passes; the renderers' caches share it out
// between those open, and what a closed one decoded goes with it, but for the samples another open renderer holds.
const DECODED_SAMPLE_BUDGET = 32 * 1024 * 1024
// The most a single compressed sample may decode to.
const MAX_SAMPLE_BYTES = 8 * 1024 * 1024
// The id an RMI's own bank is added under, ahead of the bundled one; not spessasynth's own embedded id, which its
// sequencer clears and parses again for every song it loads.
const SONG_BANK = "song"
const VOICE_CAP = 128
// After the last event, the notes' release rings on this long.
const RELEASE_SECONDS = 2
const QUANTUM = 128
const MIDI_CAP = synthCap("midi")

interface Song {
	midi: BasicMIDI
	// An RMI's own sound bank, parsed once for every renderer of the song, and the bank offset it is played at.
	bank: BasicSoundBank | null
	bankOffset: number
}

interface Renderer {
	synth: SpessaSynthProcessor
	sequencer: SpessaSynthSequencer
	sampleRate: number
	// Seconds: the song's own length, and where the next render starts.
	song: number
	position: number
	left: Float32Array
	right: Float32Array
}

const songs = new Map<string, Song>()
const renderers = new Map<number, Renderer>()
let nextHandle = 1
let bank: Promise<BasicSoundBank> | null = null
let bankUrl: string | null = null

// The parse itself stops at the cap too, so no file gets past it whatever the count above makes of it.
BasicMIDI.maxEvents = MIDI_MAX_EVENTS
// A compressed sample (an RMI's own bank's, as the bundled one's) whose pages allow it to decode past this is not decoded
// at all: a Vorbis stream could otherwise ask for gigabytes. It also bounds the Vorbis decoder's own heap, which grows
// to about 2.3 times its largest output and never shrinks.
BasicSample.maxDecodedBytes = MAX_SAMPLE_BYTES
// And none decodes unless what is held decoded, with its bound, stays within the budget.
BasicSample.admitDecode = bytes => budget.admit(bytes)

const budget = new SampleBudget(DECODED_SAMPLE_BUDGET, () => [...renderers.values()].map(renderer => renderer.synth))

function loadBank(url: string): Promise<BasicSoundBank> {
	bankUrl = url
	bank ??= fetch(url).then(
		async response => {
			if (!response.ok) {
				throw new SynthSourceLost(`the SoundFont answered ${String(response.status)}`)
			}

			return SoundBankLoader.fromArrayBuffer(await response.arrayBuffer())
		},
		(error: unknown) => {
			throw new SynthSourceLost(error instanceof Error ? error.message : String(error))
		}
	)
	// A failed fetch is tried again by the next open.
	bank.catch(() => {
		bank = null
	})

	return bank
}

// Parses the song once for every renderer of its key, and answers its length (with the release tail) without one.
function load(key: string, data: ArrayBuffer): { duration: number } {
	if (data.byteLength > MIDI_CAP) {
		throw new SynthUnsupported("larger than the MIDI player reads")
	}

	const bytes = new Uint8Array(data)
	// Counted before anything is parsed: a song past the cap is refused at the cost of one walk.
	const events = midiEventCount(bytes, MIDI_MAX_EVENTS)

	if (events === null) {
		throw new SynthUnsupported("not a MIDI file this player reads")
	}

	if (events > MIDI_MAX_EVENTS) {
		throw new SynthUnsupported(`more than ${String(MIDI_MAX_EVENTS)} events`)
	}

	let midi: BasicMIDI

	try {
		midi = BasicMIDI.fromArrayBuffer(data)
	} catch (error) {
		throw new SynthUnsupported(error instanceof Error ? error.message : String(error))
	}

	// A header dividing a beat into 0 ticks makes the song endless.
	if (!Number.isFinite(midi.duration) || midi.duration < 0) {
		throw new SynthUnsupported("the song has no length")
	}

	let bank: BasicSoundBank | null = null

	if (midi.embeddedSoundBank !== undefined) {
		try {
			bank = SoundBankLoader.fromArrayBuffer(midi.embeddedSoundBank)
		} catch (error) {
			throw new SynthUnsupported(error instanceof Error ? error.message : String(error))
		}

		// Taken here: the sequencer would otherwise parse it again for each renderer.
		delete midi.embeddedSoundBank
	}

	songs.set(key, { midi, bank, bankOffset: midi.bankOffset })

	return { duration: midi.duration + RELEASE_SECONDS }
}

async function open(key: string, sampleRate: number): Promise<{ handle: number }> {
	const song = songs.get(key)

	if (song === undefined) {
		throw new SynthSourceLost("the song was unloaded")
	}

	if (bankUrl === null) {
		throw new SynthSourceLost("no sound bank")
	}

	const soundBank = await loadBank(bankUrl)

	const synth = new SpessaSynthProcessor(sampleRate, {
		decodedSampleBudget: Math.floor(DECODED_SAMPLE_BUDGET / (renderers.size + 1)),
		effectsEnabled: true
	})

	synth.setSystemParameter("voiceCap", VOICE_CAP)
	synth.soundBankManager.addSoundBank(soundBank, "main")

	if (song.bank !== null) {
		synth.soundBankManager.addSoundBank(song.bank, SONG_BANK, song.bankOffset)
		synth.soundBankManager.priorityOrder = [SONG_BANK, ...synth.soundBankManager.priorityOrder.filter(id => id !== SONG_BANK)]
	}

	await synth.ready

	const sequencer = new SpessaSynthSequencer(synth)

	// Sample 0 is song time 0, and the song plays once. Samples decode as notes first need them, not all up front.
	sequencer.skipToFirstNoteOn = false
	sequencer.loopCount = 0
	sequencer.preload = false
	sequencer.loadNewSongList([song.midi])
	sequencer.play()

	const handle = nextHandle++
	const length = sequencer.duration

	renderers.set(handle, {
		synth,
		sequencer,
		sampleRate,
		song: length,
		position: 0,
		left: new Float32Array(QUANTUM),
		right: new Float32Array(QUANTUM)
	})
	budget.share()

	return { handle }
}

// Drops a renderer, not destroying it (that destroys the sound bank every renderer shares), with the samples it
// decoded that no other renderer holds.
function close(handle: number): void {
	const renderer = renderers.get(handle)

	if (renderer === undefined) {
		return
	}

	renderers.delete(handle)

	const others = [...renderers.values()]

	renderer.synth.releaseDecodedSamples(sample => others.some(other => other.synth.holdsDecodedSample(sample)))
	budget.share()
}

function seek(renderer: Renderer, seconds: number): number {
	const position = Math.max(0, Math.min(seconds, renderer.song + RELEASE_SECONDS))

	// Resumed before it is moved, one that reached the song's end: moved while paused, it would go on from the next event
	// after the position, or from the start past the last one.
	if (renderer.sequencer.paused) {
		renderer.sequencer.play()
	}

	// The voices still sounding where the renderer was left would ring into the new position.
	renderer.synth.stopAll(true)
	// Inside the release tail the song stays at its end: nothing restarts.
	renderer.sequencer.currentTime = Math.min(position, renderer.song)
	renderer.position = position

	return position
}

function render(renderer: Renderer, frames: number): { data: ArrayBuffer; frames: number } {
	const left = Math.max(0, Math.round((renderer.song + RELEASE_SECONDS - renderer.position) * renderer.sampleRate))
	const count = Math.min(frames, left)
	const out = new Float32Array(count * 2)

	for (let done = 0; done < count; done += QUANTUM) {
		const quantum = Math.min(QUANTUM, count - done)

		renderer.left.fill(0)
		renderer.right.fill(0)

		// Past the song's last event too: its note-offs are due only once the time is past them, and the sequencer pauses
		// itself after them.
		renderer.sequencer.processTick()
		renderer.synth.process(renderer.left, renderer.right, 0, quantum)

		for (let i = 0; i < quantum; i++) {
			out[(done + i) * 2] = renderer.left[i] ?? 0
			out[(done + i) * 2 + 1] = renderer.right[i] ?? 0
		}
	}

	renderer.position += count / renderer.sampleRate

	return { data: out.buffer, frames: count }
}

async function answer(request: SynthRequest): Promise<Omit<SynthResponse, "id">> {
	switch (request.type) {
		case "bank":
			bankUrl = request.url

			return {}
		// libopenmpt's alone.
		case "init":
		case "probe":
			throw new SynthUnsupported(`${request.type} is the module synthesizer's`)
		case "load":
			return load(request.key, request.data)
		case "unload":
			songs.delete(request.key)

			return {}
		case "open":
			return open(request.key, request.sampleRate)
		case "close":
			close(request.handle)

			return {}
		default: {
			const renderer = renderers.get(request.handle)

			if (renderer === undefined) {
				return { error: SYNTH_SOURCE_ERROR }
			}

			return request.type === "seek" ? { position: seek(renderer, request.seconds) } : render(renderer, request.frames)
		}
	}
}

serveSynth(scope, answer)
