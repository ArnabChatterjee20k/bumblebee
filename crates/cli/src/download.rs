//! Sending a file, or something that reads like one, with support for going on where it stopped.

use std::io::{self, ErrorKind, Read};
use std::ops::Range;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use tokio::sync::mpsc;
use tokio::time::sleep;
use tokio_stream::StreamExt;
use tokio_stream::wrappers::ReceiverStream;

use crate::network::TakesItsTime;

const BLOCK: u64 = 1024 * 1024;
/// How often to say that the next block is still being read.
const STILL_READING: Duration = Duration::from_millis(500);
/// Characters RFC 8187 allows as they are.
const PLAIN: AsciiSet = NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

pub struct Download {
    pub name: String,
    pub content_type: String,
    pub size: u64,
    /// Changes whenever the contents do. Without the quotes.
    pub etag: String,
}

impl Download {
    /// `open` gives a reader that starts at the given position. `sent` hears which bytes went out.
    pub fn respond<R: Read + Send + 'static>(
        self,
        request: &HeaderMap,
        open: impl FnOnce(u64) -> io::Result<R>,
        sent: impl Fn(Sent) + Send + Sync + 'static,
    ) -> io::Result<Response> {
        let etag = format!("\"{}\"", self.etag);
        let text = |name| request.get(name).and_then(|v| v.to_str().ok());
        let unchanged = text(header::IF_RANGE).is_none_or(|known| known == etag);
        let range = match text(header::RANGE) {
            Some(range) if unchanged => parse_range(range, self.size),
            _ => Wanted::Whole,
        };
        let (status, start, length) = match range {
            Wanted::Whole => (StatusCode::OK, 0, self.size),
            Wanted::Part { start, end } => (StatusCode::PARTIAL_CONTENT, start, end - start + 1),
            Wanted::Outside => {
                let headers = [(header::CONTENT_RANGE, format!("bytes */{}", self.size))];
                return Ok((StatusCode::RANGE_NOT_SATISFIABLE, headers).into_response());
            }
        };
        let sent = Arc::new(sent);
        let last = Arc::new(Mutex::new((length == 0).then_some(start..start)));
        let taken = {
            let (sent, last) = (sent.clone(), last.clone());
            move || {
                let last = last.lock().unwrap_or_else(PoisonError::into_inner).take();
                last.into_iter().for_each(|last| sent(Sent::Taken(last)));
            }
        };
        let reading = {
            let sent = sent.clone();
            move || sent(Sent::Nothing)
        };
        let end = start + length;
        let on_its_way = move |bytes: Range<u64>| match bytes.end == end {
            true => {
                sent(Sent::OnItsWay(bytes.clone()));
                *last.lock().unwrap_or_else(PoisonError::into_inner) = Some(bytes);
            }
            false => sent(Sent::Taken(bytes)),
        };
        let mut response = (
            status,
            [
                (header::CONTENT_TYPE, self.content_type),
                (header::CONTENT_LENGTH, length.to_string()),
                (header::CONTENT_DISPOSITION, attachment(&self.name)),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (header::ETAG, etag),
                (header::CACHE_CONTROL, "private, no-cache".to_string()),
            ],
            stream(open(start)?, start, length, reading, on_its_way),
        )
            .into_response();
        response
            .extensions_mut()
            .insert(TakesItsTime(Arc::new(taken)));
        if status == StatusCode::PARTIAL_CONTENT {
            let range = format!("bytes {start}-{}/{}", start + length - 1, self.size);
            response.headers_mut().insert(
                header::CONTENT_RANGE,
                range.parse().expect("digits are a valid header"),
            );
        }
        Ok(response)
    }
}

/// A piece of a download. The end of an answer stays with the system for a while, so all of a file
/// is not said too early.
pub enum Sent {
    /// The browser waits for this computer. The start of a large file in a zip takes long, because
    /// its checksum comes first.
    Nothing,
    /// The end of an answer, when it goes out.
    OnItsWay(Range<u64>),
    /// Anything before, and the end when the browser has it.
    Taken(Range<u64>),
}

