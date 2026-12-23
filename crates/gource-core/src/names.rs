// SPDX-License-Identifier: GPL-3.0-or-later

//! Uncertain author names (viewer#233): pseudonyms and hash-shaped names are
//! drawn as a short numbered label instead of as written.
//!
//! A name is *uncertain* when it is
//! - one of the hosted service's pseudonymous actors: `contributor-`, or
//!   `unknown-` and at least one lowercase role word (`unknown-commit-author-`,
//!   `unknown-author-`, `unknown-reviewer-`, `unknown-owner-`, …), followed by
//!   exactly 64 lowercase hex digits; or
//! - nothing but 32 or more hex digits (an MD5, SHA-1 or SHA-256 shaped name
//!   in an uploaded log).
//!
//! `contributor-…` is drawn as "Contributor #n", every other uncertain name as
//! "Unknown user #n". [`crate::events::EventLog`] numbers each label from 1 in
//! the order the names first appear in the log, so a number depends only on
//! that log: it stays the same within one result, through seeks and restarts,
//! and says nothing that links a person across results or viewers. Only the
//! drawn text changes: colour, default face, custom avatars, filters and
//! highlight options keep using the name as written.

use std::fmt;

/// Hex digits after a pseudonym prefix.
const PSEUDONYM_DIGITS: usize = 64;
/// Fewest hex digits for a bare name to count as a hash.
const MIN_HASH_DIGITS: usize = 32;

/// Which label an uncertain name is drawn with.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub enum UncertainKind {
    /// `contributor-<64 hex>`: another contributor with a confirmed account.
    Contributor,
    /// Every other uncertain name.
    Unknown,
}

impl UncertainKind {
    pub const fn label(self) -> &'static str {
        match self {
            UncertainKind::Contributor => "Contributor",
            UncertainKind::Unknown => "Unknown user",
        }
    }

    pub(crate) const fn index(self) -> usize {
        match self {
            UncertainKind::Contributor => 0,
            UncertainKind::Unknown => 1,
        }
    }
}

/// The kind of label `name` is drawn with, or `None` when it is drawn as written.
pub fn uncertain_kind(name: &str) -> Option<UncertainKind> {
    if name.len() >= MIN_HASH_DIGITS && name.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(UncertainKind::Unknown);
    }
    let split = name.len().checked_sub(PSEUDONYM_DIGITS + 1)?;
    // The tail must be ASCII, so a split inside a multi-byte character is no pseudonym.
    if !name.is_char_boundary(split) {
        return None;
    }
    let (prefix, digest) = name.split_at(split);
    let digest = digest.strip_prefix('-')?;
    if !digest
        .bytes()
        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    if prefix == "contributor" {
        return Some(UncertainKind::Contributor);
    }
    // `unknown-` and at least one role word: `[a-z]+` joined by single hyphens.
    let role = prefix.strip_prefix("unknown-")?;
    role.split('-')
        .all(|w| !w.is_empty() && w.bytes().all(|b| b.is_ascii_lowercase()))
        .then_some(UncertainKind::Unknown)
}

/// A numbered label: "Contributor #3", "Unknown user #1".
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct NameLabel {
    pub kind: UncertainKind,
    /// From 1, per kind, in order of first appearance in the log.
    pub number: u32,
}

impl fmt::Display for NameLabel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} #{}", self.kind.label(), self.number)
    }
}

/// How a person's name is drawn: as written, or as a label.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum DisplayName<'a> {
    Written(&'a str),
    Label(NameLabel),
}

impl fmt::Display for DisplayName<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DisplayName::Written(name) => f.write_str(name),
            DisplayName::Label(label) => label.fmt(f),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEX: &str = "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb";

    #[test]
    fn hosted_pseudonyms() {
        use UncertainKind::*;
        assert_eq!(
            uncertain_kind(&format!("contributor-{HEX}")),
            Some(Contributor)
        );
        for role in [
            "unknown-commit-author",
            "unknown-author",
            "unknown-reviewer",
            "unknown-requester",
            "unknown-merger",
            "unknown-closer",
            "unknown-reopener",
            "unknown-ready",
            "unknown-owner",
        ] {
            assert_eq!(
                uncertain_kind(&format!("{role}-{HEX}")),
                Some(Unknown),
                "{role}"
            );
        }
    }

    #[test]
    fn bare_hashes() {
        assert_eq!(uncertain_kind(HEX), Some(UncertainKind::Unknown));
        assert_eq!(uncertain_kind(&HEX[..40]), Some(UncertainKind::Unknown));
        assert_eq!(
            uncertain_kind(&HEX[..32].to_uppercase()),
            Some(UncertainKind::Unknown)
        );
        assert_eq!(uncertain_kind(&HEX[..31]), None);
    }

    #[test]
    fn names_drawn_as_written() {
        for name in [
            "",
            "Unknown",
            "jane",
            "acme/app",
            "deadbeef",
            "dependabot[bot]",
            "contributor",
            "contributor-",
            // wrong length or case after a known prefix
            &format!("contributor-{}", &HEX[..63]),
            &format!("contributor-{HEX}0"),
            &format!("contributor-{}", HEX.to_uppercase()),
            // unknown prefixes and malformed or missing roles
            &format!("unknown-{HEX}"),
            &format!("someone-{HEX}"),
            &format!("Contributor-{HEX}"),
            &format!("unknown--author-{HEX}"),
            &format!("unknown-Author-{HEX}"),
            &format!("unknown-author2-{HEX}"),
            &format!("unknownx-{HEX}"),
            &format!("{HEX}-x"),
            // a hash with a non-hex character in it
            &format!("{}g", &HEX[..40]),
        ] {
            assert_eq!(uncertain_kind(name), None, "{name}");
        }
    }

    #[test]
    fn non_ascii_names_are_safe() {
        // Byte length past the threshold with multi-byte characters must not panic.
        let name = "é".repeat(40);
        assert_eq!(uncertain_kind(&name), None);
        let name = format!("ü{}", "a".repeat(64));
        assert_eq!(uncertain_kind(&name), None);
    }

    #[test]
    fn label_text() {
        let label = NameLabel {
            kind: UncertainKind::Contributor,
            number: 3,
        };
        assert_eq!(label.to_string(), "Contributor #3");
        let label = NameLabel {
            kind: UncertainKind::Unknown,
            number: 1,
        };
        assert_eq!(DisplayName::Label(label).to_string(), "Unknown user #1");
        assert_eq!(DisplayName::Written("jane").to_string(), "jane");
    }
}
