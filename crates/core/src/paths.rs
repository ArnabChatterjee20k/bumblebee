//! Turning names sent by another device into safe places on this disk.

use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use crate::{Error, Result};

/// Leaves room for a " (123)" suffix under the 255-byte limit most file systems have.
const MAX_COMPONENT: usize = 240;
const MAX_PATH: usize = 4096;

/// Cleans a `/`-separated relative path so it always stays inside the folder it is joined to.
/// `windows` applies the stricter naming rules of Windows.
pub fn clean(path: &str, windows: bool) -> Result<String> {
    if path.len() > MAX_PATH {
        return Err(Error::Invalid("a file path is too long".into()));
    }
    let parts: Vec<&str> = path.split('/').collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
        return Err(Error::Invalid(format!("unsafe file path: {path:?}")));
    }
    let cleaned: Vec<String> = parts.iter().map(|p| clean_component(p, windows)).collect();
    Ok(cleaned.join("/"))
}

fn clean_component(name: &str, windows: bool) -> String {
    let mut name: String = name
        .chars()
        .map(|c| match c {
            _ if c.is_control() => '_',
            '\\' => '_',
            '<' | '>' | ':' | '"' | '|' | '?' | '*' if windows => '_',
            _ => c,
        })
        .collect();
    if windows {
        let kept = name.trim_end_matches(['.', ' ']).len();
        name.replace_range(kept.., &"_".repeat(name.len() - kept));
        if is_reserved_on_windows(&name) {
            name.insert(0, '_');
        }
    }
    // Our own state lives in a folder with this name.
    if name.eq_ignore_ascii_case(".bumblebee") {
        name.insert(0, '_');
    }
    shorten(&name)
}

fn is_reserved_on_windows(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end();
    let upper = stem.to_uppercase();
    let numbered = |prefix: &str| {
        upper
            .strip_prefix(prefix)
            .is_some_and(|n| n.chars().count() == 1 && n.contains(|c| "123456789¹²³".contains(c)))
    };
    matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || numbered("COM")
        || numbered("LPT")
}

fn shorten(name: &str) -> String {
    if name.len() <= MAX_COMPONENT {
        return name.to_string();
    }
    let (stem, extension) = split_extension(name);
    let extension = if extension.len() > 32 { "" } else { extension };
    let mut end = MAX_COMPONENT - extension.len();
    while !stem.is_char_boundary(end.min(stem.len())) {
        end -= 1;
    }
    format!("{}{extension}", &stem[..end.min(stem.len())])
}

/// Splits `"a.tar.gz"` into `("a.tar", ".gz")`. A leading dot is part of the name.
fn split_extension(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(at) if at > 0 => name.split_at(at),
        _ => (name, ""),
    }
}

/// `"a.txt"` and 2 give `"a (2).txt"`.
pub fn numbered(name: &str, number: u32) -> String {
    let (stem, extension) = split_extension(name);
    format!("{stem} ({number}){extension}")
}

/// `"a.txt"`, `"a (1).txt"`, `"a (2).txt"`, …
fn candidates(name: &str) -> impl Iterator<Item = String> + '_ {
    std::iter::once(name.to_string()).chain((1..).map(|n| numbered(name, n)))
}

/// Creates an empty file under a name that was free, so nothing is ever overwritten.
pub fn reserve_file(wanted: &Path) -> io::Result<PathBuf> {
    reserve(wanted, |path| {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map(drop)
    })
}

/// Creates a folder under a name that was free.
pub fn reserve_dir(wanted: &Path) -> io::Result<PathBuf> {
    reserve(wanted, |path| fs::create_dir(path))
}

fn reserve(wanted: &Path, create: impl Fn(&Path) -> io::Result<()>) -> io::Result<PathBuf> {
    let name = wanted
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(io::ErrorKind::InvalidInput)?;
    for candidate in candidates(name) {
        let path = wanted.with_file_name(candidate);
        match create(&path) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            // Windows says "access denied" when a folder already has the name.
            Err(_) if path.exists() => {}
            Err(e) => return Err(e),
        }
    }
    unreachable!("candidate names never run out")
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn rejects_paths_that_leave_the_folder() {
        for path in [
            "",
            "/etc/passwd",
            "../a",
            "a/../../b",
            "a//b",
            "a/",
            ".",
            "a/./b",
        ] {
            assert!(clean(path, false).is_err(), "{path:?}");
        }
    }

    #[test]
    fn keeps_ordinary_names() {
        for path in [
            "a.txt",
            "photos/2024/अर्णब.jpg",
            "🐝/.hidden",
            "a:b?.txt",
            "...",
        ] {
            assert_eq!(clean(path, false).unwrap(), path);
        }
    }

    #[test]
    fn applies_windows_rules() {
        assert_eq!(clean("a:b?.txt", true).unwrap(), "a_b_.txt");
        assert_eq!(clean("CON", true).unwrap(), "_CON");
        assert_eq!(clean("com1.txt", true).unwrap(), "_com1.txt");
        assert_eq!(clean("COM10", true).unwrap(), "COM10");
        assert_eq!(clean("name. ", true).unwrap(), "name__");
        assert_eq!(clean("...", true).unwrap(), "___");
        assert_eq!(clean("C:/x", true).unwrap(), "C_/x");
    }

    #[test]
    fn protects_our_state_folder() {
        assert_eq!(
            clean(".bumblebee/state.db", false).unwrap(),
            "_.bumblebee/state.db"
        );
    }

    #[test]
    fn shortens_long_names_and_keeps_the_extension() {
        let name = clean(&format!("{}.jpeg", "é".repeat(200)), false).unwrap();
        assert!(name.len() <= MAX_COMPONENT && name.ends_with(".jpeg"));
    }

    #[test]
    fn never_overwrites() {
        let dir = tempfile::tempdir().unwrap();
        let wanted = dir.path().join("a.tar.gz");
        assert_eq!(reserve_file(&wanted).unwrap(), wanted);
        assert_eq!(
            reserve_file(&wanted).unwrap(),
            dir.path().join("a.tar (1).gz")
        );
        assert_eq!(
            reserve_dir(&wanted).unwrap(),
            dir.path().join("a.tar (2).gz")
        );
    }

    proptest! {
        #[test]
        fn cleaned_paths_stay_inside(path in "(\\PC|[./\\\\:]){0,300}", windows: bool) {
            if let Ok(cleaned) = clean(&path, windows) {
                // Windows itself reads "a:" as a drive, and there the stricter rules always apply.
                if windows || !cfg!(windows) {
                    let relative = Path::new(&cleaned);
                    prop_assert!(relative.components().all(|c| matches!(c, std::path::Component::Normal(_))));
                }
                prop_assert!(cleaned.split('/').all(|p| p.len() <= MAX_COMPONENT + 1));
            }
        }
    }
}
