//! The `.aff` file's `ICONV` table. spellbook applies it to every word it looks up but not to the words added
//! to it, and keeps its own table private.

#![forbid(unsafe_code)]

use std::borrow::Cow;

struct Conversion {
    from: Box<str>,
    to: Box<str>,
    // The pattern ended in "_": it matches only at the end of the word.
    at_end: bool,
}

/// Replaces the longest pattern matching at each position, left to right, as spellbook does.
pub(crate) struct InputConversions {
    // Longest pattern first.
    table: Vec<Conversion>,
}

impl InputConversions {
    /// Reads the `ICONV` lines of an `.aff` text that spellbook parsed: each table is a row count and that
    /// many `ICONV <from> <to>` rows.
    pub(crate) fn parse(aff: &str) -> Self {
        let mut table = Vec::new();
        let mut rows = 0usize;

        for line in aff.strip_prefix('\u{feff}').unwrap_or(aff).lines() {
            let mut fields = line.split_whitespace();

            if fields.next() != Some("ICONV") {
                continue;
            }

            let Some(first) = fields.next() else { continue };

            if rows == 0 {
                rows = first.parse().unwrap_or(0);

                continue;
            }

            rows -= 1;

            let Some(to) = fields.next() else { continue };
            let (from, at_end) = first
                .strip_suffix('_')
                .map_or((first, false), |from| (from, true));

            if !from.is_empty() {
                table.push(Conversion {
                    from: from.into(),
                    to: to.into(),
                    at_end,
                });
            }
        }

        table.sort_by_key(|conversion| core::cmp::Reverse(conversion.from.len()));

        Self { table }
    }

    pub(crate) fn convert<'a>(&self, word: &'a str) -> Cow<'a, str> {
        let mut converted = String::new();
        // Where the text not yet copied into `converted` starts.
        let mut copied = 0;
        let mut position = 0;

        while let Some(next) = word[position..].chars().next() {
            let tail = &word[position..];
            let matching = self.table.iter().find(|conversion| {
                if conversion.at_end {
                    tail == &*conversion.from
                } else {
                    tail.starts_with(&*conversion.from)
                }
            });

            if let Some(conversion) = matching {
                converted.push_str(&word[copied..position]);
                converted.push_str(&conversion.to);
                position += conversion.from.len();
                copied = position;
            } else {
                position += next.len_utf8();
            }
        }

        if copied == 0 {
            return Cow::Borrowed(word);
        }

        converted.push_str(&word[copied..]);

        Cow::Owned(converted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_the_longest_match_at_each_position() {
        let conversions = InputConversions::parse(
            "SET UTF-8\n# ICONV 9\nICONV 3\nICONV a 1\n#ICONV b 9\nICONV abc 3\nICONV ab 2\nBREAK 0\nICONV 1\nICONV 1 x\n",
        );

        assert_eq!(conversions.convert("abcabad"), "321d");
        // A replacement is not converted again.
        assert_eq!(conversions.convert("a1é"), "1xé");
        assert!(matches!(conversions.convert("bcé"), Cow::Borrowed("bcé")));
        assert_eq!(conversions.convert(""), "");
    }

    #[test]
    fn anchors_patterns_to_the_end_of_the_word() {
        let conversions = InputConversions::parse("ICONV 3\nICONV as_ X\nICONV a Y\nICONV _ Z\n");

        assert_eq!(conversions.convert("asas"), "YsX");
        assert_eq!(conversions.convert("as_"), "Ys_");
    }

    #[test]
    fn leaves_words_alone_without_a_table() {
        let conversions = InputConversions::parse("SET UTF-8\nOCONV 1\nOCONV a b\n");

        assert!(matches!(conversions.convert("ab"), Cow::Borrowed("ab")));
    }
}
