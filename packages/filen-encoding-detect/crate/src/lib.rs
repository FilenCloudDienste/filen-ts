//! Legacy text encoding detection for the Filen apps: chardetng behind a small owned API. The web build
//! exposes it as a C ABI (`wasm` module) that JavaScript calls without generated glue.
//!
//! Callers ask only once the bytes are known not to be Unicode (no BOM, not UTF-16, not UTF-8): the guess
//! never answers UTF-8.

#![deny(unsafe_code)]
#![deny(unsafe_op_in_unsafe_fn)]
#![warn(clippy::pedantic)]

use chardetng::{EncodingDetector, Iso2022JpDetection, Utf8Detection};

pub mod boundary;
#[cfg(target_arch = "wasm32")]
mod wasm;

/// Bytes fed to the detector between two looks at its answer.
const CHUNK_BYTES: usize = 64 * 1024;

/// The non-ASCII bytes, counted once the bytes are not UTF-8, after which a legacy answer other than an ISO-8859
/// one is final. Fewer would let a long head decide for the rest of the file: one in a Western language before
/// Central European text, or table rows that repeat a few accented words. A chunk of Cyrillic, Thai or CJK text
/// still holds enough.
const SETTLED_NON_ASCII: usize = 32 * 1024;

/// The legacy encoding `bytes` most likely are, as its WHATWG name in lower case (`windows-1251`,
/// `shift_jis`). `last`: the bytes are the whole file, not a prefix of it (a sequence cut at the end is
/// then not held against an encoding). `None` when the bytes hold no evidence: they are valid UTF-8 (all
/// ASCII included), where chardetng would only name its generic default unscored. Scoring is slow (every
/// candidate reads every byte), so it stops before the end once the answer is settled.
#[must_use]
pub fn guess(bytes: &[u8], last: bool) -> Option<String> {
    scan(bytes, last).0
}

