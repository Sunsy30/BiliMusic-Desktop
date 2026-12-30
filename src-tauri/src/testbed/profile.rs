use super::paths::ProfilePaths;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{Value, json};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub(crate) const EXIT_INIT: i32 = 3;
pub(crate) const EXIT_INTERNAL: i32 = 4;
pub(crate) const EXIT_LOCK_BUSY: i32 = 5;

pub(crate) const PROFILE_MARKER: &str = ".bilimusic-profile.json";
pub(super) const CONTROL_TOKEN_FILE: &str = "control.token";
pub(crate) const PROFILE_LOCK: &str = ".bilimusic-profile.lock";
pub(crate) const PROFILE_SCHEMA: &str = "bilimusic.debug-profile";
pub(crate) const PROFILE_VERSION: u64 = 1;
pub(crate) const PROFILE_KIND: &str = "testbed";
pub(crate) const PROFILE_OWNER: &str = "host-testbed";
const MAX_MARKER_BYTES: u64 = 64 * 1024;
const MAX_LOCK_BYTES: u64 = 64 * 1024;

#[cfg(test)]
thread_local! {
    static TEST_FAIL_PREPARE_LAYOUT: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
    static TEST_AFTER_PROFILE_LOCK_RELEASE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
    static TEST_BEFORE_RESET_LOCK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
    static TEST_AFTER_RESET_MARKER_REMOVAL: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn run_test_after_profile_lock_release() {
    let hook = TEST_AFTER_PROFILE_LOCK_RELEASE.with(|cell| cell.borrow_mut().take());
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(test)]
fn run_test_before_reset_lock() {
    let hook = TEST_BEFORE_RESET_LOCK.with(|cell| cell.borrow_mut().take());
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(test)]
fn run_test_after_reset_marker_removal() {
    let hook = TEST_AFTER_RESET_MARKER_REMOVAL.with(|cell| cell.borrow_mut().take());
    if let Some(hook) = hook {
        hook();
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct TestbedError {
    pub exit_code: i32,
    pub message: &'static str,
}

impl TestbedError {
    pub(crate) const fn new(exit_code: i32, message: &'static str) -> Self {
        Self { exit_code, message }
    }

    fn init(message: &'static str) -> Self {
        Self::new(EXIT_INIT, message)
    }

    fn lock_busy() -> Self {
        Self::new(EXIT_LOCK_BUSY, "profile is already in use")
    }

    fn internal(message: &'static str) -> Self {
        Self::new(EXIT_INTERNAL, message)
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ProfileMarker {
    pub profile_id: String,
    pub created_at: String,
}

pub(crate) struct ProfileLock {
    path: PathBuf,
    file: File,
    token: String,
    released: bool,
}

impl std::fmt::Debug for ProfileLock {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ProfileLock")
            .field("released", &self.released)
            .finish()
    }
}

#[cfg(target_os = "windows")]
fn try_acquire_os_lock(file: &File) -> Result<(), TestbedError> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY, LockFileEx},
        System::IO::{OVERLAPPED, OVERLAPPED_0, OVERLAPPED_0_0},
    };
    // Keep the metadata prefix readable while the exclusive OS lock is held.
    // The lock lives far beyond the small JSON record, so other processes can
    // inspect it (including the TypeScript dev profile implementation).
    const LOCK_OFFSET: u32 = 1024 * 1024;
    let mut overlapped = OVERLAPPED {
        Anonymous: OVERLAPPED_0 {
            Anonymous: OVERLAPPED_0_0 {
                Offset: LOCK_OFFSET,
                OffsetHigh: 0,
            },
        },
        ..Default::default()
    };
    unsafe {
        LockFileEx(
            HANDLE(file.as_raw_handle()),
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            None,
            1,
            0,
            &mut overlapped,
        )
        .map_err(|error| {
            let code = error.code().0 as u32;
            if code == 0x8007_0021 {
                TestbedError::lock_busy()
            } else {
                TestbedError::init("unable to lock the profile")
            }
        })
    }
}

#[cfg(target_os = "windows")]
fn release_os_lock(file: &File) {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::UnlockFileEx,
        System::IO::{OVERLAPPED, OVERLAPPED_0, OVERLAPPED_0_0},
    };
    const LOCK_OFFSET: u32 = 1024 * 1024;
    let mut overlapped = OVERLAPPED {
        Anonymous: OVERLAPPED_0 {
            Anonymous: OVERLAPPED_0_0 {
                Offset: LOCK_OFFSET,
                OffsetHigh: 0,
            },
        },
        ..Default::default()
    };
    unsafe {
        let _ = UnlockFileEx(HANDLE(file.as_raw_handle()), None, 1, 0, &mut overlapped);
    }
}

#[cfg(not(target_os = "windows"))]
fn try_acquire_os_lock(file: &File) -> Result<(), TestbedError> {
    match file.try_lock() {
        Ok(()) => Ok(()),
        Err(std::fs::TryLockError::WouldBlock) => Err(TestbedError::lock_busy()),
        Err(std::fs::TryLockError::Error(_)) => {
            Err(TestbedError::init("unable to lock the profile"))
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn release_os_lock(file: &File) {
    let _ = file.unlock();
}

fn read_lock_content(file: &File) -> Result<Vec<u8>, TestbedError> {
    let mut reader = file;
    reader
        .seek(SeekFrom::Start(0))
        .map_err(|_| TestbedError::init("unable to read the profile lock"))?;
    let mut content = Vec::new();
    Read::take(reader, MAX_LOCK_BYTES + 1)
        .read_to_end(&mut content)
        .map_err(|_| TestbedError::init("unable to read the profile lock"))?;
    if content.len() as u64 > MAX_LOCK_BYTES {
        return Err(TestbedError::init("profile lock is invalid"));
    }
    Ok(content)
}

fn lock_content_ready(content: &[u8]) -> bool {
    if content.is_empty() {
        return false;
    }
    std::str::from_utf8(content)
        .ok()
        .and_then(parse_lock_owner)
        .is_some()
}

#[cfg(unix)]
fn path_matches_handle(path: &Path, handle: &File) -> Result<bool, TestbedError> {
    let Some(meta) = symlink_meta(path)? else {
        return Ok(false);
    };
    if is_link_or_reparse(&meta) || !meta.is_file() {
        return Ok(false);
    }
    use std::os::unix::fs::MetadataExt;
    let handle_meta = handle
        .metadata()
        .map_err(|_| TestbedError::init("unable to inspect the profile lock"))?;
    Ok(meta.dev() == handle_meta.dev() && meta.ino() == handle_meta.ino())
}

#[cfg(target_os = "windows")]
fn handle_identity(file: &File) -> Result<(u32, u64), TestbedError> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle},
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe {
        GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info)
            .map_err(|_| TestbedError::init("unable to inspect the profile lock"))?;
    }
    let index = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
    Ok((info.dwVolumeSerialNumber, index))
}

