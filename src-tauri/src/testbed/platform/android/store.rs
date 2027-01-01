//! Android private profile storage primitives.
//!
//! Android testbed profiles live in the application sandbox
//! (`<dataDir>/bilimusic-testbed/profiles/<id>`). Files are created `0600`
//! and directories `0700`; ownership is bound to the runtime package identity
//! from `Context.packageName` / `applicationInfo.dataDir`, never the Tauri
//! bundle identifier.

use super::super::ProfileLockGuard;
use crate::testbed::contract::ProfileMarker;
use crate::testbed::profile_rules::{self, DirectoryIdentity};
use crate::testbed::records::{TestbedError, now_iso8601, random_hex};
use std::{
    ffi::OsStr,
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
        io::AsRawFd,
    },
    path::{Path, PathBuf},
    sync::OnceLock,
};

pub(crate) const MARKER_FILE: &str = "marker.json";
pub(crate) const PROFILE_LOCK: &str = ".bilimusic-profile.lock";
pub(crate) const APP_LOCK: &str = "app.lock";
const MAX_MARKER_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone)]
pub(crate) struct RuntimeIdentity {
    pub package_name: String,
    pub data_dir: PathBuf,
}

static IDENTITY: OnceLock<RuntimeIdentity> = OnceLock::new();

pub(crate) fn set_runtime_identity(
    package_name: &str,
    data_dir: &str,
) -> Result<&'static RuntimeIdentity, TestbedError> {
    if package_name.is_empty()
        || package_name.len() > 255
        || !package_name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_'))
    {
        return Err(TestbedError::init("invalid runtime package identity"));
    }
    if data_dir.is_empty() || !Path::new(data_dir).is_absolute() {
        return Err(TestbedError::init("invalid application data directory"));
    }
    let candidate = RuntimeIdentity {
        package_name: package_name.to_owned(),
        data_dir: PathBuf::from(data_dir),
    };
    if let Some(existing) = IDENTITY.get() {
        if existing.package_name != candidate.package_name
            || existing.data_dir != candidate.data_dir
        {
            return Err(TestbedError::init("runtime package identity changed"));
        }
        return Ok(existing);
    }
    let _ = IDENTITY.set(candidate);
    IDENTITY
        .get()
        .ok_or_else(|| TestbedError::init("runtime package identity is unavailable"))
}

pub(crate) fn runtime_identity() -> Option<&'static RuntimeIdentity> {
    IDENTITY.get()
}

pub(crate) fn testbed_root() -> Result<PathBuf, TestbedError> {
    let identity = runtime_identity()
        .ok_or_else(|| TestbedError::init("runtime package identity is unavailable"))?;
    Ok(identity.data_dir.join("bilimusic-testbed"))
}

pub(crate) fn profiles_root() -> Result<PathBuf, TestbedError> {
    Ok(testbed_root()?.join("profiles"))
}

fn current_uid() -> u32 {
    #[cfg(unix)]
    {
        unsafe { libc::geteuid() }
    }
}

fn symlink_meta(path: &Path) -> Result<Option<Metadata>, TestbedError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(TestbedError::init("profile path is not accessible")),
    }
}

pub(crate) fn assert_private_dir(path: &Path) -> Result<(), TestbedError> {
    let meta =
        symlink_meta(path)?.ok_or_else(|| TestbedError::init("profile directory is missing"))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(TestbedError::init("profile path must be a real directory"));
    }
    if meta.uid() != current_uid() {
        return Err(TestbedError::init(
            "profile directory must be owned by the application",
        ));
    }
    if meta.permissions().mode() & 0o077 != 0 {
        return Err(TestbedError::init(
            "profile directory permissions are too broad",
        ));
    }
    Ok(())
}

pub(crate) fn assert_private_file(path: &Path) -> Result<(), TestbedError> {
    let meta = symlink_meta(path)?.ok_or_else(|| TestbedError::init("private file is missing"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(TestbedError::init("private file is not a regular file"));
    }
    if meta.uid() != current_uid() || meta.permissions().mode() & 0o077 != 0 {
        return Err(TestbedError::init("private file permissions are too broad"));
    }
    Ok(())
}

fn harden_dir(path: &Path) -> Result<(), TestbedError> {
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
        .map_err(|_| TestbedError::init("unable to restrict profile permissions"))
}

fn create_private_dir(path: &Path) -> Result<(), TestbedError> {
    let mut builder = fs::DirBuilder::new();
    use std::os::unix::fs::DirBuilderExt;
    builder
        .mode(0o700)
        .create(path)
        .map_err(|_| TestbedError::init("unable to create profile directory"))?;
    harden_dir(path)
}

pub(crate) fn ensure_private_dir(path: &Path, parent: Option<&Path>) -> Result<(), TestbedError> {
    if let Some(meta) = symlink_meta(path)? {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(TestbedError::init(
                "profile layout contains a link or non-directory",
            ));
        }
        return assert_private_dir(path);
    }
    if let Some(parent) = parent {
        if symlink_meta(parent)?.is_none() {
            if parent.file_name() == Some(OsStr::new("bilimusic-testbed"))
                && let Some(grand) = parent.parent()
                && symlink_meta(grand)?
                    .is_some_and(|meta| meta.is_dir() && !meta.file_type().is_symlink())
            {
                create_private_dir(parent)?;
                return create_private_dir(path).and_then(|()| assert_private_dir(path));
            }
            return Err(TestbedError::init("profile layout parent is missing"));
        }
        assert_private_dir(parent)?;
    } else if let Some(parent) = path.parent()
        && symlink_meta(parent)?.is_none()
    {
        return Err(TestbedError::init("profile layout parent is missing"));
    }
    create_private_dir(path)?;
    assert_private_dir(path)
}