/// The guess, and how many bytes it took.
fn scan(bytes: &[u8], last: bool) -> (Option<String>, usize) {
    // ISO-2022-JP is 7-bit: valid UTF-8, so never asked about.
    let mut detector = EncodingDetector::new(Iso2022JpDetection::Deny);

    let mut rest = bytes;
    let mut legacy_non_ascii = 0;

    loop {
        let (chunk, tail) = rest.split_at(rest.len().min(CHUNK_BYTES));

        detector.feed(chunk, last && tail.is_empty());
        rest = tail;

        // Allowing UTF-8 changes only the answer while the UTF-8 candidate is alive; otherwise both score the
        // legacy candidates alike.
        let name = detector.guess(None, Utf8Detection::Allow).name();
        let legacy = name != "UTF-8";

        if legacy {
            legacy_non_ascii += chunk.iter().filter(|byte| !byte.is_ascii()).count();
        }

        // One byte in 0x80-0x9F, such as a smart quote, still rules an ISO-8859 answer out in favour of its
        // windows sibling.
        let settled = legacy_non_ascii >= SETTLED_NON_ASCII && !name.starts_with("ISO-8859-");

        if rest.is_empty() || settled {
            return (
                legacy.then(|| name.to_ascii_lowercase()),
                bytes.len() - rest.len(),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{CHUNK_BYTES, guess as guess_some, scan};
    use chardetng::{EncodingDetector, Iso2022JpDetection, Utf8Detection};

    const WINDOW: usize = 1 << 20;

    fn guess(bytes: &[u8], last: bool) -> String {
        guess_some(bytes, last).expect("a legacy sample has a guess")
    }

    fn encode(text: &str, encoding: &'static encoding_rs::Encoding) -> Vec<u8> {
        let (bytes, _, unmappable) = encoding.encode(text);

        assert!(!unmappable, "{text} is not in {}", encoding.name());

        bytes.into_owned()
    }

    #[test]
    fn guesses_cyrillic() {
        let text = "Съешь же ещё этих мягких французских булок, да выпей чаю. Широкая электрификация южных губерний.";

        assert_eq!(
            guess(&encode(text, encoding_rs::WINDOWS_1251), true),
            "windows-1251"
        );
    }

    #[test]
    fn guesses_central_european() {
        let text = "Příliš žluťoučký kůň úpěl ďábelské ódy. Zażółć gęślą jaźń, a może nie? Šťastný úsměv, větší čeština.";

        assert_eq!(
            guess(&encode(text, encoding_rs::WINDOWS_1250), true),
            "windows-1250"
        );
    }

    #[test]
    fn guesses_japanese() {
        let text =
            "いろはにほへと ちりぬるを わかよたれそ つねならむ。日本語のテキストファイルです。";

        assert_eq!(
            guess(&encode(text, encoding_rs::SHIFT_JIS), true),
            "shift_jis"
        );
    }

    #[test]
    fn guesses_simplified_chinese() {
        let text = "我能吞下玻璃而不伤身体。这是一个简体中文的文本文件，用于测试编码检测。";

        assert_eq!(guess(&encode(text, encoding_rs::GBK), true), "gbk");
    }

    #[test]
    fn guesses_korean() {
        let text = "다람쥐 헌 쳇바퀴에 타고파. 키스의 고유조건은 입술끼리 만나야 하고 특별한 기술은 필요치 않다.";

        assert_eq!(guess(&encode(text, encoding_rs::EUC_KR), true), "euc-kr");
    }

    #[test]
    fn has_no_guess_without_evidence() {
        assert_eq!(guess_some(b"plain ascii", true), None);
        assert_eq!(guess_some(b"plain ascii", false), None);
        assert_eq!(guess_some("héllo wörld".as_bytes(), true), None);
        assert_eq!(guess_some(b"", true), None);
    }

    #[test]
    fn guesses_after_an_ascii_head() {
        let mut bytes = b"-- an ASCII licence header\n".repeat(64);

        bytes.extend(encode(
            "Съешь же ещё этих мягких французских булок, да выпей чаю.",
            encoding_rs::WINDOWS_1251,
        ));

        assert_eq!(guess(&bytes, true), "windows-1251");
    }

    #[test]
    fn takes_a_prefix_cut_inside_a_character() {
        let bytes = encode(
            "いろはにほへと ちりぬるを わかよたれそ つねならむ",
            encoding_rs::SHIFT_JIS,
        );

        assert_eq!(guess(&bytes[..bytes.len() - 1], false), "shift_jis");
    }

    /// The guess for a whole file with every byte scored in one feed.
    fn full(bytes: &[u8]) -> String {
        let mut detector = EncodingDetector::new(Iso2022JpDetection::Deny);

        detector.feed(bytes, true);

        detector
            .guess(None, Utf8Detection::Allow)
            .name()
            .to_ascii_lowercase()
    }

    /// Whole copies of `sample` appended while they fit in `len`, so no character is cut.
    fn fill(bytes: &mut Vec<u8>, sample: &[u8], len: usize) {
        while bytes.len() + sample.len() <= len {
            bytes.extend_from_slice(sample);
        }
    }

    #[test]
    fn stops_early_with_the_full_window_guess() {
        let samples = [
            (
                "Съешь же ещё этих мягких французских булок, да выпей чаю. Широкая электрификация южных губерний.",
                encoding_rs::WINDOWS_1251,
            ),
            (
                "Příliš žluťoučký kůň úpěl ďábelské ódy. Zażółć gęślą jaźń, a może nie? Šťastný úsměv, větší čeština.",
                encoding_rs::WINDOWS_1250,
            ),
            (
                "いろはにほへと ちりぬるを わかよたれそ つねならむ。日本語のテキストファイルです。",
                encoding_rs::SHIFT_JIS,
            ),
            (
                "我能吞下玻璃而不伤身体。这是一个简体中文的文本文件，用于测试编码检测。",
                encoding_rs::GBK,
            ),
            (
                "다람쥐 헌 쳇바퀴에 타고파. 키스의 고유조건은 입술끼리 만나야 하고 특별한 기술은 필요치 않다.",
                encoding_rs::EUC_KR,
            ),
        ];

        for (text, encoding) in samples {
            let mut bytes = Vec::with_capacity(WINDOW);

            fill(&mut bytes, &encode(text, encoding), WINDOW);

            let name = encoding.name().to_ascii_lowercase();

            // Latin text has fewer non-ASCII bytes than the other scripts.
            let read = if name == "windows-1250" {
                2 * CHUNK_BYTES
            } else {
                CHUNK_BYTES
            };

            assert_eq!(full(&bytes), name);
            assert_eq!(scan(&bytes, true), (Some(name.clone()), read));
            assert_eq!(scan(&bytes, false), (Some(name), read));
        }
    }

    #[test]
    fn reads_past_a_german_head() {
        let german = encode(
            "Die Rechnung für März wurde am Montag an den Kunden verschickt und ist innerhalb von vierzehn Tagen zu bezahlen. Bitte prüfen Sie die Angaben im Anhang, bevor Sie den Betrag überweisen. ",
            encoding_rs::WINDOWS_1250,
        );

        for text in [
            "Faktura została wysłana do klienta w poniedziałek. Proszę sprawdzić, czy dane w załączniku są właściwe, i opłacić ją w ciągu czternastu dni. ",
            "Faktura byla zákazníkovi odeslána v pondělí. Zkontrolujte prosím, že údaje v příloze souhlasí, a zaplaťte ji do čtrnácti dnů. Děkujeme za vaši důvěru. ",
        ] {
            let mut bytes = Vec::with_capacity(WINDOW);

            fill(&mut bytes, &german, WINDOW / 4);
            fill(&mut bytes, &encode(text, encoding_rs::WINDOWS_1250), WINDOW);

            assert_eq!(full(&bytes), "windows-1250");
            assert_eq!(guess(&bytes, true), "windows-1250");
        }
    }

    #[test]
    fn reads_past_a_column_that_repeats_a_few_words() {
        for (words, text, encoding) in [
            (
                ["Zkontrolováno", "měsíců", "Dostupné"],
                "Faktura byla zákazníkovi odeslána v pondělí. Zkontrolujte prosím, že údaje v příloze souhlasí, a zaplaťte ji do čtrnácti dnů. Děkujeme za vaši důvěru. ",
                encoding_rs::WINDOWS_1250,
            ),
            (
                ["páginas", "llegará", "bolígrafo"],
                "La factura se envió al cliente el lunes. Compruebe, por favor, que los datos del archivo adjunto son correctos y páguela en catorce días. ¿Necesita más información? Escríbanos mañana. ",
                encoding_rs::WINDOWS_1252,
            ),
        ] {
            let mut bytes = Vec::with_capacity(WINDOW);

            for (row, word) in words.iter().cycle().enumerate() {
                if bytes.len() >= WINDOW / 2 {
                    break;
                }

                bytes.extend(encode(
                    &format!("{row};2024-01-{:02};{word};{}\n", row % 28 + 1, row % 97),
                    encoding,
                ));
            }

            fill(&mut bytes, &encode(text, encoding), WINDOW);

            let name = encoding.name().to_ascii_lowercase();

            assert_eq!(full(&bytes), name);
            assert_eq!(guess(&bytes, true), name);
        }
    }

    #[test]
    fn reads_on_while_a_windows_byte_can_rule_the_guess_out() {
        // The sign is a letter in ISO-8859-2, and no byte of the head is outside it.
        let mut head = encode("(©) ", encoding_rs::WINDOWS_1250);

        head.extend(
            encode(
                "A számla elkészült, a fájlok feltöltése befejeződött, kérjük, ellenőrizze az adatokat. ",
                encoding_rs::WINDOWS_1250,
            )
            .repeat(20),
        );

        let mut bytes = Vec::with_capacity(WINDOW);

        fill(&mut bytes, &head, WINDOW / 2 + CHUNK_BYTES);

        assert_eq!(
            scan(&bytes, true),
            (Some("iso-8859-2".to_owned()), bytes.len())
        );

        bytes.extend(encode("„Kész” – 20 € ", encoding_rs::WINDOWS_1250));
        fill(&mut bytes, &head, WINDOW);

        assert_eq!(full(&bytes), "windows-1250");
        assert_eq!(guess(&bytes, true), "windows-1250");
    }

    #[test]
    fn reads_a_sparse_window_to_the_end() {
        let mut bytes = b"plain ascii, ".repeat(WINDOW / 13);

        for at in (0..bytes.len()).step_by(10 * 1024) {
            bytes[at] = 0xE9;
        }

        assert_eq!(scan(&bytes, true), (Some(full(&bytes)), bytes.len()));
    }

    #[test]
    fn reads_on_while_the_bytes_are_utf_8() {
        let mut bytes = Vec::with_capacity(WINDOW);

        fill(
            &mut bytes,
            "Съешь же ещё этих мягких булок. ".as_bytes(),
            4 * CHUNK_BYTES - 1024,
        );

        assert_eq!(scan(&bytes, true), (None, bytes.len()));

        bytes.extend(encode("Съешь же ещё", encoding_rs::WINDOWS_1251));

        assert_eq!(scan(&bytes, true), (Some(full(&bytes)), bytes.len()));
    }

    #[test]
    fn feeds_a_character_across_two_chunks() {
        let mut bytes = vec![b' '; CHUNK_BYTES - 1];

        bytes.extend(encode(
            "いろはにほへと ちりぬるを わかよたれそ つねならむ",
            encoding_rs::SHIFT_JIS,
        ));

        assert_eq!(guess(&bytes, true), "shift_jis");
        assert_eq!(guess(&bytes[..bytes.len() - 1], false), "shift_jis");
    }
}
