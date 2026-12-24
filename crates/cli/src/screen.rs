//! What `serve` and `send` show: how to connect, and then a line for everything that happens.

use std::io::{self, IsTerminal, Write};

use qrcode::{Color, EcLevel, QrCode};
use terminal_size::{Height, Width, terminal_size};

use crate::http::{Invitation, Offer};

/// Modules around the code. Scanners need some light space there.
const BORDER: usize = 2;
const GAP: &str = "   ";
/// Narrower than this, text beside the code is hard to read.
const NARROWEST: usize = 34;
const SCAN: &str = "Scan this with your phone's camera.";
const WARNING: &str = "Your browser will warn that this is not private, because this computer made \
its own certificate. That is expected: tap Advanced, then Proceed.";

pub struct Screen {
    /// `None` when nobody watches, as in a script or a log.
    size: Option<Size>,
    with_code: bool,
}

#[derive(Clone, Copy)]
struct Size {
    width: usize,
    height: usize,
}

/// What a run has to say at the start, besides how to connect.
#[derive(Default)]
pub struct Start {
    pub title: String,
    pub saved_in: Option<String>,
    pub offer: Option<Offer>,
    /// Options that have no effect.
    pub unused: Vec<&'static str>,
    pub how_to_stop: &'static str,
}

impl Screen {
    pub fn new(with_code: bool) -> Self {
        let size = io::stdout().is_terminal().then(|| match terminal_size() {
            Some((Width(width), Height(height))) if width > 0 && height > 0 => Size {
                width: width.into(),
                height: height.into(),
            },
            _ => Size {
                width: 80,
                height: 24,
            },
        });
        Self { size, with_code }
    }

    pub fn start(&self, invitation: &Invitation, start: &Start) {
        print(&match self.size {
            Some(size) => self.compact(size, invitation, start),
            None => self.plain(invitation, start),
        });
    }

    /// Everything that was shown before is out of date. Without a terminal, secrets stay out of it.
    pub fn invitation_changed(&self, invitation: &Invitation) {
        let Some(size) = self.size else {
            return self.line(&crate::event::Event::InvitationChanged);
        };
        self.line(&"The PIN was changed. New devices need this now:");
        let start = Start::default();
        print(&self.compact(size, invitation, &start));
    }

    pub fn line(&self, text: &impl ToString) {
        let time = chrono::Local::now().format("%H:%M");
        print(&format!("{time}  {}\n", text.to_string()));
    }

    /// For `introduce`: `here` works on this computer, `other` on other devices.
    pub fn introduce(&self, here: Option<&str>, other: Option<&str>) {
        print(&self.introduction(here, other));
    }

    fn introduction(&self, here: Option<&str>, other: Option<&str>) -> String {
        const TITLE: &str =
            "bumblebee introduces devices to each other, and never sees their files.";
        const GUIDE: &str =
            "See https://github.com/ArnabChatterjee20k/bumblebee/blob/main/docs/hosting.md";
        const STOP: &str = "Press Ctrl-C to stop.";
        let reach = match other {
            Some(_) => {
                "These addresses work in your own network. For devices elsewhere, it needs a public address with https."
            }
            None => {
                "This address works only on this computer. For other devices, connect it to a network and leave out --bind, or put a proxy with https in front."
            }
        };
        let here = here.map(|link| format!("  On this computer:   {link}"));
        let other_line = other.map(|link| format!("  On another device:  {link}"));
        let mut lines = vec![String::new(), TITLE.into(), String::new()];
        lines.extend(here.iter().chain(&other_line).cloned());
        lines.extend(["", reach, GUIDE, "", STOP].map(String::from));

        // A code that fits; without one, the addresses are enough.
        if let (Some(size), Some(link)) = (self.size, other)
            && let Some(code) = code(link)
            && let Some(width) = size.width.checked_sub(code[0].chars().count() + GAP.len())
            && width >= NARROWEST
        {
            let beside = [
                TITLE,
                "",
                SCAN,
                "Or open this address on the phone:",
                link,
                "",
                reach,
            ];
            let beside: Vec<String> = beside
                .iter()
                .flat_map(|text| match text.is_empty() {
                    true => vec![String::new()],
                    false => wrap(text, width),
                })
                .collect();
            let mut with_code = vec![String::new()];
            with_code.extend(side_by_side(&code, &beside));
            with_code.extend(here.iter().map(|line| line.trim_start().to_string()));
            with_code.extend([GUIDE, STOP].map(String::from));
            let rows: usize = with_code.iter().map(|line| rows_of(line, size.width)).sum();
            if rows < size.height {
                lines = with_code;
            }
        }
        lines.join("\n") + "\n"
    }

