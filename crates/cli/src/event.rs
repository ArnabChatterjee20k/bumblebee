//! What happens while the server runs, in one line each for the terminal.

use std::fmt;

#[derive(Debug, Clone)]
pub enum Event {
    Connected {
        device: String,
    },
    Sent {
        by: String,
        what: String,
        /// `None` for this computer.
        to: Option<String>,
        /// The name in the save folder, when it had to be another one.
        saved_as: Option<String>,
        /// Files that arrived but could not be saved.
        problems: u64,
    },
    Downloaded {
        transfer: String,
        by: String,
        what: String,
    },
    /// Another `bumblebee send` offers files through this server.
    Offered {
        what: String,
    },
    Withdrawn {
        what: String,
    },
    /// Someone removed files on the page that this computer offered.
    Removed {
        transfer: String,
        what: String,
    },
    /// Something that has to be fixed on this computer.
    Trouble(String),
    /// The PIN and the link.
    InvitationChanged,
}

impl fmt::Display for Event {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Event::Connected { device } => write!(f, "{} connected", tidy(device)),
            Event::Sent {
                by,
                what,
                to,
                saved_as,
                problems,
            } => {
                write!(f, "{} sent {}", tidy(by), tidy(what))?;
                if let Some(to) = to {
                    write!(f, " for {}", tidy(to))?;
                }
                if let Some(name) = saved_as {
                    write!(f, ", saved as {}", tidy(name))?;
                }
                match problems {
                    0 => Ok(()),
                    1 => f.write_str(", but 1 file could not be saved. The page says why"),
                    n => write!(f, ", but {n} files could not be saved. The page says why"),
                }
            }
            Event::Downloaded { by, what, .. } => {
                write!(f, "{} downloaded {}", tidy(by), tidy(what))
            }
            Event::Offered { what } => write!(f, "Also offering {}", tidy(what)),
            Event::Withdrawn { what } => write!(f, "No longer offering {}", tidy(what)),
            Event::Removed { what, .. } => write!(
                f,
                "{} was removed on the page and is no longer offered",
                tidy(what)
            ),
            Event::Trouble(what) => f.write_str(what),
            Event::InvitationChanged => f.write_str(
                "The PIN and the link for new devices have changed. The settings on the page show them",
            ),
        }
    }
}

/// Names come from other devices. Without characters that move the cursor or turn the text around,
/// they cannot pretend to be something else that bumblebee says.
pub fn tidy(name: &str) -> String {
    const LONGEST: usize = 80;
    let turns = |c| matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    let lines = |c| matches!(c, '\u{2028}' | '\u{2029}');
    let mut shown = name
        .chars()
        .filter(|&c| !c.is_control() && !turns(c) && !lines(c));
    let mut start: String = shown.by_ref().take(LONGEST).collect();
    if shown.next().is_some() {
        start.push('…');
    }
    start
}

/// In decimal units, like the page.
pub fn size(bytes: u64) -> String {
    let mut value = bytes as f64;
    let mut units = ["B", "KB", "MB", "GB", "TB"].into_iter();
    let mut unit = units.next().unwrap_or_default();
    while value >= 999.5
        && let Some(larger) = units.next()
    {
        value /= 1000.0;
        unit = larger;
    }
    if value >= 99.5 || unit == "B" {
        format!("{value:.0} {unit}")
    } else {
        format!("{value:.1} {unit}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_cannot_change_the_terminal() {
        assert_eq!(
            tidy("a\u{1b}[2J\r\n\u{202e}b\u{9b}\u{2028}c 🐝"),
            "a[2Jbc 🐝"
        );
        assert_eq!(tidy(&"é".repeat(300)), format!("{}…", "é".repeat(80)));
    }

    #[test]
    fn sizes_are_short() {
        for (bytes, shown) in [
            (0, "0 B"),
            (999, "999 B"),
            (1000, "1.0 KB"),
            (999_600, "1.0 MB"),
            (111_000_000, "111 MB"),
            (2_540_000_000, "2.5 GB"),
        ] {
            assert_eq!(size(bytes), shown);
        }
    }
}
