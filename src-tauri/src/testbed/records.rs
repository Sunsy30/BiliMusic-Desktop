//! Shared testbed record helpers: bounded reads, atomic writes, one-time
//! credential consumption, random identifiers and UTC timestamps.

use super::contract::{EXIT_INIT, EXIT_INTERNAL, EXIT_LOCK_BUSY};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Debug, Clone, Copy)]
pub(crate) struct TestbedError {
    pub exit_code: i32,
    pub message: &'static str,
}

impl TestbedError {
    pub(crate) const fn new(exit_code: i32, message: &'static str) -> Self {
        Self { exit_code, message }
    }

    pub(crate) fn init(message: &'static str) -> Self {
        Self::new(EXIT_INIT, message)
    }

    pub(crate) fn lock_busy() -> Self {
        Self::new(EXIT_LOCK_BUSY, "profile is already in use")
    }

    pub(crate) fn internal(message: &'static str) -> Self {
        Self::new(EXIT_INTERNAL, message)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AtomicWriteError {
    Write,
    Publish,
}

pub(crate) fn write_atomic(path: &Path, contents: &[u8]) -> Result<(), AtomicWriteError> {
    let parent = path.parent().ok_or(AtomicWriteError::Write)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|_| AtomicWriteError::Write)?;
    temp.write_all(contents)
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|_| AtomicWriteError::Write)?;
    temp.persist(path).map_err(|_| AtomicWriteError::Publish)?;
    Ok(())
}

pub(crate) fn read_bounded(mut reader: impl Read, max_bytes: u64) -> io::Result<Vec<u8>> {
    let mut content = Vec::new();
    reader
        .by_ref()
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut content)?;
    if content.len() as u64 > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "record exceeds size limit",
        ));
    }
    Ok(content)
}

pub(crate) fn read_text(path: &Path, max_bytes: u64) -> io::Result<Option<String>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let bytes = read_bounded(file, max_bytes)?;
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "record is not valid UTF-8"))
}

pub(crate) fn consume_file(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

pub(crate) fn random_hex(bytes: usize) -> Result<String, TestbedError> {
    let rng = SystemRandom::new();
    let mut buffer = vec![0u8; bytes];
    rng.fill(&mut buffer)
        .map_err(|_| TestbedError::internal("unable to generate profile identity"))?;
    let mut output = String::with_capacity(bytes * 2);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for byte in buffer {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    Ok(output)
}

pub(crate) fn now_iso8601() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
    format_timestamp(seconds)
}

fn format_timestamp(seconds: i64) -> String {
    let days = seconds.div_euclid(86_400);
    let time = seconds.rem_euclid(86_400);
    let hour = time / 3_600;
    let minute = (time % 3_600) / 60;
    let second = time % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    (year, month as u32, day as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_constructors_map_exit_codes() {
        let custom = TestbedError::new(7, "custom");
        assert_eq!((custom.exit_code, custom.message), (7, "custom"));
        assert_eq!(TestbedError::init("init").exit_code, EXIT_INIT);
        assert_eq!(TestbedError::internal("internal").exit_code, EXIT_INTERNAL);
        let busy = TestbedError::lock_busy();
        assert_eq!(busy.exit_code, EXIT_LOCK_BUSY);
        assert_eq!(busy.message, "profile is already in use");
    }

    #[test]
    fn random_hex_emits_lowercase_hex() {
        assert_eq!(random_hex(0).expect("empty"), "");
        let first = random_hex(24).expect("hex");
        let second = random_hex(24).expect("hex");
        assert_eq!(first.len(), 48);
        assert!(
            first
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        );
        assert_ne!(first, second);
    }

    #[test]
    fn timestamps_render_utc_iso8601() {
        assert_eq!(format_timestamp(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_timestamp(946_684_800), "2000-01-01T00:00:00Z");
        assert_eq!(format_timestamp(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(format_timestamp(1_798_588_800), "2026-12-30T00:00:00Z");
        let now = now_iso8601();
        assert_eq!(now.len(), 20);
        assert!(now.ends_with('Z'));
    }

    #[test]
    fn atomic_write_publishes_and_replaces_records() {
        let root = tempfile::tempdir().expect("temp dir");
        let path = root.path().join("record.json");
        write_atomic(&path, b"first\n").expect("write");
        write_atomic(&path, b"second\n").expect("replace");
        assert_eq!(fs::read_to_string(&path).expect("read"), "second\n");
        assert_eq!(fs::read_dir(root.path()).expect("entries").count(), 1);
        assert_eq!(
            write_atomic(Path::new(""), b"{}").unwrap_err(),
            AtomicWriteError::Write
        );
        let missing = root.path().join("missing").join("record.json");
        assert_eq!(
            write_atomic(&missing, b"{}").unwrap_err(),
            AtomicWriteError::Write
        );
        let directory = root.path().join("directory");
        fs::create_dir(&directory).expect("directory");
        assert_eq!(
            write_atomic(&directory, b"{}").unwrap_err(),
            AtomicWriteError::Publish
        );
        assert_eq!(fs::read_dir(root.path()).expect("entries").count(), 2);
    }

    #[test]
    fn bounded_reads_limit_size_and_missing_files() {
        let root = tempfile::tempdir().expect("temp dir");
        let path = root.path().join("record.txt");
        assert_eq!(read_text(&path, 16).expect("missing"), None);
        fs::write(&path, "hello").expect("write");
        assert_eq!(read_text(&path, 5).expect("read").as_deref(), Some("hello"));
        assert_eq!(
            read_text(&path, 4).expect_err("too large").kind(),
            io::ErrorKind::InvalidData
        );
        fs::write(&path, [0xffu8]).expect("invalid utf8");
        assert_eq!(
            read_text(&path, 4).expect_err("utf8").kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(read_bounded(&b"abcdef"[..], 6).expect("bounded"), b"abcdef");
        assert_eq!(
            read_bounded(&b"abcdef"[..], 5).expect_err("bounded").kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn consume_file_is_idempotent_and_rejects_non_files() {
        let root = tempfile::tempdir().expect("temp dir");
        let path = root.path().join("token");
        fs::write(&path, "secret").expect("write");
        consume_file(&path).expect("consume");
        assert!(!path.exists());
        consume_file(&path).expect("already consumed");
        let directory = root.path().join("blocked");
        fs::create_dir(&directory).expect("directory");
        assert!(consume_file(&directory).is_err());
        assert!(directory.is_dir());
    }
}
