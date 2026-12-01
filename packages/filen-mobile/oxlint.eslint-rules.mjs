// ESLint's own implementations of the core rules oxlint has no port of, or whose port reports differently, run
// unchanged by oxlint's JS plugin host (rules: "eslint-js/<name>"). "no-restricted-imports-ts" is the same rule
// under a second name, so the typed-import ban keeps an override chain of its own beside the plain one.
import { builtinRules } from "eslint/use-at-your-own-risk"

const rules = Object.fromEntries(builtinRules)

export default {
	meta: { name: "eslint-js" },
	rules: { ...rules, "no-restricted-imports-ts": rules["no-restricted-imports"] }
}
