//! How files are cut into chunks, and how chunks travel.
//!
//! Server mode and direct mode use the same chunk size and the same frame:
//! `file: u32 | chunk: u32 | length: u32 | blake3: 32 bytes | data`, integers little-endian.
//! `web/src/chunk.ts` is the other half of this contract.

use crate::{Error, Result};

pub const CHUNK_SIZE: u64 = 8 * 1024 * 1024;
pub const FRAME_HEADER: usize = 44;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Frame<'a> {
    pub file: u32,
    pub chunk: u32,
    pub hash: [u8; 32],
    pub data: &'a [u8],
}

impl Frame<'_> {
    pub fn is_intact(&self) -> bool {
        blake3::hash(self.data) == blake3::Hash::from_bytes(self.hash)
    }
}

pub fn count(size: u64) -> u64 {
    size.div_ceil(CHUNK_SIZE)
}

/// Length of one chunk, or `None` when the file has no such chunk.
pub fn len(size: u64, chunk: u32) -> Option<u64> {
    let start = u64::from(chunk) * CHUNK_SIZE;
    (start < size).then(|| (size - start).min(CHUNK_SIZE))
}

pub fn encode(file: u32, chunk: u32, data: &[u8], out: &mut Vec<u8>) {
    out.extend_from_slice(&file.to_le_bytes());
    out.extend_from_slice(&chunk.to_le_bytes());
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(blake3::hash(data).as_bytes());
    out.extend_from_slice(data);
}

pub fn decode(mut body: &[u8]) -> Result<Vec<Frame<'_>>> {
    let truncated = || Error::Invalid("the chunk data is cut short".into());
    let mut frames = Vec::new();
    while !body.is_empty() {
        let (header, rest) = body.split_at_checked(FRAME_HEADER).ok_or_else(truncated)?;
        let int = |at: usize| u32::from_le_bytes(header[at..at + 4].try_into().expect("4 bytes"));
        let (data, rest) = rest
            .split_at_checked(int(8) as usize)
            .ok_or_else(truncated)?;
        frames.push(Frame {
            file: int(0),
            chunk: int(4),
            hash: header[12..].try_into().expect("32 bytes"),
            data,
        });
        body = rest;
    }
    Ok(frames)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_sizes_into_chunks() {
        assert_eq!(count(0), 0);
        assert_eq!(count(1), 1);
        assert_eq!(count(CHUNK_SIZE), 1);
        assert_eq!(count(CHUNK_SIZE + 1), 2);
        assert_eq!(len(CHUNK_SIZE + 1, 1), Some(1));
        assert_eq!(len(CHUNK_SIZE, 1), None);
        assert_eq!(len(0, 0), None);
    }

    #[test]
    fn frames_survive_a_round_trip() {
        let mut body = Vec::new();
        encode(1, 2, b"hello", &mut body);
        encode(3, 0, b"", &mut body);
        let frames = decode(&body).unwrap();
        assert_eq!(
            (frames[0].file, frames[0].chunk, frames[0].data),
            (1, 2, &b"hello"[..])
        );
        assert_eq!((frames[1].file, frames[1].data.len()), (3, 0));
        assert!(frames.iter().all(Frame::is_intact));
        assert!(decode(&body[..body.len() - 1]).is_err());
    }

    /// The same bytes are asserted in `web/src/chunk.test.ts`.
    #[test]
    fn frame_layout_is_stable() {
        let mut body = Vec::new();
        encode(1, 258, b"bee", &mut body);
        assert_eq!(&body[..12], &[1, 0, 0, 0, 2, 1, 0, 0, 3, 0, 0, 0]);
        assert_eq!(&body[12..44], blake3::hash(b"bee").as_bytes());
        assert_eq!(&body[44..], b"bee");
    }
}