#[cfg(target_os = "windows")]
fn path_matches_handle(path: &Path, handle: &File) -> Result<bool, TestbedError> {
    let Some(meta) = symlink_meta(path)? else {
        return Ok(false);
    };
    if is_link_or_reparse(&meta) || !meta.is_file() {
        return Ok(false);
    }
    match File::open(path) {
        Ok(path_file) => Ok(handle_identity(handle)? == handle_identity(&path_file)?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(TestbedError::init("unable to inspect the profile lock")),
    }
}

#[cfg(not(any(unix, target_os = "windows")))]
fn path_matches_handle(path: &Path, handle: &File) -> Result<bool, TestbedError> {
    let _ = handle;
    Ok(symlink_meta(path)?.is_some_and(|meta| meta.is_file() && !is_link_or_reparse(&meta)))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DirectoryIdentity {
    first: u64,
    second: u64,
}

#[cfg(target_os = "windows")]
fn directory_identity(directory: &Path) -> Result<DirectoryIdentity, TestbedError> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_READ_ATTRIBUTES: u32 = 0x80;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    let meta = symlink_meta(directory)?
        .ok_or_else(|| TestbedError::init("profile directory is missing"))?;
    if is_link_or_reparse(&meta) || !meta.is_dir() {
        return Err(TestbedError::init("profile directory is invalid"));
    }
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(directory)
        .map_err(|_| TestbedError::init("unable to inspect the profile directory"))?;
    if !file.metadata().map(|meta| meta.is_dir()).unwrap_or(false) {
        return Err(TestbedError::init("profile directory is invalid"));
    }
    let (volume, index) = handle_identity(&file)
        .map_err(|_| TestbedError::init("unable to inspect the profile directory"))?;
    Ok(DirectoryIdentity {
        first: volume as u64,
        second: index,
    })
}

#[cfg(unix)]
fn directory_identity(directory: &Path) -> Result<DirectoryIdentity, TestbedError> {
    use std::os::unix::fs::MetadataExt;
    let meta = symlink_meta(directory)?
        .ok_or_else(|| TestbedError::init("profile directory is missing"))?;
    if is_link_or_reparse(&meta) || !meta.is_dir() {
        return Err(TestbedError::init("profile directory is invalid"));
    }
    Ok(DirectoryIdentity {
        first: meta.dev(),
        second: meta.ino(),
    })
}

#[cfg(not(any(unix, target_os = "windows")))]
fn directory_identity(directory: &Path) -> Result<DirectoryIdentity, TestbedError> {
    let _ = directory;
    Err(TestbedError::init(
        "profile directory inspection is not supported",
    ))
}

fn parse_lock_content(content: &[u8]) -> Result<Option<LockOwner>, TestbedError> {
    if content.is_empty() {
        return Ok(None);
    }
    let text =
        std::str::from_utf8(content).map_err(|_| TestbedError::init("profile lock is invalid"))?;
    parse_lock_owner(text)
        .map(Some)
        .ok_or_else(|| TestbedError::init("profile lock is invalid"))
}

impl ProfileLock {
    pub(crate) fn acquire(directory: &Path) -> Result<Self, TestbedError> {
        let path = directory.join(PROFILE_LOCK);
        if let Some(meta) = symlink_meta(&path)? {
            if is_link_or_reparse(&meta) || !meta.is_file() {
                return Err(TestbedError::init("profile lock must be a regular file"));
            }
            if meta.len() > MAX_LOCK_BYTES {
                return Err(TestbedError::init("profile lock is invalid"));
            }
        }
        for _ in 0..4 {
            let mut create = OpenOptions::new();
            create.read(true).write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                create.mode(0o600);
            }
            let (mut file, existed) = match create.open(&path) {
                Ok(file) => (file, false),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    let meta = symlink_meta(&path)?
                        .ok_or_else(|| TestbedError::init("unable to open the profile lock"))?;
                    if is_link_or_reparse(&meta) || !meta.is_file() {
                        return Err(TestbedError::init("profile lock must be a regular file"));
                    }
                    if meta.len() > MAX_LOCK_BYTES {
                        return Err(TestbedError::init("profile lock is invalid"));
                    }
                    let mut open = OpenOptions::new();
                    open.read(true).write(true);
                    match open.open(&path) {
                        Ok(file) => (file, true),
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(_) => {
                            return Err(TestbedError::init("unable to open the profile lock"));
                        }
                    }
                }
                Err(_) => return Err(TestbedError::init("unable to open the profile lock")),
            };
            let opened_meta = file
                .metadata()
                .map_err(|_| TestbedError::init("unable to inspect the profile lock"))?;
            if !opened_meta.is_file() {
                return Err(TestbedError::init("profile lock must be a regular file"));
            }
            if opened_meta.len() > MAX_LOCK_BYTES {
                return Err(TestbedError::init("profile lock is invalid"));
            }
            if !path_matches_handle(&path, &file)? {
                return Err(TestbedError::lock_busy());
            }
            try_acquire_os_lock(&file)?;
            if !path_matches_handle(&path, &file)? {
                release_os_lock(&file);
                return Err(TestbedError::lock_busy());
            }

            let mut content = read_lock_content(&file).inspect_err(|_| release_os_lock(&file))?;
            // Another implementation (the TypeScript dev CLI) creates the shared
            // metadata with an exclusive create and writes it immediately after.
            // An existing empty or partially written record may therefore still
            // belong to an active writer; wait briefly before classifying it.
            if existed && !lock_content_ready(&content) {
                for _ in 0..3 {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                    content = read_lock_content(&file).inspect_err(|_| release_os_lock(&file))?;
                    if lock_content_ready(&content) {
                        break;
                    }
                }
            }
            let existing_owner = match parse_lock_content(&content) {
                Ok(owner) => owner,
                Err(error) => {
                    release_os_lock(&file);
                    return Err(error);
                }
            };
            if let Some(owner) = &existing_owner {
                if owner.pid == std::process::id() || process_is_alive(owner.pid) {
                    release_os_lock(&file);
                    return Err(TestbedError::lock_busy());
                }
                // Only reclaim metadata that has not changed between reading and
                // taking ownership. This protects a competing writer that does
                // not participate in the OS lock (for example the TypeScript dev
                // CLI).
                let latest = read_lock_content(&file).inspect_err(|_| release_os_lock(&file))?;
                if latest != content {
                    release_os_lock(&file);
                    return Err(TestbedError::lock_busy());
                }
                if !path_matches_handle(&path, &file).unwrap_or(false) {
                    release_os_lock(&file);
                    return Err(TestbedError::lock_busy());
                }
            }

            let token = random_hex(16).inspect_err(|_| release_os_lock(&file))?;
            let record = format!(
                "{{\"pid\":{},\"token\":\"{}\",\"createdAt\":\"{}\"}}\n",
                std::process::id(),
                token,
                now_iso8601()
            );
            let write_result = (|| -> std::io::Result<()> {
                file.set_len(0)?;
                file.seek(SeekFrom::Start(0))?;
                file.write_all(record.as_bytes())?;
                file.sync_all()
            })();
            if write_result.is_err() {
                release_os_lock(&file);
                return Err(TestbedError::init("unable to write the profile lock"));
            }
            if !path_matches_handle(&path, &file).unwrap_or(false) {
                release_os_lock(&file);
                return Err(TestbedError::lock_busy());
            }
            #[cfg(unix)]
            if let Ok(meta) = fs::symlink_metadata(&path) {
                if meta.is_file() {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
                }
            }
            return Ok(Self {
                path,
                file,
                token,
                released: false,
            });
        }
        Err(TestbedError::lock_busy())
    }

    fn metadata_matches(&self) -> bool {
        let own_text = self
            .read_own_record()
            .and_then(|text| parse_lock_owner(&text))
            .map(|owner| owner.token == self.token)
            .unwrap_or(false);
        if !own_text {
            return false;
        }
        // Verify the path still carries our token. On Windows our byte-range
        // lock can make another handle fail to read the file; a replaced file
        // is unlocked and therefore readable with a different token.
        match fs::read_to_string(&self.path) {
            Ok(text) => parse_lock_owner(&text)
                .map(|owner| owner.token == self.token)
                .unwrap_or(false),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(_) => true,
        }
    }

    fn read_own_record(&self) -> Option<String> {
        let mut content = String::new();
        (&self.file).seek(SeekFrom::Start(0)).ok()?;
        (&self.file).read_to_string(&mut content).ok()?;
        Some(content)
    }

    /// Removes only this process's lock metadata while the OS lock is still held.
    pub(crate) fn remove_metadata_while_locked(&mut self) -> std::io::Result<()> {
        if self.released || !self.metadata_matches() {
            return Ok(());
        }
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => {
                // On platforms where an open handle cannot be unlinked, clear
                // our own metadata before dropping the exclusive lock.
                self.file.set_len(0)?;
                self.file.seek(SeekFrom::Start(0))?;
                self.file.sync_all()?;
                let _ = error;
                Ok(())
            }
        }
    }

    pub(crate) fn release(&mut self) {
        if self.released {
            return;
        }
        let _ = self.remove_metadata_while_locked();
        self.released = true;
        release_os_lock(&self.file);
    }
}

impl Drop for ProfileLock {
    fn drop(&mut self) {
        self.release();
    }
}

pub(crate) struct ProfileSession {
    pub paths: ProfilePaths,
    #[allow(dead_code)]
    pub marker: ProfileMarker,
    pub lock: ProfileLock,
}

pub(crate) struct SecurityContext {
    cwd: PathBuf,
    production_roots: Vec<PathBuf>,
}

impl SecurityContext {
    pub(crate) fn from_process() -> Self {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let cwd = lexical_absolute(&cwd);
        let home = env_path("USERPROFILE").or_else(|| env_path("HOME"));
        let production_roots = production_roots(&home);
        Self {
            cwd,
            production_roots,
        }
    }

