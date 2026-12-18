//! Publish complete files without overwriting an existing directory entry.
use std::fs::File;
use std::io;
use std::path::Path;

/// The caller owns the private staging file and checks its identity on cleanup.
/// In particular, a collision must leave the source available for the next name.
pub(crate) fn publish(source: &Path, target: &Path) -> io::Result<()> {
    let mut staged = tempfile::TempPath::try_from_path(source)?;
    staged.disable_cleanup(true);
    persist(staged, target)
}

fn persist(staged: tempfile::TempPath, target: &Path) -> io::Result<()> {
    // Uses exclusive rename on Windows, Apple and supported Linux filesystems.
    // Keep a hard-link fallback for volumes without exclusive rename support.
    match staged.persist_noclobber(target) {
        Ok(()) => Ok(()),
        Err(e) if e.error.kind() == io::ErrorKind::Unsupported => {
            std::fs::hard_link(&e.path, target)
        }
        Err(e) => Err(e.error),
    }
}

/// Only expose the final name after writing and syncing in the same directory.
pub(crate) fn write_new(
    target: &Path,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<()> {
    // Avoid staging a second copy for a repeated export. The final publication
    // still arbitrates concurrent writers, including dangling symlinks.
    match target.symlink_metadata() {
        Ok(_) => return Err(io::ErrorKind::AlreadyExists.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let parent = target.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut staged = tempfile::Builder::new()
        .prefix(".bilimusic-")
        .suffix(".part")
        .tempfile_in(parent)?;
    write(staged.as_file_mut())?;
    staged.as_file().sync_all()?;
    persist(staged.into_temp_path(), target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Write};

    #[test]
    fn download_partial_write_does_not_occupy_export_name() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["demo.lrc", "demo.m4a"] {
            let path = dir.path().join(name);
            let result = write_new(&path, |file| {
                file.write_all(b"abcd")?;
                Err(io::ErrorKind::StorageFull.into())
            });
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::StorageFull);
            assert!(!path.exists());
            write_new(&path, |file| file.write_all(b"abcdefghij")).unwrap();
            assert_eq!(fs::read(path).unwrap(), b"abcdefghij");
        }
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn download_concurrent_creator_wins_even_after_staging() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("demo.lrc");
        let result = write_new(&path, |file| {
            file.write_all(b"app")?;
            fs::write(&path, b"user")
        });
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(path).unwrap(), b"user");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