/// Always a download, never shown: a received page must not run as part of bumblebee.
fn attachment(name: &str) -> String {
    let simple: String = name
        .chars()
        .map(|c| match c {
            '"' | '\\' | '%' => '_',
            ' '..='~' => c,
            _ => '_',
        })
        .collect();
    let encoded = utf8_percent_encode(name, &PLAIN);
    format!("attachment; filename=\"{simple}\"; filename*=UTF-8''{encoded}")
}

#[derive(Debug, PartialEq)]
enum Wanted {
    Whole,
    /// Both ends included.
    Part {
        start: u64,
        end: u64,
    },
    Outside,
}

/// A header that makes no sense, or asks for several ranges, may be ignored (RFC 9110).
fn parse_range(header: &str, size: u64) -> Wanted {
    let parse = || {
        let (first, last) = header.strip_prefix("bytes=")?.trim().split_once('-')?;
        if first.is_empty() {
            let length: u64 = last.parse().ok()?;
            let start = size.saturating_sub(length);
            return Some((start, size.saturating_sub(1), length > 0));
        }
        let start: u64 = first.parse().ok()?;
        let end = match last {
            "" => u64::MAX,
            last => last.parse().ok()?,
        };
        (start <= end).then_some((start, end.min(size.saturating_sub(1)), true))
    };
    match parse() {
        None => Wanted::Whole,
        Some((start, end, true)) if start < size => Wanted::Part { start, end },
        Some(_) => Wanted::Outside,
    }
}

/// Reads ahead a little, off the async threads, and never holds more than a few blocks.
fn stream(
    mut reader: impl Read + Send + 'static,
    mut start: u64,
    mut left: u64,
    reading: impl Fn() + Send + 'static,
    sent: impl Fn(Range<u64>) + Send + 'static,
) -> Body {
    let (sender, blocks) = mpsc::channel(2);
    tokio::spawn(async move {
        while left > 0 {
            let want = left.min(BLOCK);
            let mut read = tokio::task::spawn_blocking(move || {
                let mut block = Vec::with_capacity(want as usize);
                let result = (&mut reader).take(want).read_to_end(&mut block);
                (reader, result.map(|_| Bytes::from(block)))
            });
            let read = loop {
                tokio::select! {
                    read = &mut read => break read,
                    () = sender.closed() => return,
                    () = sleep(STILL_READING) => reading(),
                }
            };
            let Ok((back, block)) = read else {
                return;
            };
            reader = back;
            let block = block.and_then(|block| match block.len() as u64 == want {
                true => Ok(block),
                false => Err(io::Error::from(ErrorKind::UnexpectedEof)),
            });
            left -= want;
            // An error cuts the connection, so the browser knows the file is not whole.
            let failed = block.is_err();
            if sender.send(block).await.is_err() || failed {
                return;
            }
        }
    });
    // The next block is asked for when the connection can take it, so this is close to what arrived.
    Body::from_stream(ReceiverStream::new(blocks).map(move |block| {
        if let Ok(block) = &block {
            let end = start + block.len() as u64;
            sent(start..end);
            start = end;
        }
        block
    }))
}

/// Which parts of a file a browser has. It asks for large files in parts, in any order.
#[derive(Default)]
pub struct Coverage {
    taken: Vec<Range<u64>>,
    on_their_way: Vec<Range<u64>>,
}

impl Coverage {
    pub fn add(&mut self, sent: Sent) {
        let (Sent::OnItsWay(new) | Sent::Taken(new)) = &sent else {
            return;
        };
        // A connection that breaks doesn't tell how much of its end arrived. The browser does, by
        // going on from there.
        let broken = self
            .on_their_way
            .iter()
            .filter(|end| end.contains(&new.start));
        let arrived: Vec<_> = broken.map(|end| end.start..new.start).collect();
        arrived.into_iter().for_each(|part| self.take(part));
        match sent {
            Sent::OnItsWay(end) if !self.on_their_way.contains(&end) => self.on_their_way.push(end),
            Sent::OnItsWay(_) | Sent::Nothing => {}
            Sent::Taken(part) => self.take(part),
        }
    }