    #[cfg(test)]
    pub(crate) fn for_tests(cwd: PathBuf, production_roots: Vec<PathBuf>) -> Self {
        Self {
            cwd: lexical_absolute(&cwd),
            production_roots,
        }
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn production_identifiers() -> [&'static str; 4] {
    [
        "app.resonance.desktop",
        "app.bilimusic.large",
        "app.bilimusic.mobile",
        "app.bilimusic.ios",
    ]
}

fn production_roots(home: &Option<PathBuf>) -> Vec<PathBuf> {
    let mut bases: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Some(path) = env_path("APPDATA") {
            bases.push(path);
        } else if let Some(home) = home {
            bases.push(home.join("AppData").join("Roaming"));
        }
        if let Some(path) = env_path("LOCALAPPDATA") {
            bases.push(path);
        } else if let Some(home) = home {
            bases.push(home.join("AppData").join("Local"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = home {
            for sub in ["Application Support", "Caches", "WebKit"] {
                bases.push(home.join("Library").join(sub));
            }
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(path) = env_path("XDG_DATA_HOME") {
            bases.push(path);
        } else if let Some(home) = home {
            bases.push(home.join(".local").join("share"));
        }
        if let Some(path) = env_path("XDG_CONFIG_HOME") {
            bases.push(path);
        } else if let Some(home) = home {
            bases.push(home.join(".config"));
        }
        if let Some(path) = env_path("XDG_CACHE_HOME") {
            bases.push(path);
        } else if let Some(home) = home {
            bases.push(home.join(".cache"));
        }
    }
    let _ = home;
    bases
        .into_iter()
        .flat_map(|base| {
            production_identifiers()
                .into_iter()
                .map(move |identifier| base.join(identifier))
        })
        .collect()
}

fn lexical_absolute(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut normalized = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn comparable(path: &Path) -> PathBuf {
    let normalized = lexical_absolute(path);
    let text = normalized.to_string_lossy();
    let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    let text = text.to_lowercase();
    PathBuf::from(text)
}

fn is_same_or_inside(parent: &Path, child: &Path) -> bool {
    let parent = comparable(parent);
    let child = comparable(child);
    child.starts_with(&parent)
}

fn symlink_meta(path: &Path) -> Result<Option<Metadata>, TestbedError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(None)
        }
        Err(_) => Err(TestbedError::init("profile is not accessible")),
    }
}

#[cfg(not(target_os = "windows"))]
fn is_link_or_reparse(meta: &Metadata) -> bool {
    meta.file_type().is_symlink()
}

#[cfg(target_os = "windows")]
fn is_link_or_reparse(meta: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_type().is_symlink() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
}

fn canonical_profile_path(input: &Path, cwd: &Path) -> Result<(PathBuf, bool), TestbedError> {
    if input.as_os_str().is_empty() {
        return Err(TestbedError::init("profile directory is required"));
    }
    let target = lexical_absolute(&if input.is_absolute() {
        input.to_path_buf()
    } else {
        cwd.join(input)
    });
    // Every existing path segment must be a real directory or a not-yet-created
    // name. A symlink/junction in an ancestor would otherwise be silently
    // followed by canonicalize.
    for ancestor in target.ancestors() {
        if let Some(meta) = symlink_meta(ancestor)?
            && is_link_or_reparse(&meta)
        {
            return Err(TestbedError::init(
                "profile path must not contain a link or reparse point",
            ));
        }
    }
    let mut current = target.clone();
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    let mut existed = true;
    loop {
        match symlink_meta(&current)? {
            Some(meta) => {
                if is_link_or_reparse(&meta) {
                    return Err(TestbedError::init(
                        "profile path must not contain a link or reparse point",
                    ));
                }
                if !meta.is_dir() {
                    return Err(TestbedError::init("profile path is not a directory"));
                }
                let base = fs::canonicalize(&current)
                    .map_err(|_| TestbedError::init("profile directory is not accessible"))?;
                let base = strip_verbatim_prefix(base);
                let mut resolved = base;
                for part in suffix.into_iter().rev() {
                    resolved.push(part);
                }
                return Ok((resolved, existed));
            }
            None => {
                existed = false;
                let Some(parent) = current.parent() else {
                    return Err(TestbedError::init("profile directory is not accessible"));
                };
                if parent == current {
                    return Err(TestbedError::init("profile directory is not accessible"));
                }
                let Some(name) = current.file_name() else {
                    return Err(TestbedError::init("profile directory is not accessible"));
                };
                suffix.push(name.to_os_string());
                current = parent.to_path_buf();
            }
        }
    }
}

fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{}", rest));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path
}

fn is_inside_git(directory: &Path) -> bool {
    let mut current = Some(directory);
    while let Some(path) = current {
        let dot_git = path.join(".git");
        if fs::symlink_metadata(&dot_git).is_ok() {
            return true;
        }
        let head = path.join("HEAD");
        let objects = path.join("objects");
        if fs::symlink_metadata(&head)
            .map(|meta| meta.is_file())
            .unwrap_or(false)
            && fs::symlink_metadata(&objects)
                .map(|meta| meta.is_dir())
                .unwrap_or(false)
        {
            return true;
        }
        current = path.parent();
    }
    false
}

fn assert_profile_location(
    directory: &Path,
    context: &SecurityContext,
) -> Result<(), TestbedError> {
    if directory.parent().is_none() {
        return Err(TestbedError::init("profile directory is not allowed"));
    }
    let overlaps =
        |root: &Path| is_same_or_inside(root, directory) || is_same_or_inside(directory, root);
    for production in &context.production_roots {
        // A Windows environment path may use 8.3 names. Keep the lexical
        // guard and compare the same resolved prefix as the profile, even
        // before the production data directory has been created.
        if overlaps(production) || overlaps(&canonical_profile_path(production, &context.cwd)?.0) {
            return Err(TestbedError::init(
                "profile directory overlaps BiliMusic production data",
            ));
        }
    }
    if is_inside_git(directory) {
        return Err(TestbedError::init(
            "profile directory must be outside a Git repository or worktree",
        ));
    }
    if is_inside_git(&context.cwd) && is_same_or_inside(directory, &context.cwd) {
        return Err(TestbedError::init(
            "profile directory must be outside the workspace repository",
        ));
    }
    Ok(())
}

pub(crate) fn assert_private_directory(path: &Path) -> Result<(), TestbedError> {
    let meta =
        symlink_meta(path)?.ok_or_else(|| TestbedError::init("profile directory is missing"))?;
    if is_link_or_reparse(&meta) || !meta.is_dir() {
        return Err(TestbedError::init("profile path must be a real directory"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let uid = unsafe { libc::geteuid() };
        if meta.uid() != uid {
            return Err(TestbedError::init(
                "profile directory must be owned by the current user",
            ));
        }
        if (meta.permissions().mode() & 0o077) != 0 {
            return Err(TestbedError::init(
                "profile directory permissions are too broad",
            ));
        }
    }
    #[cfg(target_os = "windows")]
    {
        assert_windows_private_acl(path)?;
    }
    Ok(())
}

pub(crate) fn assert_private_file(path: &Path) -> Result<(), TestbedError> {
    let meta = symlink_meta(path)?.ok_or_else(|| TestbedError::init("private file is missing"))?;
    if is_link_or_reparse(&meta) || !meta.is_file() {
        return Err(TestbedError::init("private file is not a regular file"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let uid = unsafe { libc::geteuid() };
        if meta.uid() != uid || (meta.permissions().mode() & 0o077) != 0 {
            return Err(TestbedError::init("private file permissions are too broad"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        assert_windows_private_acl(path)?;
    }
    Ok(())
}

pub(crate) fn harden_private_directory(path: &Path) -> Result<(), TestbedError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|_| TestbedError::init("unable to restrict profile permissions"))?;
    }
    #[cfg(target_os = "windows")]
    {
        set_windows_private_acl(path)?;
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        let _ = path;
    }
    Ok(())
}

fn create_private_directory(path: &Path) -> Result<(), TestbedError> {
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(path)
        .map_err(|_| TestbedError::init("unable to create profile directory"))?;
    harden_private_directory(path)
}

fn read_marker_if_present(directory: &Path) -> Result<Option<ProfileMarker>, TestbedError> {
    let marker_path = directory.join(PROFILE_MARKER);
    let Some(meta) = symlink_meta(&marker_path)? else {
        let entries = fs::read_dir(directory)
            .map_err(|_| TestbedError::init("profile directory is not accessible"))?;
        for entry in entries {
            let entry =
                entry.map_err(|_| TestbedError::init("profile directory is not accessible"))?;
            if entry.file_name() != std::ffi::OsStr::new(PROFILE_LOCK) {
                return Err(TestbedError::init(
                    "profile directory is not empty and has no profile marker",
                ));
            }
        }
        return Ok(None);
    };
    if is_link_or_reparse(&meta) || !meta.is_file() {
        return Err(TestbedError::init("profile marker is invalid"));
    }
    if meta.len() > MAX_MARKER_BYTES {
        return Err(TestbedError::init("profile marker is invalid"));
    }
    let text = fs::read_to_string(&marker_path)
        .map_err(|_| TestbedError::init("profile marker is inaccessible"))?;
    parse_marker(&text)
        .map(Some)
        .ok_or_else(|| TestbedError::init("profile marker is invalid or belongs to another mode"))
}

fn parse_marker(text: &str) -> Option<ProfileMarker> {
    let value: Value = serde_json::from_str(text).ok()?;
    let object = value.as_object()?;
    if object.get("schema")?.as_str()? != PROFILE_SCHEMA
        || object.get("version")?.as_u64()? != PROFILE_VERSION
        || object.get("kind")?.as_str()? != PROFILE_KIND
        || object.get("owner")?.as_str()? != PROFILE_OWNER
    {
        return None;
    }
    if object.contains_key("devSession") || object.contains_key("testbed.profileId") {
        return None;
    }
    let created_at = object.get("createdAt")?.as_str()?;
    if created_at.is_empty() {
        return None;
    }
    let testbed = object.get("testbed")?.as_object()?;
    let profile_id = testbed.get("profileId")?.as_str()?;
    if !is_hex(profile_id.as_bytes(), 48) {
        return None;
    }
    Some(ProfileMarker {
        profile_id: profile_id.to_owned(),
        created_at: created_at.to_owned(),
    })
}

fn initialize_marker(directory: &Path) -> Result<(ProfileMarker, bool), TestbedError> {
    let marker = ProfileMarker {
        profile_id: random_hex(24)?,
        created_at: now_iso8601(),
    };
    let value = json!({
        "schema": PROFILE_SCHEMA,
        "version": PROFILE_VERSION,
        "kind": PROFILE_KIND,
        "owner": PROFILE_OWNER,
        "createdAt": marker.created_at,
        "testbed": {"profileId": marker.profile_id},
    });
    let mut text = serde_json::to_string_pretty(&value)
        .map_err(|_| TestbedError::init("unable to write profile marker"))?;
    text.push('\n');
    let marker_path = directory.join(PROFILE_MARKER);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(&marker_path) {
        Ok(mut file) => {
            let result = (|| -> std::io::Result<()> {
                file.write_all(text.as_bytes())?;
                file.sync_all()
            })();
            if result.is_err() {
                // Remove a half-written marker so a failed initialization does
                // not leave an invalid marker that blocks later prepare/reset.
                drop(file);
                let _ = fs::remove_file(&marker_path);
                return Err(TestbedError::init("unable to write profile marker"));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&marker_path, fs::Permissions::from_mode(0o600));
            }
            Ok((marker, true))
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let Some(existing) = read_marker_if_present(directory)? else {
                return Err(TestbedError::init("unable to write profile marker"));
            };
            Ok((existing, false))
        }
        Err(_) => Err(TestbedError::init("unable to write profile marker")),
    }
}

fn ensure_private_directory(path: &Path, parent: Option<&Path>) -> Result<(), TestbedError> {
    if let Some(meta) = symlink_meta(path)? {
        if is_link_or_reparse(&meta) || !meta.is_dir() {
            return Err(TestbedError::init(
                "profile layout contains a link or non-directory",
            ));
        }
        assert_private_directory(path)?;
        return Ok(());
    }
    if let Some(parent) = parent {
        ensure_private_directory(parent, None)?;
    } else if let Some(parent) = path.parent()
        && !parent.exists()
    {
        return Err(TestbedError::init("profile layout parent is missing"));
    }
    create_private_directory(path)
}

fn prepare_layout(paths: &ProfilePaths) -> Result<(), TestbedError> {
    #[cfg(test)]
    {
        let fail = TEST_FAIL_PREPARE_LAYOUT.with(|cell| {
            let mut slot = cell.borrow_mut();
            if slot.as_deref() == Some(paths.root.as_path()) {
                slot.take();
                true
            } else {
                false
            }
        });
        if fail {
            return Err(TestbedError::init("unable to prepare profile layout"));
        }
    }
    ensure_private_directory(&paths.data, None)?;
    ensure_private_directory(&paths.config, Some(&paths.data))?;
    ensure_private_directory(&paths.cache, None)?;
    ensure_private_directory(&paths.logs, None)?;
    ensure_private_directory(&paths.temp, None)?;
    ensure_private_directory(&paths.webview, None)?;
    ensure_private_directory(&paths.secrets, None)?;
    ensure_private_directory(&paths.run, None)?;

    // run/ is recreated on every start and never reuses previous credentials.
    let run_entries = fs::read_dir(&paths.run)
        .map_err(|_| TestbedError::init("unable to read the profile run directory"))?;
    let mut entries = Vec::new();
    for entry in run_entries {
        let entry =
            entry.map_err(|_| TestbedError::init("unable to read the profile run directory"))?;
        let path = entry.path();
        // Preflight the reserved credential before deleting anything. A directory
        // in its place must never be handed to the recursive cleanup path.
        let token = entry
            .file_name()
            .eq_ignore_ascii_case(std::ffi::OsStr::new(CONTROL_TOKEN_FILE));
        if token {
            let meta = symlink_meta(&path)?
                .ok_or_else(|| TestbedError::init("testbed control token disappeared"))?;
            if is_link_or_reparse(&meta) || !meta.is_file() {
                return Err(TestbedError::init(
                    "testbed control token path is not a regular file",
                ));
            }
        } else {
            assert_safe_removal_tree(&path)?;
        }
        entries.push((path, token));
    }
    for (path, token) in entries {
        if token {
            fs::remove_file(path)
                .map_err(|_| TestbedError::init("unable to clear stale testbed control token"))?;
        } else {
            remove_tree(&path)?;
        }
    }
    assert_private_directory(&paths.run)
}

pub(crate) fn prepare_webview_data_directory(paths: &ProfilePaths) -> Result<(), TestbedError> {
    // WebView2 creates its browser profile in an EBWebView subfolder of the
    // user data directory Tauri passes. Prepare and verify that folder before
    // any UI is created so an invalid or unwritable WebView2 data directory
    // fails deterministically instead of letting WebView2 fall back or linger
    // with a broken window.
    let webview_data = paths.webview.join("EBWebView");
    match symlink_meta(&webview_data)? {
        Some(meta) => {
            if is_link_or_reparse(&meta) || !meta.is_dir() {
                return Err(TestbedError::init("webview data directory is invalid"));
            }
            assert_private_directory(&webview_data)?;
        }
        None => {
            ensure_private_directory(&webview_data, Some(&paths.webview))?;
        }
    }
    let probe_name = format!(".bilimusic-testbed-probe-{}", random_hex(8)?);
    let probe_path = webview_data.join(probe_name);
    let probe = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_path)
        .map_err(|_| TestbedError::init("webview data directory is not writable"))?;
    drop(probe);
    fs::remove_file(&probe_path)
        .map_err(|_| TestbedError::init("webview data directory is not writable"))?;
    Ok(())
}

fn assert_safe_removal_tree(path: &Path) -> Result<(), TestbedError> {
    let Some(meta) = symlink_meta(path)? else {
        return Ok(());
    };
    if is_link_or_reparse(&meta) {
        return Err(TestbedError::init(
            "profile contains a symbolic link or reparse point",
        ));
    }
    if meta.is_dir() {
        let entries = fs::read_dir(path)
            .map_err(|_| TestbedError::init("profile directory is not accessible"))?;
        for entry in entries {
            let entry =
                entry.map_err(|_| TestbedError::init("profile directory is not accessible"))?;
            assert_safe_removal_tree(&entry.path())?;
        }
        return Ok(());
    }
    if !meta.is_file() {
        return Err(TestbedError::init(
            "profile contains an unsupported file entry",
        ));
    }
    Ok(())
}

fn remove_tree(path: &Path) -> Result<(), TestbedError> {
    let meta = symlink_meta(path)?
        .ok_or_else(|| TestbedError::init("profile entry disappeared during cleanup"))?;
    if is_link_or_reparse(&meta) {
        return Err(TestbedError::init(
            "profile contains a symbolic link or reparse point",
        ));
    }
    if meta.is_dir() {
        for entry in
            fs::read_dir(path).map_err(|_| TestbedError::init("unable to remove profile data"))?
        {
            let entry = entry.map_err(|_| TestbedError::init("unable to remove profile data"))?;
            remove_tree(&entry.path())?;
        }
        fs::remove_dir(path).map_err(|_| TestbedError::init("unable to remove profile data"))?;
    } else if meta.is_file() {
        fs::remove_file(path).map_err(|_| TestbedError::init("unable to remove profile data"))?;
    } else {
        return Err(TestbedError::init(
            "profile contains an unsupported file entry",
        ));
    }
    Ok(())
}

fn remove_children_except_lock(directory: &Path) -> Result<(), TestbedError> {
    for entry in
        fs::read_dir(directory).map_err(|_| TestbedError::init("unable to remove profile data"))?
    {
        let entry = entry.map_err(|_| TestbedError::init("unable to remove profile data"))?;
        let name = entry.file_name();
        if name == std::ffi::OsStr::new(PROFILE_LOCK)
            || name == std::ffi::OsStr::new(PROFILE_MARKER)
        {
            continue;
        }
        remove_tree(&entry.path())?;
    }
    Ok(())
}

fn remove_profile_marker(directory: &Path) -> Result<(), TestbedError> {
    let marker_path = directory.join(PROFILE_MARKER);
    let Some(meta) = symlink_meta(&marker_path)? else {
        return Ok(());
    };
    if is_link_or_reparse(&meta) || !meta.is_file() {
        return Err(TestbedError::init("profile marker is invalid"));
    }
    fs::remove_file(&marker_path)
        .map_err(|_| TestbedError::init("unable to remove profile marker"))?;
    Ok(())
}

/// What a reset observed before it took the lock: the profile id from the
/// ownership marker and the identity of the directory that held it. After the
/// lock is acquired both have to match again before anything is deleted.
struct ProfileOwnership {
    identity: DirectoryIdentity,
    profile_id: String,
}

impl ProfileOwnership {
    fn capture(directory: &Path, marker: &ProfileMarker) -> Result<Self, TestbedError> {
        Ok(Self {
            identity: directory_identity(directory)?,
            profile_id: marker.profile_id.clone(),
        })
    }

    fn verify(&self, directory: &Path) -> Result<(), TestbedError> {
        let marker = read_marker_if_present(directory)?
            .ok_or_else(|| TestbedError::init("profile ownership was lost"))?;
        if marker.profile_id != self.profile_id {
            return Err(TestbedError::init("profile ownership changed"));
        }
        if directory_identity(directory)? != self.identity {
            return Err(TestbedError::init("profile directory changed"));
        }
        Ok(())
    }
}

pub(crate) fn open_testbed_profile(
    input: &Path,
    context: &SecurityContext,
) -> Result<ProfileSession, TestbedError> {
    let (directory, existed) = canonical_profile_path(input, &context.cwd)?;
    assert_profile_location(&directory, context)?;
    let mut created_root = false;
    let mut marker_created = false;
    let mut lock: Option<ProfileLock> = None;
    let result = (|| -> Result<ProfileSession, TestbedError> {
        if existed {
            let _ = read_marker_if_present(&directory)?;
            assert_private_directory(&directory)?;
        } else {
            let parent = directory
                .parent()
                .ok_or_else(|| TestbedError::init("profile directory is not allowed"))?;
            if !parent.exists() {
                fs::create_dir_all(parent)
                    .map_err(|_| TestbedError::init("unable to create profile parent directory"))?;
            }
            match create_private_directory(&directory) {
                Ok(()) => created_root = true,
                Err(_) => {
                    let meta = symlink_meta(&directory)?
                        .ok_or_else(|| TestbedError::init("unable to create profile directory"))?;
                    if is_link_or_reparse(&meta) || !meta.is_dir() {
                        return Err(TestbedError::init(
                            "profile path must not be a link or reparse point",
                        ));
                    }
                    let _ = read_marker_if_present(&directory)?;
                    assert_private_directory(&directory)?;
                }
            }
            assert_private_directory(&directory)?;
        }

        let acquired = ProfileLock::acquire(&directory)?;
        lock = Some(acquired);
        let (marker, created_marker) = match read_marker_if_present(&directory)? {
            Some(marker) => (marker, false),
            None => initialize_marker(&directory)?,
        };
        marker_created = created_marker;
        assert_private_directory(&directory)?;
        let paths = ProfilePaths::new(directory.clone());
        prepare_layout(&paths)?;
        Ok(ProfileSession {
            paths,
            marker,
            lock: lock.take().expect("lock was acquired"),
        })
    })();

    if result.is_err() {
        // Clean up only while the OS lock is still held. Once it is released,
        // another process may own the profile, so the only post-release action
        // is a best-effort removal of the still-empty fresh root directory.
        if let Some(mut held) = lock.take() {
            if marker_created {
                // This attempt created the marker. Remove the layout written by
                // this attempt first (keeping the lock file), then the marker.
                // If deleting children fails, keep the valid marker so a later
                // prepare or reset can recover the partial profile.
                if remove_children_except_lock(&directory).is_ok() {
                    let _ = remove_profile_marker(&directory);
                }
            }
            held.release();
        }
        if created_root {
            #[cfg(test)]
            run_test_after_profile_lock_release();
            let _ = fs::remove_dir(&directory);
        }
    }
    result
}

pub(crate) fn reset_testbed_profile(
    input: &Path,
    context: &SecurityContext,
) -> Result<(), TestbedError> {
    let (directory, existed) = canonical_profile_path(input, &context.cwd)?;
    if !existed {
        return Err(TestbedError::init("profile directory does not exist"));
    }
    assert_profile_location(&directory, context)?;
    let marker = read_marker_if_present(&directory)?
        .ok_or_else(|| TestbedError::init("profile directory is not a testbed profile"))?;
    assert_private_directory(&directory)?;
    let ownership = ProfileOwnership::capture(&directory, &marker)?;
    #[cfg(test)]
    run_test_before_reset_lock();
    let mut lock = ProfileLock::acquire(&directory)?;
    let result = (|| -> Result<(), TestbedError> {
        // Confirm the snapshot taken before the lock still describes the
        // directory and marker now that the lock is held, and check again
        // before deleting anything. If another session took over in between,
        // stop without touching its profile.
        ownership.verify(&directory)?;
        assert_private_directory(&directory)?;
        assert_safe_removal_tree(&directory)?;
        remove_children_except_lock(&directory)?;
        ownership.verify(&directory)?;
        // Remove the ownership marker while the lock file still guards the
        // profile path. Removing the lock file first would let another
        // prepare create a new lock at the same path and lose its marker.
        remove_profile_marker(&directory)?;
        #[cfg(test)]
        run_test_after_reset_marker_removal();
        lock.remove_metadata_while_locked()
            .map_err(|_| TestbedError::init("unable to remove profile lock"))?;
        Ok(())
    })();
    if result.is_ok() {
        // The lock file has to be unlinked before the empty root can be
        // removed. Once the lock path is gone a new prepare may create a
        // fresh lock, marker and data, so the root removal below only removes
        // an empty directory that still has the identity verified above.
        release_os_lock(&lock.file);
        lock.released = true;
        drop(lock);
        #[cfg(test)]
        run_test_after_profile_lock_release();
        if let Some(root_meta) = symlink_meta(&directory)? {
            if is_link_or_reparse(&root_meta) || !root_meta.is_dir() {
                return Err(TestbedError::init("profile root changed during reset"));
            }
            if directory_identity(&directory)? != ownership.identity {
                return Err(TestbedError::init("profile root changed during reset"));
            }
            match fs::remove_dir(&directory) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(TestbedError::init("unable to remove profile directory")),
            }
        }
        return Ok(());
    }
    // A failed preflight must leave the owned profile intact.
    lock.release();
    result
}

fn parse_lock_owner(text: &str) -> Option<LockOwner> {
    let value: Value = serde_json::from_str(text).ok()?;
    let object = value.as_object()?;
    let pid = object.get("pid")?.as_u64()?;
    if pid == 0 || pid > u32::MAX as u64 {
        return None;
    }
    let token = object.get("token")?.as_str()?;
    if !is_hex(token.as_bytes(), 32) {
        return None;
    }
    let created_at = object.get("createdAt")?.as_str()?;
    if created_at.is_empty() {
        return None;
    }
    Some(LockOwner {
        pid: pid as u32,
        token: token.to_owned(),
        created_at: created_at.to_owned(),
    })
}

struct LockOwner {
    pid: u32,
    token: String,
    #[allow(dead_code)]
    created_at: String,
}

fn is_hex(bytes: &[u8], expected_len: usize) -> bool {
    bytes.len() == expected_len
        && bytes
            .iter()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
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

fn now_iso8601() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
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

#[cfg(target_os = "windows")]
fn process_is_alive(pid: u32) -> bool {
    use windows::Win32::{
        Foundation::CloseHandle,
        System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(handle) => {
                let mut code = 0u32;
                let result = GetExitCodeProcess(handle, &mut code);
                let _ = CloseHandle(handle);
                result.is_ok() && code == 259
            }
            Err(error) => {
                let code = error.code().0 as u32;
                // ERROR_ACCESS_DENIED means the process exists but belongs to
                // a more privileged account. ERROR_INVALID_PARAMETER means it
                // does not exist. Unknown errors are treated as alive.
                code != 0x8007_0057
            }
        }
    }
}

#[cfg(all(unix, not(target_os = "android"), not(target_os = "ios")))]
fn process_is_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    let result = unsafe { libc::kill(pid as i32, 0) };
    if result == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(not(any(target_os = "windows", unix)))]
fn process_is_alive(_pid: u32) -> bool {
    true
}

#[cfg(target_os = "windows")]
fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    value.encode_wide().chain(std::iter::once(0)).collect()
}

#[cfg(target_os = "windows")]
fn current_user_sid() -> Result<String, TestbedError> {
    use windows::{
        Win32::{
            Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree},
            Security::{GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser},
            System::Threading::{GetCurrentProcess, OpenProcessToken},
        },
        core::PWSTR,
    };
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)
            .map_err(|_| TestbedError::init("unable to verify profile permissions"))?;
        let result = (|| -> Result<String, TestbedError> {
            let mut length = 0u32;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut length);
            if length == 0 {
                return Err(TestbedError::init("unable to verify profile permissions"));
            }
            let mut buffer = vec![0u8; length as usize];
            GetTokenInformation(
                token,
                TokenUser,
                Some(buffer.as_mut_ptr().cast()),
                length,
                &mut length,
            )
            .map_err(|_| TestbedError::init("unable to verify profile permissions"))?;
            let token_user = &*(buffer.as_ptr() as *const TOKEN_USER);
            let mut ptr = PWSTR::null();
            windows::Win32::Security::Authorization::ConvertSidToStringSidW(
                token_user.User.Sid,
                &mut ptr,
            )
            .map_err(|_| TestbedError::init("unable to verify profile permissions"))?;
            let value = ptr
                .to_string()
                .map_err(|_| TestbedError::init("unable to verify profile permissions"));
            LocalFree(Some(HLOCAL(ptr.0 as _)));
            value
        })();
        let _ = CloseHandle(token);
        result
    }
}

