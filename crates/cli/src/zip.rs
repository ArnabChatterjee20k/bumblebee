//! An uncompressed zip of many files, made while it is sent.
//!
//! Every length is known before the first byte, and the same files always give the same bytes, so
//! a zip can be downloaded in parts. Checksums go in front of each file, not behind it, because
//! some Android apps cannot read zips that do otherwise.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, Cursor, ErrorKind, Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::SystemTime;

use bumblebee_core::{TransferFile, paths};

const UTF8_NAMES: u16 = 1 << 11;
const NORMAL_VERSION: u16 = 20;
const ZIP64_VERSION: u16 = 45;
const MADE_ON_UNIX: u16 = 3 << 8;
const PLAIN_FILE: u32 = 0o100644 << 16;

/// Values from these on do not fit the original format and move to zip64 fields. Smaller in tests.
#[derive(Clone, Copy)]
struct Limits {
    size: u64,
    count: u64,
}

const LIMITS: Limits = Limits {
    size: 0xFFFF_FFFF,
    count: 0xFFFF,
};

pub struct Zip {
    entries: Vec<Entry>,
    limits: Limits,
    directory_start: u64,
    directory_size: u64,
    size: u64,
    etag: String,
}

struct Entry {
    name: String,
    location: PathBuf,
    size: u64,
    /// When the file changed, to notice if it does again.
    changed: SystemTime,
    /// Milliseconds since 1970, for the date inside the zip.
    modified: i64,
    start: u64,
    /// Filled in when first needed: it takes reading the whole file.
    checksum: OnceLock<u32>,
}

impl Zip {
    pub fn new(files: Vec<TransferFile>) -> io::Result<Self> {
        Self::with_limits(files, LIMITS)
    }

    fn with_limits(files: Vec<TransferFile>, limits: Limits) -> io::Result<Self> {
        let mut etag = blake3::Hasher::new();
        let mut names = UniqueNames::default();
        let mut entries = Vec::with_capacity(files.len());
        let mut start = 0;
        for file in files {
            let metadata = file.location.metadata()?;
            let entry = Entry {
                name: names.pick(file.path),
                location: file.location,
                size: metadata.len(),
                changed: metadata.modified()?,
                modified: file.modified,
                start,
                checksum: OnceLock::new(),
            };
            etag.update(format!("{:?}", (&entry.name, entry.size, entry.changed)).as_bytes());
            etag.update(&entry.modified.to_le_bytes());
            start += entry.local_header(0, limits).len() as u64 + entry.size;
            entries.push(entry);
        }
        let mut zip = Self {
            directory_start: start,
            directory_size: 0,
            size: 0,
            etag: etag.finalize().to_hex()[..32].to_string(),
            entries,
            limits,
        };
        zip.directory_size = zip
            .entries
            .iter()
            .map(|entry| entry.directory_record(0, limits).len() as u64)
            .sum();
        zip.size = zip.directory_start + zip.directory_size + zip.end().len() as u64;
        Ok(zip)
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    pub fn etag(&self) -> &str {
        &self.etag
    }

    /// What closes the zip and tells where its directory is.
    fn end(&self) -> Vec<u8> {
        let count = self.entries.len() as u64;
        let mut out = Vec::new();
        if count >= self.limits.count
            || self.directory_size >= self.limits.size
            || self.directory_start >= self.limits.size
        {
            let start = self.directory_start + self.directory_size;
            put32(&mut out, 0x0606_4b50);
            put64(&mut out, 44);
            put16(&mut out, MADE_ON_UNIX | ZIP64_VERSION);
            put16(&mut out, ZIP64_VERSION);
            put32(&mut out, 0);
            put32(&mut out, 0);
            put64(&mut out, count);
            put64(&mut out, count);
            put64(&mut out, self.directory_size);
            put64(&mut out, self.directory_start);
            put32(&mut out, 0x0706_4b50);
            put32(&mut out, 0);
            put64(&mut out, start);
            put32(&mut out, 1);
        }
        let short_count = match count >= self.limits.count {
            true => u16::MAX,
            false => count as u16,
        };
        put32(&mut out, 0x0605_4b50);
        put16(&mut out, 0);
        put16(&mut out, 0);
        put16(&mut out, short_count);
        put16(&mut out, short_count);
        put32(&mut out, self.limits.short(self.directory_size));
        put32(&mut out, self.limits.short(self.directory_start));
        put16(&mut out, 0);
        out
    }
}

impl Limits {
    fn short(self, value: u64) -> u32 {
        match value >= self.size {
            true => u32::MAX,
            false => value as u32,
        }
    }
}

impl Entry {
    fn local_header(&self, checksum: u32, limits: Limits) -> Vec<u8> {
        let mut extra = self.date_field();
        let large = self.size >= limits.size;
        if large {
            put16(&mut extra, 1);
            put16(&mut extra, 16);
            put64(&mut extra, self.size);
            put64(&mut extra, self.size);
        }
        let mut out = Vec::with_capacity(30 + self.name.len() + extra.len());
        put32(&mut out, 0x0403_4b50);
        self.put_common(&mut out, checksum, large, limits, &extra);
        out.extend_from_slice(self.name.as_bytes());
        out.extend_from_slice(&extra);
        out
    }