    fn take(&mut self, mut new: Range<u64>) {
        self.taken.retain(|part| {
            let apart = part.end < new.start || new.end < part.start;
            if !apart {
                new = new.start.min(part.start)..new.end.max(part.end);
            }
            apart
        });
        self.taken.push(new);
    }

    pub fn is_all_of(&self, size: u64) -> bool {
        self.taken.contains(&(0..size))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_ranges() {
        let part = |start, end| Wanted::Part { start, end };
        for (header, expected) in [
            ("bytes=0-", part(0, 9)),
            ("bytes=2-4", part(2, 4)),
            ("bytes=2-400", part(2, 9)),
            ("bytes=-3", part(7, 9)),
            ("bytes=-30", part(0, 9)),
            ("bytes=-0", Wanted::Outside),
            ("bytes=10-", Wanted::Outside),
            ("bytes=4-2", Wanted::Whole),
            ("bytes=0-1,3-4", Wanted::Whole),
            ("lines=0-1", Wanted::Whole),
            ("bytes=a-b", Wanted::Whole),
        ] {
            assert_eq!(parse_range(header, 10), expected, "{header}");
        }
        assert_eq!(parse_range("bytes=0-", 0), Wanted::Outside);
    }

    #[test]
    fn parts_are_joined() {
        let mut parts = Coverage::default();
        for (part, whole) in [(6..10, false), (0..2, false), (4..6, false), (1..5, true)] {
            parts.add(Sent::Taken(part));
            assert_eq!(parts.is_all_of(10), whole);
        }
        let mut empty = Coverage::default();
        empty.add(Sent::Taken(0..0));
        assert!(empty.is_all_of(0));
    }

    #[test]
    fn an_end_that_broke_counts_as_far_as_the_browser_goes_on_from() {
        let mut parts = Coverage::default();
        parts.add(Sent::Taken(0..6));
        parts.add(Sent::OnItsWay(6..10));
        // It breaks at 8, and again at 9.
        parts.add(Sent::OnItsWay(8..10));
        parts.add(Sent::OnItsWay(9..10));
        assert!(!parts.is_all_of(10));
        parts.add(Sent::Taken(9..10));
        assert!(parts.is_all_of(10));
    }

    struct SlowDisk;

    impl Read for SlowDisk {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            std::thread::sleep(STILL_READING * 3);
            buffer.fill(1);
            Ok(buffer.len())
        }
    }

    #[tokio::test]
    async fn it_says_that_the_browser_waits_for_this_computer() {
        let download = Download {
            name: "film".into(),
            content_type: "video/mp4".into(),
            size: 10,
            etag: "film".into(),
        };
        let said = Arc::new(Mutex::new(Vec::new()));
        let hear = said.clone();
        let answer = download.respond(
            &HeaderMap::new(),
            |_| Ok(SlowDisk),
            move |sent| hear.lock().unwrap().push(matches!(sent, Sent::Nothing)),
        );
        let body = axum::body::to_bytes(answer.unwrap().into_body(), 10).await;
        assert_eq!(body.unwrap().len(), 10);
        let said = said.lock().unwrap();
        assert!(said.len() > 1 && said[0], "{said:?}");
        assert!(!said[said.len() - 1], "{said:?}");
    }

    #[test]
    fn names_are_safe_in_headers() {
        assert_eq!(
            attachment("a \"b\"\r\nछ.txt"),
            "attachment; filename=\"a _b____.txt\"; filename*=UTF-8''a%20%22b%22%0D%0A%E0%A4%9B.txt"
        );
    }
}