    fn plain(&self, invitation: &Invitation, start: &Start) -> String {
        let mut lines = vec![String::new(), start.title.clone(), String::new()];
        let mut fact = |name: &str, value: &str| lines.push(format!("  {name:<19} {value}"));
        fact("On this computer:", &invitation.owner_link);
        fact("On another device:", &invitation.join_link);
        match &invitation.pin {
            Some(pin) => fact("PIN:", pin),
            None => fact("PIN:", "off, anyone on this network can connect"),
        }
        if is_encrypted(invitation) {
            fact("Certificate:", WARNING);
        }
        if let Some(folder) = &start.saved_in {
            fact("Files are saved in:", folder);
        }
        if let Some(offer) = &start.offer {
            fact("Offering:", &offer.to_string());
            for path in &offer.skipped {
                fact("Skipped:", &crate::event::tidy(path));
            }
        }
        if let Some(unused) = unused(start) {
            fact("Not used:", &unused);
        }
        if self.with_code
            && let Some(code) = code(&invitation.join_link)
        {
            lines.extend([String::new(), SCAN.to_string(), String::new()]);
            lines.extend(code);
        }
        lines.extend([String::new(), start.how_to_stop.to_string()]);
        lines.join("\n") + "\n"
    }

    /// Fits a small window, so nobody has to scroll up to the code or the PIN.
    fn compact(&self, size: Size, invitation: &Invitation, start: &Start) -> String {
        let mut above = Vec::new();
        if let Some(offer) = &start.offer {
            const MOST: usize = 5;
            let skipped = offer.skipped.iter().take(MOST);
            above.extend(skipped.map(|path| format!("Skipped: {}", crate::event::tidy(path))));
            if offer.skipped.len() > MOST {
                above.push(format!("Skipped: {} more", offer.skipped.len() - MOST));
            }
        }
        let mut below = Vec::new();
        if !start.title.is_empty() {
            below.push(format!("On this computer: {}", invitation.owner_link));
        }
        if let Some(folder) = &start.saved_in {
            below.push(format!("Files are saved in: {folder}"));
        }
        below.extend(
            start
                .offer
                .as_ref()
                .map(|offer| format!("Offering: {offer}")),
        );
        below.extend(unused(start).map(|unused| format!("Not used: {unused}")));

        let code = self
            .with_code
            .then(|| code(&invitation.join_link))
            .flatten();
        // One line stays free for the cursor.
        let fits = |lines: &[String]| {
            let rows = lines.iter().chain(&below);
            rows.map(|line| rows_of(line, size.width)).sum::<usize>() < size.height
        };
        let main = code
            .as_ref()
            .and_then(|code| {
                let taken = code[0].chars().count() + GAP.len();
                let width = size.width.checked_sub(taken)?;
                let beside = (width >= NARROWEST)
                    .then(|| side_by_side(code, &how_to_connect(invitation, start, Some(SCAN), width)));
                let under = || [code.clone(), how_to_connect(invitation, start, Some(SCAN), size.width)].concat();
                beside.filter(|lines| fits(lines)).or_else(|| Some(under()).filter(|lines| fits(lines)))
            })
            .unwrap_or_else(|| {
                let missing = "Make this window larger and start again to get a code that your phone can scan.";
                how_to_connect(invitation, start, code.map(|_| missing), size.width)
            });
        [above, vec![String::new()], main, below]
            .concat()
            .join("\n")
            + "\n"
    }
}

fn print(text: &str) {
    // Unlike `print!`, goes on when nobody can read it any more.
    let mut output = io::stdout().lock();
    let _ = output
        .write_all(text.as_bytes())
        .and_then(|()| output.flush());
}

fn is_encrypted(invitation: &Invitation) -> bool {
    invitation.join_link.starts_with("https:")
}

fn unused(start: &Start) -> Option<String> {
    let options = start.unused.join(" and ");
    (!options.is_empty())
        .then(|| format!("{options}, because the running bumblebee keeps its settings"))
}