    fn directory_record(&self, checksum: u32, limits: Limits) -> Vec<u8> {
        let mut large = Vec::new();
        if self.size >= limits.size {
            put64(&mut large, self.size);
            put64(&mut large, self.size);
        }
        if self.start >= limits.size {
            put64(&mut large, self.start);
        }
        let mut extra = self.date_field();
        if !large.is_empty() {
            put16(&mut extra, 1);
            put16(&mut extra, large.len() as u16);
            extra.extend_from_slice(&large);
        }
        let mut out = Vec::with_capacity(46 + self.name.len() + extra.len());
        put32(&mut out, 0x0201_4b50);
        put16(&mut out, MADE_ON_UNIX | ZIP64_VERSION);
        self.put_common(&mut out, checksum, !large.is_empty(), limits, &extra);
        put16(&mut out, 0); // comment length
        put16(&mut out, 0); // disk
        put16(&mut out, 0); // internal attributes
        put32(&mut out, PLAIN_FILE);
        put32(&mut out, limits.short(self.start));
        out.extend_from_slice(self.name.as_bytes());
        out.extend_from_slice(&extra);
        out
    }

    /// The fields both headers share.
    fn put_common(
        &self,
        out: &mut Vec<u8>,
        checksum: u32,
        zip64: bool,
        limits: Limits,
        extra: &[u8],
    ) {
        let (date, time) = dos_date(self.modified);
        put16(out, if zip64 { ZIP64_VERSION } else { NORMAL_VERSION });
        put16(out, UTF8_NAMES);
        put16(out, 0); // stored
        put16(out, time);
        put16(out, date);
        put32(out, checksum);
        put32(out, limits.short(self.size));
        put32(out, limits.short(self.size));
        put16(out, self.name.len() as u16);
        put16(out, extra.len() as u16);
    }

    /// The exact time in UTC; the original fields have no time zone.
    fn date_field(&self) -> Vec<u8> {
        let mut out = Vec::new();
        if let Ok(seconds) = i32::try_from(self.modified / 1000)
            && self.modified > 0
        {
            put16(&mut out, 0x5455);
            put16(&mut out, 5);
            out.push(1);
            out.extend_from_slice(&seconds.to_le_bytes());
        }
        out
    }

    fn open(&self) -> io::Result<File> {
        let file = File::open(&self.location)?;
        let metadata = file.metadata()?;
        if metadata.len() != self.size || metadata.modified()? != self.changed {
            return Err(io::Error::other("a file changed while it was being sent"));
        }
        Ok(file)
    }

