//! Which folder received files go to: given, remembered, or asked for once.

use std::io::{self, BufRead, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::{env, fs};

use anyhow::{Context, bail};

/// How to talk to the person at the terminal.
pub struct Terminal<'a> {
    pub input: &'a mut dyn BufRead,
    pub output: &'a mut dyn Write,
}

/// Picks the folder. `None` means the person closed the question without an answer.
pub fn choose(
    remembered: Option<PathBuf>,
    home: Option<&Path>,
    terminal: Option<Terminal>,
) -> anyhow::Result<Option<PathBuf>> {
    let gone = match &remembered {
        Some(folder) if folder.is_dir() => return Ok(remembered),
        Some(folder) => Some(format!(
            "The folder used last time, {}, is not there. Is a drive unplugged?",
            folder.display()
        )),
        None => None,
    };
    let default = home.map(|home| home.join("Downloads").join("bumblebee"));
    match (terminal, gone) {
        (Some(terminal), gone) => {
            if let Some(gone) = gone {
                writeln!(terminal.output, "{gone}")?;
            }
            Ok(ask(default.as_deref(), home, terminal)?)
        }
        (None, Some(gone)) => bail!("{gone} Plug it in, or choose another folder with --dir"),
        (None, None) => default
            .map(Some)
            .context("cannot find your home folder; choose a folder with --dir"),
    }
}

fn ask(
    default: Option<&Path>,
    home: Option<&Path>,
    terminal: Terminal,
) -> io::Result<Option<PathBuf>> {
    let Terminal { input, output } = terminal;
    writeln!(output, "Where should received files be saved?")?;
    loop {
        match default {
            Some(default) => write!(
                output,
                "Press Enter to use {}, or type another folder: ",
                default.display()
            )?,
            None => write!(output, "Type a folder: ")?,
        }
        output.flush()?;
        let mut answer = String::new();
        if input.read_line(&mut answer)? == 0 {
            writeln!(output)?;
            return Ok(None);
        }
        let folder = match (answer.trim(), default) {
            ("", Some(default)) => default.to_path_buf(),
            ("", None) => continue,
            (answer, _) => expand_home(answer, home),
        };
        match prepare(&folder) {
            Ok(folder) => return Ok(Some(folder)),
            Err(error) => writeln!(output, "Sorry, {}.", explain(&folder, &error))?,
        }
    }
}

fn expand_home(answer: &str, home: Option<&Path>) -> PathBuf {
    match (answer.strip_prefix('~'), home) {
        (Some(""), Some(home)) => home.to_path_buf(),
        (Some(rest), Some(home)) if rest.starts_with(std::path::is_separator) => {
            home.join(&rest[1..])
        }
        _ => answer.into(),
    }
}

/// Creates the folder if needed and makes sure files can be put in it.
fn prepare(folder: &Path) -> io::Result<PathBuf> {
    let folder = std::path::absolute(folder)?;
    fs::create_dir_all(&folder)?;
    let trial = folder.join(".bumblebee-trial");
    fs::write(&trial, "")?;
    fs::remove_file(&trial)?;
    Ok(folder)
}

/// Why `folder` cannot be used, for people.
pub fn explain(folder: &Path, error: &io::Error) -> String {
    let shown = folder.display();
    if let Some(file) = folder.ancestors().find(|part| part.is_file()) {
        return format!("{} is a file, not a folder", file.display());
    }
    match error.kind() {
        ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => {
            format!("you are not allowed to save files in {shown}")
        }
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => {
            format!("the disk with {shown} is full")
        }
        ErrorKind::NotFound => format!("{shown} cannot be created there"),
        ErrorKind::InvalidInput | ErrorKind::InvalidFilename => {
            format!("{shown} is not a name that a folder can have")
        }
        _ => format!("{shown} cannot be used: {error}"),
    }
}

pub fn remembered() -> Option<PathBuf> {
    let folder = fs::read_to_string(memory()?).ok()?;
    Some(folder.trim_end_matches('\n').into()).filter(|folder: &PathBuf| folder.is_absolute())
}

pub fn remember(folder: &Path) -> io::Result<()> {
    let memory = memory().ok_or(io::ErrorKind::NotFound)?;
    if let Some(parent) = memory.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(memory, format!("{}\n", folder.display()))
}

/// The file that holds the last folder.
fn memory() -> Option<PathBuf> {
    Some(settings()?.join("save-folder"))
}