pub(crate) fn ensure_private_file(path: &Path) -> Result<(), TestbedError> {
    match symlink_meta(path)? {
        Some(_) => assert_private_file(path),
        None => {
            let file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)
                .map_err(|_| TestbedError::init("unable to create private file"))?;
            drop(file);
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
            assert_private_file(path)
        }
    }
}

pub(crate) fn create_private_file(path: &Path) -> Result<File, TestbedError> {
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(|_| TestbedError::init("unable to create private file"))?;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    if let Err(error) = assert_private_file(path) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(error);
    }
    Ok(file)
}

pub(crate) fn read_marker(directory: &Path) -> Result<Option<ProfileMarker>, TestbedError> {
    let marker_path = directory.join(MARKER_FILE);
    let Some(meta) = symlink_meta(&marker_path)? else {
        return Ok(None);
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_MARKER_BYTES {
        return Err(TestbedError::init("profile marker is invalid"));
    }
    let text = crate::testbed::records::read_text(&marker_path, MAX_MARKER_BYTES)
        .ok()
        .flatten()
        .ok_or_else(|| TestbedError::init("profile marker is invalid"))?;
    let marker = profile_rules::parse_android_marker(&text)
        .ok_or_else(|| TestbedError::init("profile marker is invalid"))?;
    let Some(name) = directory.file_name().and_then(OsStr::to_str) else {
        return Err(TestbedError::init("profile marker is invalid"));
    };
    let Some(application_id) = marker.application_id.as_deref() else {
        return Err(TestbedError::init("profile marker is invalid"));
    };
    if marker.profile_id != name {
        return Err(TestbedError::init(
            "profile marker does not match the profile directory",
        ));
    }
    let identity = runtime_identity()
        .ok_or_else(|| TestbedError::init("runtime package identity is unavailable"))?;
    if application_id != identity.package_name {
        return Err(TestbedError::init(
            "profile marker belongs to another application",
        ));
    }
    Ok(Some(marker))
}

pub(crate) fn open_and_lock_app() -> Result<AppLock, TestbedError> {
    let root = testbed_root()?;
    ensure_private_dir(&root, None)?;
    let path = root.join(APP_LOCK);
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .open(&path)
        .map_err(|_| TestbedError::init("unable to open the testbed application lock"))?;
    let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if result != 0 {
        let busy = std::io::Error::last_os_error().raw_os_error() == Some(libc::EWOULDBLOCK);
        return Err(if busy {
            TestbedError::lock_busy()
        } else {
            TestbedError::init("unable to lock the testbed application")
        });
    }
    let token = random_hex(16)?;
    let record = format!(
        "{{\"pid\":{},\"token\":\"{}\",\"createdAt\":\"{}\"}}\n",
        std::process::id(),
        token,
        now_iso8601()
    );
    let _ = (|| -> std::io::Result<()> {
        file.set_len(0)?;
        file.seek(SeekFrom::Start(0))?;
        file.write_all(record.as_bytes())?;
        file.sync_all()
    })();
    Ok(AppLock { file })
}

pub(crate) struct AppLock {
    file: File,
}

impl Drop for AppLock {
    fn drop(&mut self) {
        let _ = unsafe { libc::flock(self.file.as_raw_fd(), libc::LOCK_UN) };
    }
}

pub(crate) struct AndroidProfileLock {
    file: File,
    path: PathBuf,
    released: bool,
}

impl ProfileLockGuard for AndroidProfileLock {
    fn remove_metadata_while_locked(&mut self) -> std::io::Result<()> {
        if self.released {
            return Ok(());
        }
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }

    fn release(&mut self) {
        if self.released {
            return;
        }
        let _ = self.remove_metadata_while_locked();
        self.released = true;
        let _ = unsafe { libc::flock(self.file.as_raw_fd(), libc::LOCK_UN) };
    }
}

impl Drop for AndroidProfileLock {
    fn drop(&mut self) {
        self.release();
    }
}

pub(crate) fn acquire_profile_lock(
    directory: &Path,
) -> Result<Box<dyn ProfileLockGuard>, TestbedError> {
    assert_private_dir(directory)?;
    let path = directory.join(PROFILE_LOCK);
    if let Some(meta) = symlink_meta(&path)? {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(TestbedError::init("profile lock must be a regular file"));
        }
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .open(&path)
        .map_err(|_| TestbedError::init("unable to open the profile lock"))?;
    let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if result != 0 {
        let busy = std::io::Error::last_os_error().raw_os_error() == Some(libc::EWOULDBLOCK);
        return Err(if busy {
            TestbedError::lock_busy()
        } else {
            TestbedError::init("unable to lock the profile")
        });
    }
    let token = random_hex(16)?;
    let record = format!(
        "{{\"pid\":{},\"token\":\"{}\",\"createdAt\":\"{}\"}}\n",
        std::process::id(),
        token,
        now_iso8601()
    );
    let mut locked = file;
    let _ = (|| -> std::io::Result<()> {
        locked.set_len(0)?;
        locked.seek(SeekFrom::Start(0))?;
        locked.write_all(record.as_bytes())?;
        locked.sync_all()
    })();
    Ok(Box::new(AndroidProfileLock {
        file: locked,
        path,
        released: false,
    }))
}

pub(crate) fn directory_identity(directory: &Path) -> Result<DirectoryIdentity, TestbedError> {
    let meta = symlink_meta(directory)?
        .ok_or_else(|| TestbedError::init("profile directory is missing"))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(TestbedError::init("profile directory is invalid"));
    }
    Ok(DirectoryIdentity::new(meta.dev(), meta.ino()))
}