    fn checksum(&self) -> io::Result<u32> {
        if let Some(checksum) = self.checksum.get() {
            return Ok(*checksum);
        }
        let mut hasher = crc32fast::Hasher::new();
        let mut file = self.open()?;
        let mut block = vec![0; self.size.clamp(1, 1024 * 1024) as usize];
        loop {
            match file.read(&mut block)? {
                0 => break,
                read => hasher.update(&block[..read]),
            }
        }
        Ok(*self.checksum.get_or_init(|| hasher.finalize()))
    }
}

/// Two files picked from different folders can share a name; unpacking must not lose one.
#[derive(Default)]
struct UniqueNames {
    used: HashSet<String>,
    numbers: HashMap<String, u32>,
}

impl UniqueNames {
    fn pick(&mut self, path: String) -> String {
        let mut picked = path.clone();
        while !self.used.insert(picked.clone()) {
            let number = self.numbers.entry(path.clone()).or_default();
            *number += 1;
            picked = match path.rsplit_once('/') {
                Some((folder, name)) => format!("{folder}/{}", paths::numbered(name, *number)),
                None => paths::numbered(&path, *number),
            };
        }
        picked
    }
}

/// Reads a zip from any position. Holds one header or an open file at a time.
pub struct ZipReader {
    zip: Arc<Zip>,
    part: Part,
    /// Bytes of `part` to leave out.
    skip: u64,
    current: Box<dyn Read + Send>,
    /// Bytes `current` still has to give.
    left: u64,
}

#[derive(Clone, Copy)]
enum Part {
    Header(usize),
    Data(usize),
    Record(usize),
    End,
    Finished,
}

impl ZipReader {
    pub fn new(zip: Arc<Zip>, start: u64) -> Self {
        let mut reader = Self {
            part: Part::Header(0),
            skip: start,
            current: Box::new(io::empty()),
            left: 0,
            zip,
        };
        loop {
            let size = reader.part_size();
            if reader.skip < size || matches!(reader.part, Part::Finished) {
                break;
            }
            reader.skip -= size;
            reader.part = reader.after();
        }
        reader
    }

    fn part_size(&self) -> u64 {
        let (zip, limits) = (&self.zip, self.zip.limits);
        match self.part {
            Part::Header(i) => zip.entries[i].local_header(0, limits).len() as u64,
            Part::Data(i) => zip.entries[i].size,
            Part::Record(i) => zip.entries[i].directory_record(0, limits).len() as u64,
            Part::End => zip.end().len() as u64,
            Part::Finished => 0,
        }
    }

    fn after(&self) -> Part {
        let more = |i: usize| i + 1 < self.zip.entries.len();
        match self.part {
            Part::Header(i) => Part::Data(i),
            Part::Data(i) if more(i) => Part::Header(i + 1),
            Part::Data(_) => Part::Record(0),
            Part::Record(i) if more(i) => Part::Record(i + 1),
            Part::Record(_) => Part::End,
            Part::End | Part::Finished => Part::Finished,
        }
    }

    fn open_part(&mut self) -> io::Result<()> {
        let (zip, limits) = (&self.zip, self.zip.limits);
        let bytes = match self.part {
            Part::Header(i) => zip.entries[i].local_header(zip.entries[i].checksum()?, limits),
            Part::Record(i) => zip.entries[i].directory_record(zip.entries[i].checksum()?, limits),
            Part::End => zip.end(),
            Part::Finished => return Ok(()),
            Part::Data(i) => {
                let mut file = zip.entries[i].open()?;
                file.seek(SeekFrom::Start(self.skip))?;
                self.left = zip.entries[i].size - self.skip;
                self.current = Box::new(file);
                self.skip = 0;
                self.part = self.after();
                return Ok(());
            }
        };
        let mut bytes = Cursor::new(bytes);
        bytes.set_position(self.skip);
        self.left = bytes.get_ref().len() as u64 - self.skip;
        self.current = Box::new(bytes);
        self.skip = 0;
        self.part = self.after();
        Ok(())
    }
}

impl Read for ZipReader {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        while self.left == 0 {
            if matches!(self.part, Part::Finished) {
                return Ok(0);
            }
            self.open_part()?;
        }
        let read = (&mut self.current).take(self.left).read(buffer)?;
        if read == 0 && !buffer.is_empty() {
            return Err(ErrorKind::UnexpectedEof.into());
        }
        self.left -= read as u64;
        Ok(read)
    }
}

/// `(date, time)` as MS-DOS keeps them: from 1980 to 2107, in steps of two seconds.
fn dos_date(milliseconds: i64) -> (u16, u16) {
    let seconds = milliseconds.div_euclid(1000);
    let (days, second) = (seconds.div_euclid(86400), seconds.rem_euclid(86400));
    let (mut year, mut day) = (1970, days);
    let leap = |y: i64| y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    if !(3652..50404).contains(&days) {
        return ((1 << 5) | 1, 0);
    }
    while day >= 365 + i64::from(leap(year)) {
        day -= 365 + i64::from(leap(year));
        year += 1;
    }
    let february = 28 + i64::from(leap(year));
    let mut month = 1;
    for length in [31, february, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] {
        if day < length {
            break;
        }
        day -= length;
        month += 1;
    }
    let date = ((year - 1980) << 9) | (month << 5) | (day + 1);
    let time = ((second / 3600) << 11) | ((second / 60 % 60) << 5) | (second % 60 / 2);
    (date as u16, time as u16)
}