/// Where bumblebee keeps what belongs to the person and not to one save folder.
pub fn settings() -> Option<PathBuf> {
    let from = |name| {
        env::var_os(name)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    from("BUMBLEBEE_CONFIG_DIR").or_else(|| {
        let shared = if cfg!(windows) {
            from("APPDATA")
        } else if cfg!(target_os = "macos") {
            env::home_dir().map(|home| home.join("Library/Application Support"))
        } else {
            from("XDG_CONFIG_HOME").or_else(|| env::home_dir().map(|home| home.join(".config")))
        };
        Some(shared?.join("bumblebee"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Answers the question with `typed`; gives the folder and what was printed.
    fn answer(typed: &str, home: &Path, remembered: Option<PathBuf>) -> (Option<PathBuf>, String) {
        let mut output = Vec::new();
        let terminal = Terminal {
            input: &mut typed.as_bytes(),
            output: &mut output,
        };
        let folder = choose(remembered, Some(home), Some(terminal)).unwrap();
        (folder, String::from_utf8(output).unwrap())
    }

    #[test]
    fn enter_takes_the_suggestion_and_creates_it() {
        let home = tempfile::tempdir().unwrap();
        let expected = home.path().join("Downloads").join("bumblebee");
        let (folder, output) = answer("\n", home.path(), None);
        assert_eq!(
            output,
            format!(
                "Where should received files be saved?\n\
                 Press Enter to use {}, or type another folder: ",
                expected.display()
            )
        );
        assert!(expected.is_dir());
        assert_eq!(folder, Some(expected));
    }

    #[test]
    fn a_typed_folder_may_start_at_home() {
        let home = tempfile::tempdir().unwrap();
        let (folder, _) = answer("~/from phone\n", home.path(), None);
        assert_eq!(folder, Some(home.path().join("from phone")));
        assert_eq!(answer("~\n", home.path(), None).0, Some(home.path().into()));
    }

    #[test]
    fn a_folder_that_cannot_be_used_is_explained_and_asked_again() {
        let home = tempfile::tempdir().unwrap();
        fs::write(home.path().join("file"), "").unwrap();
        let (folder, output) = answer("~/file\n~/good\n", home.path(), None);
        assert_eq!(folder, Some(home.path().join("good")));
        assert!(
            output.contains("file is a file, not a folder.\n"),
            "{output}"
        );
        assert_eq!(output.matches("Press Enter").count(), 2);
    }

    #[test]
    fn closing_the_question_chooses_nothing() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(answer("", home.path(), None).0, None);
        assert_eq!(fs::read_dir(home.path()).unwrap().count(), 0);
    }

    #[test]
    fn a_remembered_folder_is_used_without_asking() {
        let home = tempfile::tempdir().unwrap();
        let known = home.path().to_path_buf();
        assert_eq!(
            answer("", home.path(), Some(known.clone())),
            (Some(known.clone()), String::new())
        );
        assert_eq!(
            choose(Some(known.clone()), None, None).unwrap(),
            Some(known)
        );
    }

    #[test]
    fn a_remembered_folder_that_is_gone_is_not_recreated() {
        let home = tempfile::tempdir().unwrap();
        let gone = home.path().join("usb");
        let error = choose(Some(gone.clone()), Some(home.path()), None).unwrap_err();
        assert!(error.to_string().contains("--dir"));
        let (folder, output) = answer("~/here\n", home.path(), Some(gone.clone()));
        assert_eq!(folder, Some(home.path().join("here")));
        assert!(output.contains("is not there"));
        assert!(!gone.exists());
    }

    #[test]
    fn without_a_terminal_the_default_is_used() {
        let home = Path::new("/home/bee");
        let folder = choose(None, Some(home), None).unwrap();
        assert_eq!(folder, Some(home.join("Downloads").join("bumblebee")));
    }

    #[test]
    fn problems_with_a_folder_are_told_in_words() {
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join("file");
        fs::write(&file, "").unwrap();
        let problem = |folder: &Path| explain(folder, &prepare(folder).unwrap_err());
        let expected = format!("{} is a file, not a folder", file.display());
        assert_eq!(problem(&file), expected);
        assert_eq!(problem(&file.join("a/b")), expected);
        #[cfg(target_os = "linux")]
        assert_eq!(
            problem(Path::new("/proc/x")),
            "/proc/x cannot be created there"
        );
        let denied = explain(Path::new("/x"), &io::ErrorKind::PermissionDenied.into());
        assert_eq!(denied, "you are not allowed to save files in /x");
    }
}
