//! Hunspell-compatible spellchecking for the Filen apps: spellbook behind a small owned API. Native
//! bindings wrap [`Speller`]; the web build exposes it as a C ABI (`wasm` module) that JavaScript calls
//! without generated glue.

#![deny(unsafe_code)]
#![deny(unsafe_op_in_unsafe_fn)]
#![warn(clippy::pedantic)]

use conversion::InputConversions;
use spellbook::Dictionary;

pub mod boundary;
mod conversion;
#[cfg(target_arch = "wasm32")]
mod wasm;

/// Why a dictionary could not be loaded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpellerError {
    /// The `.aff` or `.dic` text could not be parsed; the message is the parser's.
    Parse(String),
}

impl core::fmt::Display for SpellerError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            SpellerError::Parse(message) => write!(f, "dictionary parse error: {message}"),
        }
    }
}

impl std::error::Error for SpellerError {}

/// One loaded dictionary.
pub struct Speller {
    dictionary: Dictionary,
    input_conversions: InputConversions,
    // The added words alone, from the first one on: in `dictionary` an entry it marks forbidden still wins
    // over an added word.
    added: Option<Dictionary>,
}

// An empty dictionary without affixes or conversions.
const ADDED_AFF: &str = "SET UTF-8\n";
const ADDED_DIC: &str = "0\n";

/// Separates words in batched input and suggestions in output; no word contains it.
pub const SEPARATOR: char = '\n';

impl Speller {
    /// Parses a dictionary from its `.aff` and `.dic` text (UTF-8).
    ///
    /// # Errors
    /// `SpellerError::Parse` when either text is not a valid Hunspell dictionary.
    pub fn new(aff: &str, dic: &str) -> Result<Self, SpellerError> {
        Dictionary::new(aff, dic)
            .map(|dictionary| Self {
                dictionary,
                input_conversions: InputConversions::parse(aff),
                added: None,
            })
            .map_err(|error| SpellerError::Parse(error.to_string()))
    }

    #[must_use]
    pub fn check(&self, word: &str) -> bool {
        self.checker()(word)
    }

    // The added words are asked only about what the dictionary rejects.
    fn checker(&self) -> impl Fn(&str) -> bool {
        let dictionary = self.dictionary.checker();
        let added = self.added.as_ref().map(Dictionary::checker);

        move |word| {
            dictionary.check(word)
                || added
                    .as_ref()
                    .is_some_and(|added| added.check(&self.input_conversions.convert(word)))
        }
    }

    /// Checks `SEPARATOR`-separated words, writing one verdict byte per word (1 correct, 0 not) into
    /// `out`. Returns how many words were checked: all of them, or as many as `out` holds.
    pub fn check_words(&self, words: &str, out: &mut [u8]) -> usize {
        let check = self.checker();
        let mut count = 0;

        for (slot, word) in out.iter_mut().zip(words.split(SEPARATOR)) {
            *slot = u8::from(check(word));
            count += 1;
        }

        count
    }

    /// Corrections for `word`, best first. Without `ngram` only the edit-based pass runs: it answers in
    /// milliseconds where the n-gram pass scans the whole word list.
    #[must_use]
    pub fn suggest(&self, word: &str, ngram: bool) -> Vec<String> {
        let mut out = Vec::new();

        self.dictionary
            .suggester()
            .with_ngram_suggestions(ngram)
            .suggest(word, &mut out);

        out
    }

    /// Accepts `word` from now on, with the casing variants Hunspell derives for a dictionary word. The
    /// word is taken literally: the `.dic` syntax's flag separator is escaped. It is stored as the dictionary
    /// looks it up, after its input conversions, and wins over an entry the dictionary forbids.
    pub fn add(&mut self, word: &str) -> bool {
        // A word with whitespace would be read as a word plus a morphological field.
        if word.is_empty() || word.contains([SEPARATOR, ' ', '\t']) {
            return false;
        }

        if self.added.is_none() {
            self.added = Dictionary::new(ADDED_AFF, ADDED_DIC).ok();
        }

        let Some(added) = &mut self.added else {
            return false;
        };
        // Only "/" is special inside a word (it starts the flags); a backslash before it escapes it.
        let entry = self.input_conversions.convert(word).replace('/', "\\/");

        // Into the dictionary too: its suggestions and break rules see only its own words.
        self.dictionary.add(&entry).is_ok() && added.add(&entry).is_ok()
    }