pub(crate) fn path_matches_handle(path: &Path, handle: &File) -> Result<bool, TestbedError> {
    let Some(meta) = symlink_meta(path)? else {
        return Ok(false);
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Ok(false);
    }
    let handle_meta = handle
        .metadata()
        .map_err(|_| TestbedError::init("unable to inspect the profile lock"))?;
    Ok(meta.dev() == handle_meta.dev() && meta.ino() == handle_meta.ino())
}

pub(crate) fn process_is_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    let result = unsafe { libc::kill(pid as i32, 0) };
    if result == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Removes a client-owned profile only after re-verifying its marker and
/// directory identity while holding the profile lock.
pub(crate) fn reset_profile(input: &Path) -> Result<(), TestbedError> {
    use crate::testbed::profile_rules::{check_directory_identity, check_ownership_marker};
    assert_private_dir(input)?;
    let before = read_marker(input)?
        .ok_or_else(|| TestbedError::init("profile directory is not a testbed profile"))?;
    let identity = directory_identity(input)?;
    let mut lock = acquire_profile_lock(input)?;
    let check = || -> Result<(), TestbedError> {
        let marker = read_marker(input)?;
        check_ownership_marker(&before.profile_id, marker.as_ref()).map_err(TestbedError::init)?;
        let now_identity = directory_identity(input)?;
        check_directory_identity(identity, now_identity).map_err(TestbedError::init)?;
        assert_private_dir(input)
    };
    check()?;
    // Refuse links anywhere in the tree before deleting anything.
    fn assert_safe(path: &Path) -> Result<(), TestbedError> {
        let Some(meta) = symlink_meta(path)? else {
            return Ok(());
        };
        if meta.file_type().is_symlink() {
            return Err(TestbedError::init("profile contains a symbolic link"));
        }
        if meta.is_dir() {
            for entry in fs::read_dir(path)
                .map_err(|_| TestbedError::init("profile directory is not accessible"))?
            {
                let entry =
                    entry.map_err(|_| TestbedError::init("profile directory is not accessible"))?;
                assert_safe(&entry.path())?;
            }
        }
        Ok(())
    }
    assert_safe(input)?;
    for entry in fs::read_dir(input)
        .map_err(|_| TestbedError::init("profile directory is not accessible"))?
    {
        let entry = entry.map_err(|_| TestbedError::init("profile directory is not accessible"))?;
        let name = entry.file_name();
        if name == OsStr::new(PROFILE_LOCK) || name == OsStr::new(MARKER_FILE) {
            continue;
        }
        let path = entry.path();
        let meta =
            symlink_meta(&path)?.ok_or_else(|| TestbedError::init("profile entry disappeared"))?;
        if meta.is_dir() {
            fs::remove_dir_all(&path)
                .map_err(|_| TestbedError::init("unable to remove profile data"))?;
        } else {
            fs::remove_file(&path)
                .map_err(|_| TestbedError::init("unable to remove profile data"))?;
        }
    }
    check()?;
    let marker_path = input.join(MARKER_FILE);
    if let Some(meta) = symlink_meta(&marker_path)? {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(TestbedError::init("profile marker is invalid"));
        }
        fs::remove_file(&marker_path)
            .map_err(|_| TestbedError::init("unable to remove profile marker"))?;
    }
    lock.remove_metadata_while_locked()
        .map_err(|_| TestbedError::init("unable to remove profile lock"))?;
    lock.release();
    let _ = fs::remove_dir(input);
    Ok(())
}

#[allow(dead_code)]
fn _read_content(mut file: File) -> std::io::Result<Vec<u8>> {
    let mut data = Vec::new();
    file.read_to_end(&mut data)?;
    Ok(data)
}