fn how_to_connect(
    invitation: &Invitation,
    start: &Start,
    about_code: Option<&str>,
    width: usize,
) -> Vec<String> {
    let link = &invitation.join_link;
    let address = link
        .split_once("/#")
        .map_or(link.as_str(), |(address, _)| address);
    let or = if about_code == Some(SCAN) {
        "Or open"
    } else {
        "Open"
    };
    let pin = match &invitation.pin {
        Some(pin) => format!("and type this PIN: {pin}"),
        None => "No PIN is needed: anyone on this network can connect.".to_string(),
    };
    let connect = [
        format!("{or} this address on the phone:"),
        address.to_string(),
        pin,
    ];
    let parts: [&[&str]; 5] = [
        &[&start.title],
        about_code.as_slice(),
        &connect.each_ref().map(String::as_str),
        if is_encrypted(invitation) {
            &[WARNING]
        } else {
            &[]
        },
        &[start.how_to_stop],
    ];
    let mut lines = Vec::new();
    for part in parts {
        let wrapped: Vec<String> = part.iter().flat_map(|text| wrap(text, width)).collect();
        if !wrapped.is_empty() && !lines.is_empty() {
            lines.push(String::new());
        }
        lines.extend(wrapped);
    }
    lines
}

fn side_by_side(left: &[String], right: &[String]) -> Vec<String> {
    let width = left[0].chars().count();
    (0..left.len().max(right.len()))
        .map(|row| {
            let (left, right) = (left.get(row), right.get(row));
            let left = left.map_or("", String::as_str);
            let line = format!("{left:<width$}{GAP}{}", right.map_or("", String::as_str));
            line.trim_end().to_string()
        })
        .collect()
}

/// Breaks a word only when it is longer than a line, as the name of a folder can be.
fn wrap(text: &str, width: usize) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    for word in text.split_whitespace() {
        match lines.last_mut() {
            Some(line) if columns(line) + 1 + columns(word) <= width => line.push(' '),
            _ => lines.push(String::new()),
        }
        for letter in word.chars() {
            match lines.last_mut() {
                Some(line) if columns(line) + columns_of(letter) <= width => line.push(letter),
                _ => lines.push(letter.to_string()),
            }
        }
    }
    lines
}

fn rows_of(line: &str, width: usize) -> usize {
    columns(line).div_ceil(width).max(1)
}

fn columns(text: &str) -> usize {
    text.chars().map(columns_of).sum()
}

/// Chinese, Japanese and Korean characters and emoji take two columns.
fn columns_of(letter: char) -> usize {
    match letter {
        '\u{1100}'..='\u{115f}' | '\u{2e80}'..='\u{ffff}' | '\u{1f000}'.. => 2,
        _ => 1,
    }
}

