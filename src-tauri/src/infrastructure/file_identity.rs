//! Stable identity checks for files owned by the app.
use std::io;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

/// Identity captured from a regular file so later removal can verify that the
/// path still names the same file before deleting it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct FileIdentity {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(windows)]
    volume_serial: Option<u32>,
    #[cfg(windows)]
    file_index: Option<u64>,
}

impl FileIdentity {
    fn from_metadata(metadata: &std::fs::Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Self {
            len: metadata.len(),
            modified: metadata.modified().ok(),
            #[cfg(unix)]
            device: metadata.dev(),
            #[cfg(unix)]
            inode: metadata.ino(),
            #[cfg(windows)]
            volume_serial: None,
            #[cfg(windows)]
            file_index: None,
        }
    }

    pub(crate) fn from_handle(file: &std::fs::File) -> io::Result<Self> {
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "download path is not a regular file",
            ));
        }
        let identity = Self::from_metadata(&metadata);
        #[cfg(windows)]
        let identity = {
            let (volume_serial, file_index) =
                crate::infrastructure::storage_governance::windows_file_identity(file)?;
            Self {
                volume_serial: Some(volume_serial),
                file_index: Some(file_index),
                ..identity
            }
        };
        Ok(identity)
    }

    pub(crate) fn of_path(path: &Path) -> io::Result<Self> {
        let metadata = std::fs::symlink_metadata(path)?;
        if !metadata.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "download path is not a regular file",
            ));
        }
        let identity = Self::from_metadata(&metadata);
        #[cfg(windows)]
        let identity = {
            let file = std::fs::File::open(path)?;
            let (volume_serial, file_index) =
                crate::infrastructure::storage_governance::windows_file_identity(&file)?;
            Self {
                volume_serial: Some(volume_serial),
                file_index: Some(file_index),
                ..identity
            }
        };
        Ok(identity)
    }

    pub(crate) fn len(&self) -> u64 {
        self.len
    }

    /// Portable representation persisted with a completed download record.
    pub(crate) fn fingerprint(&self) -> String {
        let modified = match self.modified {
            None => "none".to_owned(),
            Some(modified) => match modified.duration_since(UNIX_EPOCH) {
                Ok(duration) => format!("{}.{:09}", duration.as_secs(), duration.subsec_nanos()),
                Err(error) => {
                    let duration = error.duration();
                    format!("-{}.{:09}", duration.as_secs(), duration.subsec_nanos())
                }
            },
        };
        #[cfg(unix)]
        {
            format!(
                "unix:{}:{}:{}:{modified}",
                self.device, self.inode, self.len
            )
        }
        #[cfg(windows)]
        {
            let volume = self
                .volume_serial
                .map_or_else(|| "-".to_owned(), |value| value.to_string());
            let index = self
                .file_index
                .map_or_else(|| "-".to_owned(), |value| value.to_string());
            format!("windows:{volume}:{index}:{}:{modified}", self.len)
        }
        #[cfg(not(any(unix, windows)))]
        {
            format!("other:{}:{modified}", self.len)
        }
    }
}
