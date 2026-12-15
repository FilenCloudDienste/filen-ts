// A stand-in for filen-cloud-files.exe that speaks its protocol on real pipes, for tests that spawn a process:
// `node fakeCloudFilesHelper.ts [--crash-after <n>] [--resume]`. It holds one root in memory, writes a status event on
// every change and a log line to stderr per request, and exits 0 on shutdown or at the end of its input. With
// --crash-after it exits 3 instead of answering request n+1; with --resume a register answers serving, resumed.
import process from "node:process"

const args = process.argv.slice(2)
const crashAfter = args.includes("--crash-after") ? Number(args[args.indexOf("--crash-after") + 1]) : Infinity
const resume = args.includes("--resume")

let held: { userId: string; root: string; serving: boolean } | null = null
let answered = 0
let buffer = ""

function write(message: object): void {
	process.stdout.write(`${JSON.stringify(message)}\n`)
}

// After what was written reached the pipe.
function exit(code: number): void {
	process.stdout.write("", () => {
		process.exit(code)
	})
}

function status(): void {
	write({
		t: "status",
		state: held === null ? "idle" : held.serving ? "serving" : "registered",
		userId: held?.userId ?? null,
		root: held?.root ?? null,
		watching: held?.serving ?? false
	})
}

function reply(id: number, value: object): void {
	write({ t: "reply", id, ok: true, value })
}

function fail(id: number, code: string, message: string): void {
	write({ t: "reply", id, ok: false, error: { code, message } })
}

function handle(request: { t: string; id: number; userId?: string; root?: string }): void {
	// Answered by the reader, as the helper does: never a request of its own, so never counted.
	if (request.t === "network" || request.t === "maxConcurrentFiles") {
		reply(request.id, {})

		return
	}

	if (answered >= crashAfter) {
		exit(3)

		return
	}

	answered++
	process.stderr.write(`request ${request.t}\n`)

	switch (request.t) {
		case "register":
			if (held !== null && held.userId !== request.userId) {
				fail(request.id, "alreadyRegistered", "another root is registered")

				return
			}

			held = { userId: request.userId ?? "", root: request.root ?? "", serving: resume }
			reply(request.id, { state: resume ? "serving" : "registered", resumed: resume })
			status()

			return
		case "setAuth":
			if (held === null) {
				fail(request.id, "notRegistered", "no root is registered")

				return
			}

			held.serving = true
			reply(request.id, { state: "serving", adopted: false })
			status()
			write({ t: "pendingUploads", count: 2 })

			return
		case "clearAuth":
			if (held !== null && held.userId === request.userId) {
				held.serving = false
			}

			reply(request.id, { cleared: true })

			return
		case "unregister":
			held = null
			reply(request.id, {
				unregistered: true,
				deletedHydrated: 1,
				kept: [{ path: "new.txt", reason: "notUploaded" }],
				keptCount: 1,
				keptIn: "C:\\Users\\u\\Filen (not synced)",
				rootRemoved: false,
				keyDeleted: true,
				dataDeleted: true
			})
			status()

			return
		case "listRoots":
			reply(request.id, {
				roots: held === null ? [] : [{ userId: held.userId, root: held.root, registered: true, serving: held.serving }]
			})

			return
		case "getState":
			reply(request.id, {
				state: held === null ? "idle" : held.serving ? "serving" : "registered",
				userId: held?.userId ?? null,
				root: held?.root ?? null,
				watching: held?.serving ?? false,
				pendingUploads: held?.serving === true ? 2 : null
			})

			return
		case "shutdown":
			reply(request.id, {})
			exit(0)
	}
}

write({ t: "hello", protocol: 1, version: "0.0.0-fake", build: 26100 })
process.stdin.on("data", (chunk: Buffer) => {
	buffer += chunk.toString("utf8")

	let newline = buffer.indexOf("\n")

	while (newline !== -1) {
		const line = buffer.slice(0, newline)

		buffer = buffer.slice(newline + 1)
		handle(JSON.parse(line) as { t: string; id: number })
		newline = buffer.indexOf("\n")
	}
})
process.stdin.on("end", () => {
	exit(0)
})