#[cfg(target_os = "windows")]
fn widestr_to_string(ptr: windows::core::PWSTR) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    unsafe { ptr.to_string().ok() }
}

#[cfg(target_os = "windows")]
pub(crate) fn assert_windows_private_acl(path: &Path) -> Result<(), TestbedError> {
    use windows::Win32::{
        Foundation::{ERROR_SUCCESS, HLOCAL, LocalFree},
        Security::{
            ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, AclSizeInformation,
            Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT},
            DACL_SECURITY_INFORMATION, GetAce, GetAclInformation, GetSecurityDescriptorDacl,
            PSECURITY_DESCRIPTOR, PSID,
        },
    };
    use windows::core::{BOOL, PCWSTR, PWSTR};
    let current = current_user_sid()?;
    let allowed = [current.as_str(), "S-1-5-18", "S-1-5-32-544"];
    let path_w = wide(path.as_os_str());
    unsafe {
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        let status = GetNamedSecurityInfoW(
            PCWSTR(path_w.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(&mut dacl),
            None,
            &mut descriptor,
        );
        if status != ERROR_SUCCESS || dacl.is_null() {
            if !descriptor.is_invalid() {
                LocalFree(Some(HLOCAL(descriptor.0 as _)));
            }
            return Err(TestbedError::init("unable to verify profile permissions"));
        }
        let result = (|| -> Result<bool, TestbedError> {
            let mut present = BOOL(0);
            let mut acl: *mut ACL = std::ptr::null_mut();
            let mut defaulted = BOOL(0);
            GetSecurityDescriptorDacl(descriptor, &mut present, &mut acl, &mut defaulted)
                .map_err(|_| TestbedError::init("unable to verify profile permissions"))?;
            if !present.as_bool() || acl.is_null() {
                return Err(TestbedError::init("unable to verify profile permissions"));
            }
            let mut info = ACL_SIZE_INFORMATION::default();
            GetAclInformation(
                acl,
                (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
            .map_err(|_| TestbedError::init("unable to verify profile permissions"))?;
            let mut allowed_owner = false;
            let mut valid = info.AceCount > 0;
            for index in 0..info.AceCount {
                if !valid {
                    break;
                }
                let mut ace_pointer: *mut std::ffi::c_void = std::ptr::null_mut();
                if GetAce(acl, index, &mut ace_pointer).is_err() || ace_pointer.is_null() {
                    valid = false;
                    break;
                }
                let header = &*(ace_pointer as *const ACE_HEADER);
                if header.AceType != 0 {
                    // Only standard allow ACEs are accepted.
                    valid = false;
                    break;
                }
                let ace = &*(ace_pointer as *const ACCESS_ALLOWED_ACE);
                if ace.Mask == 0 {
                    valid = false;
                    break;
                }
                let sid = PSID((&ace.SidStart as *const u32).cast_mut().cast());
                let mut sid_string = PWSTR::null();
                if windows::Win32::Security::Authorization::ConvertSidToStringSidW(
                    sid,
                    &mut sid_string,
                )
                .is_err()
                {
                    valid = false;
                    break;
                }
                let value = widestr_to_string(sid_string);
                LocalFree(Some(HLOCAL(sid_string.0 as _)));
                let Some(value) = value else {
                    valid = false;
                    break;
                };
                if !allowed.contains(&value.as_str()) {
                    valid = false;
                    break;
                }
                if value == current {
                    allowed_owner = true;
                }
            }
            Ok(valid && allowed_owner)
        })();
        LocalFree(Some(HLOCAL(descriptor.0 as _)));
        if result? {
            Ok(())
        } else {
            Err(TestbedError::init(
                "profile directory permissions are too broad",
            ))
        }
    }
}

#[cfg(target_os = "windows")]
fn apply_windows_sddl(path: &Path, sddl: &str) -> Result<(), TestbedError> {
    use windows::Win32::{
        Foundation::{HLOCAL, LocalFree},
        Security::{
            ACL,
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
                SE_FILE_OBJECT, SetNamedSecurityInfoW,
            },
            DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl,
            PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        },
    };
    use windows::core::{BOOL, PCWSTR};
    let sddl_w: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
    let path_w = wide(path.as_os_str());
    unsafe {
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_w.as_ptr()),
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
        .map_err(|_| TestbedError::init("unable to restrict profile permissions"))?;
        let result = (|| -> Result<(), TestbedError> {
            let mut present = BOOL(0);
            let mut dacl: *mut ACL = std::ptr::null_mut();
            let mut defaulted = BOOL(0);
            GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted)
                .map_err(|_| TestbedError::init("unable to restrict profile permissions"))?;
            if !present.as_bool() || dacl.is_null() {
                return Err(TestbedError::init("unable to restrict profile permissions"));
            }
            let status = SetNamedSecurityInfoW(
                PCWSTR(path_w.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(dacl as *const ACL),
                None,
            );
            if status != windows::Win32::Foundation::ERROR_SUCCESS {
                return Err(TestbedError::init("unable to restrict profile permissions"));
            }
            Ok(())
        })();
        LocalFree(Some(HLOCAL(descriptor.0 as _)));
        result
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn set_windows_private_acl(path: &Path) -> Result<(), TestbedError> {
    let sid = current_user_sid()?;
    let sddl = format!("D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
    apply_windows_sddl(path, &sddl)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-testbed-{name}-{}",
            random_hex(8).expect("random")
        ));
        fs::create_dir_all(&dir).expect("create test root");
        dir
    }

    fn safe_context(root: &Path) -> SecurityContext {
        let outside = root.join("workspace");
        fs::create_dir_all(&outside).expect("workspace");
        SecurityContext::for_tests(
            outside,
            vec![root.join("production").join("app.resonance.desktop")],
        )
    }

    #[test]
    fn parses_only_strict_testbed_markers() {
        let marker = parse_marker(
            &json!({
                "schema": PROFILE_SCHEMA,
                "version": PROFILE_VERSION,
                "kind": PROFILE_KIND,
                "owner": PROFILE_OWNER,
                "createdAt": "2026-01-01T00:00:00Z",
                "testbed": {"profileId": "a".repeat(48)},
                "futureField": true
            })
            .to_string(),
        )
        .expect("valid marker");
        assert_eq!(marker.profile_id, "a".repeat(48));

        for invalid in [
            json!({"schema": PROFILE_SCHEMA, "version": 1, "kind": "dev", "owner": "plugin-tools", "createdAt": "x", "devSession": "a".repeat(48)}),
            json!({"schema": PROFILE_SCHEMA, "version": 1, "kind": PROFILE_KIND, "owner": PROFILE_OWNER, "createdAt": "x", "devSession": "a".repeat(48), "testbed": {"profileId": "a".repeat(48)}}),
            json!({"schema": PROFILE_SCHEMA, "version": 2, "kind": PROFILE_KIND, "owner": PROFILE_OWNER, "createdAt": "x", "testbed": {"profileId": "a".repeat(48)}}),
            json!({"schema": PROFILE_SCHEMA, "version": 1, "kind": PROFILE_KIND, "owner": PROFILE_OWNER, "createdAt": "x", "testbed": {"profileId": "A".repeat(48)}}),
            json!({"schema": PROFILE_SCHEMA, "version": 1, "kind": PROFILE_KIND, "owner": PROFILE_OWNER, "createdAt": "", "testbed": {"profileId": "a".repeat(48)}}),
        ] {
            assert!(parse_marker(&invalid.to_string()).is_none(), "{invalid}");
        }
    }

    #[test]
    fn profile_marker_matches_contract_fixture() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/plugin-testbed/v1/contract.json"
        ))
        .expect("contract fixture");
        let root = temp_root("marker-fixture");
        let context = safe_context(&root);
        let profile = root.join("profile");
        let _session = open_testbed_profile(&profile, &context).expect("open profile");
        let marker = fs::read_to_string(profile.join(PROFILE_MARKER)).expect("marker");
        let mut marker: Value = serde_json::from_str(&marker).expect("marker json");
        marker["createdAt"] = json!("2026-01-01T00:00:00Z");
        marker["testbed"]["profileId"] = json!("0123456789abcdef0123456789abcdef0123456789abcdef");
        assert_eq!(marker, fixture["profileMarker"]);
    }

    #[test]
    fn creates_layout_and_preserves_existing_marker() {
        let root = temp_root("create");
        let context = safe_context(&root);
        let profile = root.join("profile");
        let mut session = open_testbed_profile(&profile, &context).expect("open profile");
        for path in session.paths.private_directories() {
            assert!(path.is_dir(), "{} should exist", path.display());
            assert_private_directory(path).expect("private directory");
        }
        let marker_path = profile.join(PROFILE_MARKER);
        let first = fs::read_to_string(&marker_path).expect("marker");
        let profile_id = session.marker.profile_id.clone();
        session.lock.release();
        drop(session);

        // An existing marker is never rewritten, and unknown sibling fields stay intact.
        let mut value: Value = serde_json::from_str(&first).expect("json");
        value
            .as_object_mut()
            .expect("object")
            .insert("unknownField".into(), json!({"kept": true}));
        fs::write(&marker_path, serde_json::to_string(&value).expect("encode")).expect("rewrite");
        let mut reopened = open_testbed_profile(&profile, &context).expect("reopen");
        assert_eq!(reopened.marker.profile_id, profile_id);
        let after: Value =
            serde_json::from_str(&fs::read_to_string(&marker_path).expect("marker")).expect("json");
        assert_eq!(after["unknownField"]["kept"], json!(true));
        reopened.lock.release();
        drop(reopened);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn prepares_webview_data_directory_and_rejects_invalid_entry() {
        let root = temp_root("webview");
        let context = safe_context(&root);
        let profile = root.join("profile");
        let mut session = open_testbed_profile(&profile, &context).expect("open");
        let paths = session.paths.clone();
        session.lock.release();
        drop(session);

        prepare_webview_data_directory(&paths).expect("prepare webview data");
        let data = paths.webview.join("EBWebView");
        assert!(data.is_dir());
        assert_private_directory(&data).expect("private webview data");
        prepare_webview_data_directory(&paths).expect("idempotent prepare");

        fs::remove_dir(&data).expect("remove dir");
        fs::write(&data, "not a directory").expect("file conflict");
        let error = prepare_webview_data_directory(&paths).expect_err("file must be rejected");
        assert_eq!(error.exit_code, EXIT_INIT);
        fs::remove_file(&data).expect("cleanup file");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn rejects_unmarked_nonempty_and_dev_markers() {
        let root = temp_root("markers");
        let context = safe_context(&root);
        let unmarked = root.join("unmarked");
        fs::create_dir_all(&unmarked).expect("dir");
        harden_private_directory(&unmarked).expect("harden");
        fs::write(unmarked.join("data.txt"), "keep").expect("file");
        assert!(open_testbed_profile(&unmarked, &context).is_err());

        let foreign = root.join("foreign");
        fs::create_dir_all(&foreign).expect("dir");
        harden_private_directory(&foreign).expect("harden");
        let dev_marker = json!({
            "schema": PROFILE_SCHEMA,
            "version": 1,
            "kind": "dev",
            "owner": "plugin-tools",
            "createdAt": "2026-01-01T00:00:00Z",
            "devSession": "a".repeat(48)
        });
        fs::write(
            foreign.join(PROFILE_MARKER),
            serde_json::to_string(&dev_marker).expect("marker"),
        )
        .expect("write marker");
        assert!(open_testbed_profile(&foreign, &context).is_err());
        assert!(reset_testbed_profile(&foreign, &context).is_err());
        assert!(foreign.join(PROFILE_MARKER).exists());
        assert_eq!(
            fs::read_to_string(unmarked.join("data.txt")).expect("file"),
            "keep"
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn rejects_production_overlap_and_git_worktree() {
        let root = temp_root("location");
        let production = root.join("production").join("app.resonance.desktop");
        let context = SecurityContext::for_tests(root.clone(), vec![production.clone()]);
        for candidate in [
            production.clone(),
            production.join("nested"),
            root.join("production"),
        ] {
            let error = open_testbed_profile(&candidate, &context)
                .err()
                .expect("reject overlap");
            assert_eq!(
                error.message,
                "profile directory overlaps BiliMusic production data"
            );
            assert!(!candidate.exists());
        }
        let repo = root.join("repo");
        fs::create_dir_all(repo.join(".git")).expect("git");
        assert!(open_testbed_profile(&repo, &context).is_err());
        assert!(open_testbed_profile(&repo.join("profile"), &context).is_err());
        assert!(!repo.join("profile").exists());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn lock_metadata_live_stale_and_extra_fields() {
        let root = temp_root("lock");
        let context = safe_context(&root);
        let profile = root.join("profile");
        let mut first = open_testbed_profile(&profile, &context).expect("open");
        // A second holder while the first is alive is reported as busy.
        let busy = ProfileLock::acquire(&profile).expect_err("second lock must fail");
        assert_eq!(busy.exit_code, EXIT_LOCK_BUSY);
        first.lock.release();
        drop(first);

        // A live foreign owner in shared metadata blocks acquisition without
        // truncating or replacing its metadata.
        let lock_path = profile.join(PROFILE_LOCK);
        let live = format!(
            "{{\"pid\":{},\"token\":\"{}\",\"createdAt\":\"x\",\"extra\":1}}\n",
            std::process::id(),
            "b".repeat(32)
        );
        fs::write(&lock_path, &live).expect("write live lock");
        let busy = ProfileLock::acquire(&profile).expect_err("live pid must be busy");
        assert_eq!(busy.exit_code, EXIT_LOCK_BUSY);
        assert_eq!(fs::read_to_string(&lock_path).expect("lock kept"), live);

        // A dead pid is reclaimed only by replacing unchanged stale metadata.
        let dead = format!(
            "{{\"pid\":{},\"token\":\"{}\",\"createdAt\":\"x\",\"extra\":\"ignored\"}}\n",
            u32::MAX,
            "c".repeat(32)
        );
        fs::write(&lock_path, &dead).expect("write stale lock");
        let mut reclaimed = ProfileLock::acquire(&profile).expect("reclaim stale");
        let owned = fs::read_to_string(&lock_path).expect("locked metadata stays readable");
        assert_ne!(owned, dead);
        assert!(parse_lock_owner(&owned).is_some());
        reclaimed.release();
        drop(reclaimed);

        // Malformed metadata is rejected, never overwritten.
        let malformed = "{not-json";
        fs::write(&lock_path, malformed).expect("write invalid");
        let invalid = ProfileLock::acquire(&profile).expect_err("invalid lock");
        assert_eq!(invalid.exit_code, EXIT_INIT);
        assert_eq!(
            fs::read_to_string(&lock_path).expect("invalid kept"),
            malformed
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn reset_removes_only_owned_profile_and_rejects_links() {
        let root = temp_root("reset");
        let context = safe_context(&root);
        let profile = root.join("profile");
        let mut session = open_testbed_profile(&profile, &context).expect("open");
        let session_paths = session.paths.clone();
        session.lock.release();
        drop(session);
        fs::write(session_paths.data.join("file.txt"), "owned").expect("data");
        fs::create_dir_all(session_paths.cache.join("nested")).expect("cache");
        fs::write(session_paths.cache.join("nested").join("x"), "x").expect("cache file");
        fs::write(session_paths.run.join("credential"), "ephemeral").expect("run");
        reset_testbed_profile(&profile, &context).expect("reset");
        assert!(!profile.exists());

        // Nested symlinks/reparse points abort the reset before removing data.
        let linked = root.join("linked");
        let mut session = open_testbed_profile(&linked, &context).expect("open linked");
        let linked_paths = session.paths.clone();
        session.lock.release();
        drop(session);
        let outside = root.join("outside");
        fs::create_dir_all(&outside).expect("outside");
        fs::write(outside.join("keep"), "keep").expect("keep");
        let link = linked_paths.data.join("link");
        #[cfg(unix)]
        let created = std::os::unix::fs::symlink(&outside, &link);
        #[cfg(target_os = "windows")]
        let created = std::os::windows::fs::symlink_dir(&outside, &link);
        if created.is_ok() {
            assert!(reset_testbed_profile(&linked, &context).is_err());
            assert!(linked.join(PROFILE_MARKER).exists());
            assert!(outside.join("keep").exists());
        }
        fs::remove_dir_all(&root).ok();
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn reset_failure_keeps_marker_and_can_be_retried() {
        let root = temp_root("reset-retry");
        let context = safe_context(&root);
        let profile = root.join("profile");
        let mut session = open_testbed_profile(&profile, &context).expect("open");
        let paths = session.paths.clone();
        session.lock.release();
        drop(session);
        use std::os::windows::fs::OpenOptionsExt;
        let blocked = paths.cache.join("blocked.txt");
        fs::write(&blocked, "keep").expect("write blocked file");
        // Hold the file without FILE_SHARE_DELETE so removal fails mid-reset.
        let guard = OpenOptions::new()
            .write(true)
            .share_mode(0x1 | 0x2)
            .open(&blocked)
            .expect("open without delete sharing");

        let error = reset_testbed_profile(&profile, &context).expect_err("blocked reset must fail");
        assert_eq!(error.exit_code, EXIT_INIT);
        assert!(profile.join(PROFILE_MARKER).exists());
        assert!(blocked.exists());

        drop(guard);
        reset_testbed_profile(&profile, &context).expect("retry after unlock");
        assert!(!profile.exists());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn reset_refuses_busy_profile() {
        let root = temp_root("reset-busy");
        let context = safe_context(&root);
        let profile = root.join("profile");
        let mut session = open_testbed_profile(&profile, &context).expect("open");
        let busy = reset_testbed_profile(&profile, &context).expect_err("reset while open");
        assert_eq!(busy.exit_code, EXIT_LOCK_BUSY);
        assert!(profile.join(PROFILE_MARKER).exists());
        session.lock.release();
        drop(session);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn reset_keeps_new_session_from_interleaved_prepare_and_can_retry() {
        use std::cell::RefCell;
        use std::rc::Rc;
        let root = temp_root("reset-interleave");
        let context = safe_context(&root);
        let profile = root.join("profile");
        let mut session = open_testbed_profile(&profile, &context).expect("open");
        let old_profile_id = session.marker.profile_id.clone();
        let old_data = session.paths.data.join("old.txt");
        session.lock.release();
        drop(session);
        fs::write(&old_data, "old").expect("old data");

        // A prepare that runs after the reset removed the marker but before it
        // withdrew the lock path must still be refused by the held lock.
        let busy_checked = Rc::new(RefCell::new(false));
        let marker_hook_profile = profile.clone();
        let marker_hook_root = root.clone();
        let marker_check = Rc::clone(&busy_checked);
        TEST_AFTER_RESET_MARKER_REMOVAL.with(|cell| {
            *cell.borrow_mut() = Some(Box::new(move || {
                let ctx = safe_context(&marker_hook_root);
                let error = open_testbed_profile(&marker_hook_profile, &ctx)
                    .err()
                    .expect("prepare during reset must be refused");
                assert_eq!(error.exit_code, EXIT_LOCK_BUSY);
                assert!(!marker_hook_profile.join(PROFILE_MARKER).exists());
                assert!(marker_hook_profile.join(PROFILE_LOCK).is_file());
                *marker_check.borrow_mut() = true;
            }));
        });

        // A prepare that wins right after the reset released its lock owns a
        // new session: the reset must not delete its data, lock or marker.
        let holder: Rc<RefCell<Option<ProfileSession>>> = Rc::new(RefCell::new(None));
        let after_hook_profile = profile.clone();
        let after_hook_root = root.clone();
        let after_hook_holder = Rc::clone(&holder);
        TEST_AFTER_PROFILE_LOCK_RELEASE.with(|cell| {
            *cell.borrow_mut() = Some(Box::new(move || {
                let ctx = safe_context(&after_hook_root);
                let session = open_testbed_profile(&after_hook_profile, &ctx)
                    .expect("new holder opens after reset releases the lock");
                let data = session.paths.data.join("new-holder.txt");
                fs::write(&data, "new holder data").expect("new holder data");
                *after_hook_holder.borrow_mut() = Some(session);
            }));
        });

        let error = reset_testbed_profile(&profile, &context).expect_err("reset must stop");
        assert_eq!(error.exit_code, EXIT_INIT);
        assert_eq!(error.message, "unable to remove profile directory");
        assert!(
            *busy_checked.borrow(),
            "marker-removal interleaving not exercised"
        );

        let mut session = holder.borrow_mut().take().expect("new holder ran");
        let new_data = session.paths.data.join("new-holder.txt");
        assert_eq!(
            fs::read_to_string(&new_data).expect("new holder data kept"),
            "new holder data"
        );
        let new_marker = parse_marker(
            &fs::read_to_string(profile.join(PROFILE_MARKER)).expect("new marker kept"),
        )
        .expect("valid new marker");
        assert_ne!(new_marker.profile_id, old_profile_id);
        let busy = open_testbed_profile(&profile, &context)
            .err()
            .expect("new holder still holds the lock");
        assert_eq!(busy.exit_code, EXIT_LOCK_BUSY);

        session.lock.release();
        drop(session);
        reset_testbed_profile(&profile, &context).expect("retry reset after new holder exits");
        assert!(!profile.exists());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn reset_stops_when_marker_changes_before_lock() {
        let root = temp_root("reset-owner-marker");
        let context = safe_context(&root);
        let profile = root.join("profile");
        let mut session = open_testbed_profile(&profile, &context).expect("open");
        let data = session.paths.data.join("owned.txt");
        let marker_text = fs::read_to_string(profile.join(PROFILE_MARKER)).expect("marker");
        session.lock.release();
        drop(session);
        fs::write(&data, "owned").expect("data");

        let hook_profile = profile.clone();
        TEST_BEFORE_RESET_LOCK.with(|cell| {
            *cell.borrow_mut() = Some(Box::new(move || {
                let mut value: Value = serde_json::from_str(&marker_text).expect("marker json");
                value["testbed"]["profileId"] = json!("b".repeat(48));
                fs::write(
                    hook_profile.join(PROFILE_MARKER),
                    serde_json::to_string(&value).expect("encode marker"),
                )
                .expect("rewrite marker");
            }));
        });

        let error =
            reset_testbed_profile(&profile, &context).expect_err("changed marker must stop reset");
        assert_eq!(error.exit_code, EXIT_INIT);
        assert_eq!(error.message, "profile ownership changed");
        assert_eq!(fs::read_to_string(&data).expect("owned data kept"), "owned");
        let marker = fs::read_to_string(profile.join(PROFILE_MARKER)).expect("marker kept");
        assert!(marker.contains(&"b".repeat(48)));

        // The aborted reset released its lock, so a later reset can proceed.
        reset_testbed_profile(&profile, &context).expect("later reset succeeds");
        assert!(!profile.exists());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn reset_stops_when_directory_is_replaced_before_lock() {
        let root = temp_root("reset-owner-dir");
        let context = safe_context(&root);
        let profile = root.join("profile");
        let mut session = open_testbed_profile(&profile, &context).expect("open");
        let marker_text = fs::read_to_string(profile.join(PROFILE_MARKER)).expect("marker");
        session.lock.release();
        drop(session);

        let displaced = root.join("profile-old");
        let hook_profile = profile.clone();
        let hook_displaced = displaced.clone();
        TEST_BEFORE_RESET_LOCK.with(|cell| {
            *cell.borrow_mut() = Some(Box::new(move || {
                fs::rename(&hook_profile, &hook_displaced).expect("move old profile");
                fs::create_dir_all(&hook_profile).expect("new profile directory");
                harden_private_directory(&hook_profile).expect("harden new profile directory");
                fs::write(hook_profile.join("new-holder.txt"), "new").expect("new holder data");
                fs::write(hook_profile.join(PROFILE_MARKER), marker_text)
                    .expect("new profile marker");
            }));
        });

        let error = reset_testbed_profile(&profile, &context)
            .expect_err("replaced directory must stop reset");
        assert_eq!(error.exit_code, EXIT_INIT);
        assert_eq!(error.message, "profile directory changed");
        assert_eq!(
            fs::read_to_string(profile.join("new-holder.txt")).expect("new data kept"),
            "new"
        );
        assert!(profile.join(PROFILE_MARKER).exists());
        assert!(displaced.join(PROFILE_MARKER).exists());
        assert!(!displaced.join("new-holder.txt").exists());
        reset_testbed_profile(&profile, &context).expect("later reset of replaced profile");
        assert!(!profile.exists());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn failed_fresh_open_cleans_marker_and_allows_retry() {
        let root = temp_root("failed-open");
        let context = safe_context(&root);
        let profile = root.join("profile");
        // Fail layout preparation after the freshly created marker is written.
        let (resolved, _) =
            canonical_profile_path(&profile, &context.cwd).expect("resolve profile");
        TEST_FAIL_PREPARE_LAYOUT.with(|cell| *cell.borrow_mut() = Some(resolved));
        let error = open_testbed_profile(&profile, &context)
            .err()
            .expect("injected layout failure");
        assert_eq!(error.exit_code, EXIT_INIT);
        assert!(
            !profile.join(PROFILE_MARKER).exists(),
            "failed fresh open must not leave a marker behind"
        );
        assert!(
            !profile.exists(),
            "failed fresh open must clean its empty profile root"
        );

        // Both prepare and reset remain usable after the failed attempt.
        let mut session = open_testbed_profile(&profile, &context).expect("retry prepare");
        session.lock.release();
        drop(session);
        reset_testbed_profile(&profile, &context).expect("reset after retry");
        assert!(!profile.exists());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn failed_open_cleanup_does_not_delete_new_holder_after_release() {
        use std::cell::RefCell;
        use std::rc::Rc;
        let root = temp_root("failed-open-holder");
        let context = safe_context(&root);
        let profile = root.join("profile");
        let holder: Rc<RefCell<Option<ProfileSession>>> = Rc::new(RefCell::new(None));
        let hook_profile = profile.clone();
        let hook_root = root.clone();
        let hook_holder = Rc::clone(&holder);
        TEST_AFTER_PROFILE_LOCK_RELEASE.with(|cell| {
            *cell.borrow_mut() = Some(Box::new(move || {
                // Simulate another process opening the profile immediately
                // after the failed attempt releases its lock.
                let hook_context = safe_context(&hook_root);
                let session = open_testbed_profile(&hook_profile, &hook_context)
                    .expect("another holder opens after release");
                let new_file = session.paths.data.join("new-holder.txt");
                fs::write(&new_file, "owned by new holder").expect("write holder file");
                *hook_holder.borrow_mut() = Some(session);
            }));
        });
        let (resolved, _) =
            canonical_profile_path(&profile, &context.cwd).expect("resolve profile");
        TEST_FAIL_PREPARE_LAYOUT.with(|cell| *cell.borrow_mut() = Some(resolved));
        let error = open_testbed_profile(&profile, &context)
            .err()
            .expect("injected layout failure");
        assert_eq!(error.exit_code, EXIT_INIT);

        let mut session = holder.borrow_mut().take().expect("new holder ran");
        let new_file = session.paths.data.join("new-holder.txt");
        assert_eq!(
            fs::read_to_string(&new_file).expect("new holder data must not be deleted"),
            "owned by new holder"
        );
        assert!(profile.join(PROFILE_MARKER).exists());
        session.lock.release();
        drop(session);
        fs::remove_dir_all(&root).ok();
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn rejects_directory_with_broad_windows_acl() {
        let root = temp_root("acl-broad");
        let dir = root.join("broad");
        create_private_directory(&dir).expect("create private dir");
        assert_private_directory(&dir).expect("initially private");
        // Keep the allowed owner/SYSTEM/Administrators ACEs but add Everyone.
        let sid = current_user_sid().expect("current user sid");
        let sddl =
            format!("D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
        apply_windows_sddl(&dir, &sddl).expect("apply broad DACL");
        let error = assert_private_directory(&dir).expect_err("broad ACL must be rejected");
        assert_eq!(error.exit_code, EXIT_INIT);
        assert_eq!(error.message, "profile directory permissions are too broad");
        fs::remove_dir_all(&root).ok();
    }
}