fn put16(out: &mut Vec<u8>, value: u16) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn put32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn put64(out: &mut Vec<u8>, value: u64) {
    out.extend_from_slice(&value.to_le_bytes());
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    const MODIFIED: i64 = 1_709_210_096_000; // 2024-02-29 12:34:56 UTC

    fn files(dir: &Path, contents: &[(&str, &[u8])]) -> Vec<TransferFile> {
        let file = |(index, (path, data)): (usize, &(&str, &[u8]))| {
            let location = dir.join(index.to_string());
            std::fs::write(&location, data).unwrap();
            TransferFile {
                index: index as u32,
                path: path.to_string(),
                size: data.len() as u64,
                modified: MODIFIED,
                location,
            }
        };
        contents.iter().enumerate().map(file).collect()
    }

    fn read_from(zip: &Arc<Zip>, start: u64) -> Vec<u8> {
        let mut out = Vec::new();
        ZipReader::new(zip.clone(), start)
            .read_to_end(&mut out)
            .unwrap();
        out
    }

    fn check(limits: Limits) -> Vec<u8> {
        let dir = tempfile::tempdir().unwrap();
        let contents: [(&str, &[u8]); 5] = [
            ("trip/नमस्ते.txt", b"hello"),
            ("trip/empty", b""),
            ("same.txt", b"one"),
            ("same.txt", b"two"),
            ("big", &[7; 5000]),
        ];
        let zip = Arc::new(Zip::with_limits(files(dir.path(), &contents), limits).unwrap());
        let bytes = read_from(&zip, 0);
        assert_eq!(bytes.len() as u64, zip.size());
        for start in 0..=bytes.len() {
            assert!(read_from(&zip, start as u64) == bytes[start..], "{start}");
        }

        let mut archive = zip::ZipArchive::new(Cursor::new(&bytes)).unwrap();
        for (index, name) in [
            "trip/नमस्ते.txt",
            "trip/empty",
            "same.txt",
            "same (1).txt",
            "big",
        ]
        .into_iter()
        .enumerate()
        {
            let mut entry = archive.by_index(index).unwrap();
            assert_eq!(entry.name().unwrap(), name);
            let mut data = Vec::new();
            entry.read_to_end(&mut data).unwrap();
            assert_eq!(data, contents[index].1);
        }
        bytes
    }

    fn has(bytes: &[u8], signature: u32) -> bool {
        bytes.windows(4).any(|w| w == signature.to_le_bytes())
    }

    #[test]
    fn small_zips_use_the_original_format() {
        let bytes = check(LIMITS);
        assert!(!has(&bytes, 0x0606_4b50));
        // Time and date of the first file.
        assert_eq!(&bytes[10..14], &[0x5c, 0x64, 0x5d, 0x58]);
    }

    #[test]
    fn large_sizes_and_offsets_use_zip64() {
        let bytes = check(Limits {
            size: 100,
            count: 0xFFFF,
        });
        assert!(has(&bytes, 0x0606_4b50));
        // The small first file keeps its plain header.
        assert_eq!(bytes[4..6], NORMAL_VERSION.to_le_bytes());
        assert_eq!(bytes[18..22], 5u32.to_le_bytes());
    }

    #[test]
    fn many_files_use_zip64() {
        assert!(has(
            &check(Limits {
                size: 0xFFFF_FFFF,
                count: 5
            }),
            0x0606_4b50
        ));
    }

    #[test]
    fn a_file_that_changed_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let zip = Zip::new(files(dir.path(), &[("a", b"before")])).unwrap();
        std::fs::write(dir.path().join("0"), "after").unwrap();
        let mut out = Vec::new();
        assert!(
            ZipReader::new(Arc::new(zip), 0)
                .read_to_end(&mut out)
                .is_err()
        );
    }

    #[test]
    fn dates_outside_the_format_become_1980() {
        assert_eq!(dos_date(0), (0x21, 0));
        assert_eq!(dos_date(315_532_800_000), (0x21, 0));
        assert_eq!(dos_date(4_354_819_199_000), (0xff9f, 0xbf7d));
        assert_eq!(dos_date(4_354_819_200_000), (0x21, 0));
        assert_eq!(dos_date(i64::MIN), (0x21, 0));
        assert_eq!(dos_date(i64::MAX), (0x21, 0));
    }
}
