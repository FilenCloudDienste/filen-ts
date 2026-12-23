import { describe, expect, it } from "vitest"
import { APP_HELP, APP_HELP_RESULTS, appHelpAnchor, appHelpWords, openRoute, rankAppHelp } from "@filen/shared/assistant"

describe("app_help registry", () => {
	it("names every row, anchor and key once", () => {
		expect(new Set(APP_HELP.map(entry => entry.id)).size).toBe(APP_HELP.length)
		expect(new Set(APP_HELP.map(entry => entry.anchor)).size).toBe(APP_HELP.length)
		expect(new Set(APP_HELP.map(entry => entry.descriptionKey)).size).toBe(APP_HELP.length)
	})

	it("anchors each row by its namespaced id", () => {
		for (const entry of APP_HELP) {
			expect(entry.anchor).toBe(appHelpAnchor(entry.id))
			expect(entry.anchor).toMatch(/^help-[a-zA-Z]+$/)
		}
	})

	it("opens each row's section", () => {
		const routes: readonly string[] = openRoute.input.route.values

		for (const entry of APP_HELP) {
			expect(entry.route).toBe(`settings_${entry.section}`)

			// The desktop section exists in the desktop app only.
			if (entry.section !== "desktop") {
				expect(routes, entry.id).toContain(entry.route)
			}
		}
	})

	it("ranks rows by the query's words, title words first, in the best of their languages", () => {
		const rows = [
			{ id: "theme", texts: [appHelpWords("Theme", "Light, dark or the system's")] },
			{ id: "twoFactor", texts: [appHelpWords("Two-factor authentication", "Ask for a code at sign-in")] },
			{ id: "password", texts: [appHelpWords("Password", "Change the password you sign in with")] },
			{ id: "language", texts: [appHelpWords("Sprache", "Die Sprache der App"), appHelpWords("Language", "The app's language")] }
		]
		const ids = (query: string) => rankAppHelp(rows, query, row => row.texts).map(row => row.id)

		expect(ids("How do I turn on two-factor authentication?")).toEqual(["twoFactor"])
		// "passwords" folds to "password"; the title outranks a description that only mentions signing in.
		expect(ids("change my passwords sign")).toEqual(["password", "twoFactor"])
		expect(ids("Sprache ändern")).toEqual(["language"])
		expect(ids("app language")).toEqual(["language"])
		// Words of one or two Latin letters match nearly everything.
		expect(ids("on to a")).toEqual([])
	})

	it("puts the preferred of rows that score alike first, keeping registry order otherwise", () => {
		const rows = ["drive", "notes", "chats"].map(screen => ({ screen, texts: [appHelpWords("Rename", screen)] }))
		const screens = (query: string, on: string) =>
			rankAppHelp(
				rows,
				query,
				row => row.texts,
				row => row.screen === on
			).map(row => row.screen)

		expect(screens("rename", "chats")).toEqual(["chats", "drive", "notes"])
		// Naming a screen outscores the preference.
		expect(screens("rename notes", "chats")).toEqual(["notes", "chats", "drive"])
		expect(rankAppHelp(rows, "rename", row => row.texts).map(row => row.screen)).toEqual(["drive", "notes", "chats"])
	})

	it("returns at most APP_HELP_RESULTS rows", () => {
		const rows = Array.from({ length: 8 }, (_, index) => ({ id: index, texts: [appHelpWords(`Cache ${String(index)}`, "")] }))

		expect(rankAppHelp(rows, "cache", row => row.texts).map(row => row.id)).toEqual([0, 1, 2, 3, 4].slice(0, APP_HELP_RESULTS))
		expect(rankAppHelp(rows, "cache", row => row.texts, undefined, 7)).toHaveLength(7)
	})

	it("matches words of scripts written without spaces inside longer ones", () => {
		const rows = [{ id: "language", texts: [appHelpWords("言語", "アプリの表示言語")] }]

		expect(rankAppHelp(rows, "表示言語を変えたい", row => row.texts).map(row => row.id)).toEqual(["language"])
	})

	it("matches words that fold to two letters where vowel signs are marks, but none that fold to one", () => {
		const rows = [
			{ id: "markup", texts: [appHelpWords("मार्कअप", "मार्कअप में बदलाव दिखाएं")] },
			{ id: "theme", texts: [appHelpWords("थीम", "हल्का या गहरा"), appHelpWords("থিম", "হালকা বা গাঢ়")] },
			{ id: "language", texts: [appHelpWords("भाषा", "ऐप की भाषा"), appHelpWords("ভাষা", "অ্যাপের ভাষা")] }
		]
		const ids = (query: string) => rankAppHelp(rows, query, row => row.texts).map(row => row.id)

		expect(ids("भाषा")).toEqual(["language"])
		expect(ids("ভাষা")).toEqual(["language"])
		expect(ids("थीम")).toEqual(["theme"])
		expect(ids("থিম")).toEqual(["theme"])
		expect(ids("थीम में बदलाव")[0]).toBe("theme")
		expect(ids("में")).toEqual([])
	})

	it("ignores the Hindi and Bengali function words that fold to two letters", () => {
		const rows = [
			{ id: "export", texts: [appHelpWords("डेटा एक्सपोर्ट करें", "फ़ाइल चुनें और सेव करें"), appHelpWords("ডেটা এক্সপোর্ট করা", "")] },
			{ id: "replace", texts: [appHelpWords("टाइप करते समय बदलें", "चालू होने पर बदलाव करें"), appHelpWords("চালু হলে বদল করা", "")] },
			{ id: "deleteAll", texts: [appHelpWords("सभी फ़ाइलें और डायरेक्टरी मिटाएं", ""), appHelpWords("ফাইল এবং ডিরেক্টরি মোছা", "")] },
			{
				id: "transfers",
				texts: [
					appHelpWords("सभी ट्रांसफ़र देखें", "ट्रांसफ़र के लिए किया गया कीबोर्ड शॉर्टकट"),
					appHelpWords("সব ট্রান্সফার দেখা", "কোন স্ক্রিন থেকে শুরু হয়")
				]
			},
			{ id: "password", texts: [appHelpWords("पासवर्ड", ""), appHelpWords("পাসওয়ার্ড", "")] },
			{ id: "autosave", texts: [appHelpWords("स्वचालित सहेजना", ""), appHelpWords("স্বয়ংক্রিয় সংরক্ষণ", "")] }
		]
		const ids = (query: string) => rankAppHelp(rows, query, row => row.texts).map(row => row.id)

		expect(ids("स्वचालित सहेजना बंद करें")).toEqual(["autosave"])
		expect(ids("स्वचालित सहेजना कैसे चालू करें")).toEqual(["autosave"])
		expect(ids("पासवर्ड और पिन")).toEqual(["password"])
		expect(ids("স্বয়ংক্রিয় সংরক্ষণ চালু করা")).toEqual(["autosave"])
		expect(ids("পাসওয়ার্ড এবং পিন")).toEqual(["password"])
		expect(ids("पासवर्ड देखें")).toEqual(["password"])
		expect(ids("सभी पासवर्ड के लिए")).toEqual(["password"])
		expect(ids("সব পাসওয়ার্ড")).toEqual(["password"])
		expect(ids("পাসওয়ার্ড থেকে")).toEqual(["password"])
		expect(ids("সব পাসওয়ার্ড দেখা কেন হয়")).toEqual(["password"])
		expect(ids("क्या सभी कब के लिए")).toEqual([])
		expect(ids("और")).toEqual([])
		expect(ids("কর")).toEqual([])
	})

	it("keeps ignoring words of one or two Cyrillic letters", () => {
		const rows = [
			{ id: "startScreen", texts: [appHelpWords("Начальный экран", "Что открывать на старте и в начале")] },
			{ id: "theme", texts: [appHelpWords("Тема", "Светлая или тёмная")] }
		]
		const ids = (query: string) => rankAppHelp(rows, query, row => row.texts).map(row => row.id)

		expect(ids("тема и вид")).toEqual(["theme"])
		expect(ids("на")).toEqual([])
	})

	it("folds plurals without cutting a short word into another", () => {
		const rows = [
			{ id: "noteType", texts: [appHelpWords("Default note type", "The type a new one starts with")] },
			{ id: "notices", texts: [appHelpWords("Third-party notices", "Words that are not marked")] },
			{ id: "password", texts: [appHelpWords("Password", "")] },
			{ id: "address", texts: [appHelpWords("Email address", "")] },
			{ id: "version", texts: [appHelpWords("Versión", "")] },
			{ id: "autosave", texts: [appHelpWords("Automatikus mentés", "Mikor ment a jegyzet")] },
			{ id: "delay", texts: [appHelpWords("Automatikus mentés késleltetése", "")] }
		]
		const ids = (query: string) => rankAppHelp(rows, query, row => row.texts).map(row => row.id)

		expect(ids("notes")).toEqual(["noteType"])
		expect(ids("passwords")).toEqual(["password"])
		expect(ids("addresses")).toEqual(["address"])
		expect(ids("address")).toEqual(["address"])
		expect(ids("versiones")).toEqual(["version"])
		expect(ids("mentés")).toEqual(["autosave", "delay"])
	})

	it("marks the desktop section desktop-only", () => {
		for (const entry of APP_HELP.filter(row => row.section === "desktop")) {
			expect(entry.platform, entry.id).toBe("desktop")
		}
	})
})
