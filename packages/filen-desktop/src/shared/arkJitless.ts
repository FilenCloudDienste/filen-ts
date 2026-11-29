import { configure } from "arktype/config"

// ArkType checks by walking its schemas instead of compiling each one with `new Function`. Compiled, every schema
// keeps the source of all it contains, twice (tens of MB in main and the native host), and building them slows each
// start. Injected first into every Node bundle (scripts/bundles.ts) and test (vitest.config.ts), as it must run before
// arktype loads.
configure({ jitless: true })
