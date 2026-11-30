import { configure } from "arktype/config"

// ArkType checks by walking its schemas instead of compiling each one with `new Function`, which the Workers runtime
// refuses. Imported first by the Worker entry and by every test (vitest.config.ts), as it must run before arktype loads.
configure({ jitless: true })