/// The QR code, two rows of modules to a line. Terminals are mostly dark, so the light modules are
/// drawn. `None` for a link that is too long.
fn code(link: &str) -> Option<Vec<String>> {
    // Low error correction keeps it small, and screens do not get dirty.
    let code = QrCode::with_error_correction_level(link, EcLevel::L).ok()?;
    let modules = code.width() + 2 * BORDER;
    let is_light = |x: usize, y: usize| {
        let inside = |at: usize| at.checked_sub(BORDER).filter(|&at| at < code.width());
        match (inside(x), inside(y)) {
            (Some(x), Some(y)) => code[(x, y)] == Color::Light,
            _ => y < modules,
        }
    };
    let line = |y: usize| {
        (0..modules)
            .map(|x| match (is_light(x, y), is_light(x, y + 1)) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            })
            .collect()
    };
    Some((0..modules).step_by(2).map(line).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn invitation(scheme: &str, address: &str) -> Invitation {
        Invitation {
            owner_link: format!("{scheme}://127.0.0.1:7878/#owner={}", "f".repeat(32)),
            join_link: format!("{scheme}://{address}:7878/#join={}", "9".repeat(39)),
            pin: Some("482913".into()),
        }
    }

    fn start() -> Start {
        Start {
            title: "bumblebee is ready.".into(),
            saved_in: Some("/home/bee/Downloads/bumblebee  (change with --dir)".into()),
            offer: Some(Offer {
                id: String::new(),
                label: "holiday".into(),
                files: 120,
                skipped: Vec::new(),
            }),
            unused: Vec::new(),
            how_to_stop: "It says below who has downloaded your files. Press Ctrl-C to stop.",
        }
    }

    fn show(width: usize, height: usize, invitation: &Invitation) -> String {
        let screen = Screen {
            size: None,
            with_code: true,
        };
        screen.compact(Size { width, height }, invitation, &start())
    }

    #[test]
    fn everything_fits_a_usual_window() {
        for scheme in ["http", "https"] {
            let shown = show(80, 24, &invitation(scheme, "192.168.100.100"));
            assert!(shown.lines().count() < 24, "{shown}");
            assert!(
                shown.lines().all(|line| line.chars().count() <= 80),
                "{shown}"
            );
            for part in [
                "██",
                SCAN,
                &format!("{scheme}://192.168.100.100:7878\n"),
                "PIN: 482913",
                "holiday (120 files)",
                "/home/bee/Downloads/bumblebee",
                "Ctrl-C",
            ] {
                assert!(shown.contains(part), "{part} is missing:\n{shown}");
            }
            assert_eq!(shown.contains("Your browser will warn"), scheme == "https");
        }
    }

    #[test]
    fn a_long_folder_beside_the_code_stays_in_its_column() {
        let screen = Screen {
            size: None,
            with_code: true,
        };
        let size = Size {
            width: 80,
            height: 24,
        };
        let long = "a".repeat(80);
        for folder in [
            &long[..44],
            &long,
            "/家族/照片/从手机收到的文件/二〇二六年十二月",
        ] {
            let start = Start {
                title: format!("bumblebee is already running for {folder}, and offers your files."),
                saved_in: None,
                ..start()
            };
            let shown = screen.compact(size, &invitation("http", "192.168.1.5"), &start);
            let beside: Vec<_> = shown.lines().filter(|l| l.contains(['█', '▀'])).collect();
            assert!(!beside.is_empty());
            for line in beside {
                // Chinese characters are two columns wide.
                let wide = line.chars().filter(|c| ('一'..='龥').contains(c)).count();
                assert!(line.chars().count() + wide <= 80, "{line}");
            }
            let shown: String = shown.split([' ', '\n', '█', '▀', '▄']).collect();
            assert!(shown.contains(folder), "{shown}");
        }
    }

    #[test]
    fn introduce_shows_a_code_when_a_phone_can_use_it() {
        let here = Some("http://127.0.0.1:7878");
        let other = Some("http://192.168.100.100:65535");
        let show = |size: Option<(usize, usize)>, other| {
            let size = size.map(|(width, height)| Size { width, height });
            let with_code = true;
            Screen { size, with_code }.introduction(here, other)
        };
        let shown = show(Some((80, 24)), other);
        assert!(shown.contains("██") && shown.contains(SCAN), "{shown}");
        assert!(shown.contains("192.168.100.100:65535\n"), "{shown}");
        assert!(shown.lines().count() < 24, "{shown}");
        assert!(shown.lines().all(|line| line.chars().count() <= 80));
        // In a log, in a small window, and for an address that only works on this computer.
        for (size, other) in [
            (None, other),
            (Some((80, 12)), other),
            (Some((50, 24)), other),
            (Some((80, 24)), None),
        ] {
            let shown = show(size, other);
            assert!(!shown.contains("██") && !shown.contains(SCAN), "{shown}");
            assert!(shown.contains("http://127.0.0.1:7878"), "{shown}");
            assert!(other.is_none_or(|link| shown.contains(link)), "{shown}");
        }
    }

    #[test]
    fn a_narrow_window_has_the_text_under_the_code() {
        let shown = show(60, 40, &invitation("http", "192.168.1.5"));
        assert!(shown.lines().any(|line| line == SCAN), "{shown}");
        assert!(shown.contains("██"), "{shown}");
    }

    #[test]
    fn a_window_too_small_for_the_code_says_so() {
        for (width, height) in [(80, 15), (30, 60), (50, 24)] {
            let shown = show(width, height, &invitation("http", "192.168.1.5"));
            assert!(!shown.contains("██"), "{shown}");
            assert!(shown.contains("Make this window"), "{shown}");
            assert!(shown.contains("482913"), "{shown}");
        }
    }
}