    /// Writes `items` separated by `SEPARATOR` into one byte buffer (the C ABI's output format).
    #[must_use]
    pub fn join(items: &[String]) -> Vec<u8> {
        let mut out = Vec::with_capacity(items.iter().map(|item| item.len() + 1).sum());

        for (i, item) in items.iter().enumerate() {
            if i > 0 {
                out.push(SEPARATOR as u8);
            }

            out.extend_from_slice(item.as_bytes());
        }

        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AFF: &str = "SET UTF-8\nTRY esianrtolcdugmphbyfvkwzESIANRTOLCDUGMPHBYFVKWZ'\nREP 1\nREP f ph\nSFX S Y 1\nSFX S 0 s .\n";
    const DIC: &str = "4\nhello\nworld/S\ncafé\nphone\n";

    fn speller() -> Speller {
        Speller::new(AFF, DIC).expect("the fixture parses")
    }

    #[test]
    fn checks_stems_and_affixes() {
        let speller = speller();

        assert!(speller.check("hello"));
        assert!(speller.check("worlds"));
        assert!(speller.check("café"));
        assert!(speller.check("Hello"));
        assert!(speller.check("HELLO"));
        assert!(!speller.check("helo"));
        assert!(!speller.check("hellos"));
    }

    #[test]
    fn checks_batches_into_the_output() {
        let speller = speller();
        let mut out = [9u8; 4];

        assert_eq!(
            speller.check_words("hello\nhelo\nworlds\ncafe", &mut out),
            4
        );
        assert_eq!(out, [1, 0, 1, 0]);

        let mut short = [9u8; 2];

        assert_eq!(speller.check_words("hello\nhelo\nworlds", &mut short), 2);
        assert_eq!(short, [1, 0]);
    }

    #[test]
    fn suggests_with_and_without_ngrams() {
        let speller = speller();

        assert_eq!(
            speller.suggest("helo", false).first().map(String::as_str),
            Some("hello")
        );
        assert!(speller.suggest("fone", false).iter().any(|s| s == "phone"));
        assert_ne!(speller.suggest("wrold", true), Vec::<String>::new());
        assert!(speller.suggest("hello", false).is_empty() || speller.check("hello"));
    }

    #[test]
    fn adds_words_literally() {
        let mut speller = speller();

        assert!(!speller.check("filen"));
        assert!(speller.add("filen"));
        assert!(speller.check("filen"));
        assert!(speller.check("Filen"));
        assert!(speller.add("A/S"));
        assert!(speller.check("A/S"));
        assert!(!speller.check("A"));
        assert!(speller.add("back\\slash"));
        assert!(speller.check("back\\slash"));
        assert!(!speller.add(""));
        assert!(!speller.add("two words"));
        assert!(!speller.add("line\nbreak"));
    }

    #[test]
    fn adds_words_in_the_form_the_dictionary_looks_up() {
        let aff = "SET UTF-8\nTRY esianrtolcdugmphbyfvkwz\nICONV 2\nICONV ij \u{133}\nICONV IJ \u{132}\nOCONV 2\nOCONV \u{133} ij\nOCONV \u{132} IJ\n";
        let mut speller = Speller::new(aff, "1\nt\u{133}d\n").expect("the fixture parses");

        assert!(speller.check("tijd"));
        assert!(!speller.check("tijdlijn"));

        for word in ["tijdlijn", "ijsplan", "IJdam", "ij/ij"] {
            assert!(speller.add(word));
        }

        let words = "tijdlijn\nTijdlijn\nTIJDLIJN\nijsplan\nIJsplan\nIJSPLAN\nIJdam\nIJDAM\nij/ij\nt\u{133}dl\u{133}n";
        let mut out = [9u8; 10];

        assert_eq!(speller.check_words(words, &mut out), 10);
        assert_eq!(out, [1; 10]);

        for word in words.split(SEPARATOR) {
            assert!(speller.check(word), "rejects {word}");
        }

        // Dutch capitalises both letters.
        for word in ["Ijsplan", "Ijdam", "ijdam", "tijdlij"] {
            assert!(!speller.check(word), "accepts {word}");
        }

        assert!(
            speller
                .suggest("tijdlijm", false)
                .iter()
                .any(|s| s == "tijdlijn")
        );
    }

    #[test]
    fn added_words_win_over_forbidden_entries() {
        let aff = "SET UTF-8\nFORBIDDENWORD !\nICONV 1\nICONV ij \u{133}\n";
        let dic = "5\nhaus\nblau/!\nTonne/!\nr\u{133}n/!\nrot/!\n";
        let mut speller = Speller::new(aff, dic).expect("the fixture parses");

        for word in ["blau", "Tonne", "rijn", "rot"] {
            assert!(!speller.check(word), "accepts {word}");
        }

        for word in ["blau", "Tonne", "rijn"] {
            assert!(speller.add(word));
        }

        let words = "blau\nBlau\nBLAU\nTonne\nTONNE\nrijn\nRijn\nhaus\nrot\ntonne\nblaus";
        let mut out = [9u8; 11];

        assert_eq!(speller.check_words(words, &mut out), 11);
        assert_eq!(out, [1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0]);

        for (word, verdict) in words.split(SEPARATOR).zip(out) {
            assert_eq!(speller.check(word), verdict == 1, "{word}");
        }
    }

    #[test]
    fn rejects_unparsable_dictionaries() {
        assert!(matches!(
            Speller::new("FLAG num\n", "1\nword/abc\n"),
            Err(SpellerError::Parse(_))
        ));
    }

    #[test]
    fn joins_with_the_separator() {
        assert_eq!(Speller::join(&[]), b"");
        assert_eq!(Speller::join(&["a".into(), "bc".into()]), b"a\nbc");
    }

    // The shipped dictionaries are built (not committed) by `pnpm run build:dictionaries`; without them the
    // tests over them have nothing to check.
    fn shipped(id: &str) -> Option<Speller> {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../.dictionaries");

        if !std::path::Path::new(&format!("{root}/.complete")).exists() {
            eprintln!("skipped: {root} is not built (pnpm run build:dictionaries)");

            return None;
        }

        let aff = std::fs::read_to_string(format!("{root}/{id}/{id}.aff")).expect("aff");
        let dic = std::fs::read_to_string(format!("{root}/{id}/{id}.dic")).expect("dic");

        Some(Speller::new(&aff, &dic).unwrap_or_else(|error| panic!("{id}: {error}")))
    }

    // They load and agree with Hunspell on a few words each.
    #[test]
    fn loads_the_shipped_dictionaries() {
        let cases: &[(&str, &[&str], &[&str])] = &[
            (
                "en_US",
                &["color", "don't", "optimize"],
                &["colour", "optimise", "teh"],
            ),
            ("en_GB", &["colour", "optimise"], &["color", "teh"]),
            ("de_DE", &["Straße", "Donaudampfschifffahrt"], &["Strase"]),
            ("de_CH", &["Strasse"], &["Strase"]),
            ("fr", &["été", "aujourd'hui"], &["etee"]),
            ("da_DK", &["A/S", "hus"], &["huus"]),
        ];

        for (id, good, bad) in cases {
            let Some(speller) = shipped(id) else { return };

            for word in *good {
                assert!(speller.check(word), "{id} rejects {word}");
            }

            for word in *bad {
                assert!(!speller.check(word), "{id} accepts {word}");
            }
        }
    }

    // Adds `words` to a shipped dictionary that rejects them, then checks the forms in `good` and `bad`.
    fn adds_to_shipped(id: &str, words: &[&str], good: &[&str], bad: &[&str]) {
        let Some(mut speller) = shipped(id) else {
            return;
        };

        for word in words {
            assert!(!speller.check(word), "{id} already accepts {word}");
            assert!(speller.add(word), "{id} does not add {word}");
        }

        for word in words.iter().chain(good) {
            assert!(speller.check(word), "{id} rejects {word}");
        }

        for word in bad {
            assert!(!speller.check(word), "{id} accepts {word}");
        }
    }

    #[test]
    fn adds_words_to_the_shipped_dictionaries() {
        adds_to_shipped(
            "nl_NL",
            &["Kruijswijkse", "tijdlijnapp", "ijsklontq", "ABBO"],
            &["KRUIJSWIJKSE", "Tijdlijnapp", "IJsklontq", "IJSKLONTQ"],
            &["kruijswijkse", "Ijsklontq", "fietz"],
        );
        adds_to_shipped(
            "de_DE",
            &["Blautonne"],
            &["BLAUTONNE"],
            &["blautonne", "Blindarm", "Strase"],
        );
    }
}
