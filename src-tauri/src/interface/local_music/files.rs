use super::repo::{AudioFile, ImportTrack, PREFIX};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use lofty::{
    config::ParseOptions,
    file::{AudioFile as _, TaggedFileExt},
    probe::Probe,
    tag::{Accessor, ItemKey},
};
use std::{
    fs,
    io::{self, Cursor, Read},
    path::{Path, PathBuf},
};

pub(super) const EXTENSIONS: &[&str] = &["mp3", "m4a", "flac", "aac", "wav", "ogg", "opus"];
const PICTURES: &[&str] = &["jpg", "jpeg", "png", "JPG", "JPEG", "PNG"];
const LYRICS: &[&str] = &["lrc", "LRC"];
const MAX_LYRICS: usize = 2_000_000;
const MAX_COVER: usize = 8 * 1024 * 1024;

pub(super) fn audio(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
}

fn regular(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0)
}

fn sidecar(path: &Path, extensions: &[&str]) -> Option<PathBuf> {
    extensions
        .iter()
        .map(|ext| path.with_extension(ext))
        .find(|p| regular(p))
}

fn limited(path: &Path, max: usize) -> Option<Vec<u8>> {
    if !regular(path) {
        return None;
    }
    let mut data = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(max as u64 + 1)
        .read_to_end(&mut data)
        .ok()?;
    (data.len() <= max).then_some(data)
}

pub(super) fn lyrics(path: &Path) -> Option<String> {
    if let Some(text) = sidecar(path, LYRICS)
        .and_then(|p| limited(&p, MAX_LYRICS))
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .filter(|s| !s.trim().is_empty())
    {
        return Some(text.trim_start_matches('\u{feff}').to_owned());
    }
    if !regular(path) {
        return None;
    }
    let tagged = Probe::open(path)
        .ok()?
        .options(
            ParseOptions::new()
                .read_cover_art(false)
                .read_properties(false),
        )
        .read()
        .ok()?;
    tagged
        .tags()
        .iter()
        .find_map(|tag| {
            tag.get_string(ItemKey::Lyrics)
                .or_else(|| tag.get_string(ItemKey::UnsyncLyrics))
        })
        .filter(|s| !s.trim().is_empty() && s.len() <= MAX_LYRICS)
        .map(str::to_owned)
}

// Decode baseline RGB JPEG at the nearest supported DCT scale. Unusual
// colour spaces, progressive scans and unsupported files keep image's decoder.
fn scaled_jpeg(bytes: &[u8]) -> Option<image::DynamicImage> {
    use jpeg_decoder::{CodingProcess, Decoder, PixelFormat};
    let mut decoder = Decoder::new(Cursor::new(bytes));
    decoder.set_max_decoding_buffer_size(64 * 1024 * 1024);
    decoder.read_info().ok()?;
    let info = decoder.info()?;
    if info.pixel_format != PixelFormat::RGB24
        || info.coding_process != CodingProcess::DctSequential
    {
        return None;
    }
    let (w, h) = decoder.scale(512, 512).ok()?;
    let rgb = image::RgbImage::from_raw(w.into(), h.into(), decoder.decode().ok()?)?;
    Some(image::DynamicImage::ImageRgb8(rgb))
}

fn thumbnail(bytes: &[u8]) -> Option<String> {
    if bytes.len() > MAX_COVER {
        return None;
    }
    let mut reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(6000);
    limits.max_image_height = Some(6000);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    use image::ImageDecoder;
    let jpeg = reader.format() == Some(image::ImageFormat::Jpeg);
    let mut decoder = reader.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    let raw = decoder.total_bytes();
    if w == 0 || h == 0 || w > 6000 || h > 6000 || raw > 64 * 1024 * 1024 {
        return None;
    }
    // At most two blocking jobs (local_music_cover). Only serialize two
    // expensive surfaces. Include source bytes and resize workspace.
    static LARGE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let temporary = raw + bytes.len() as u64 + u64::from(w) * u64::from(h) * 4;
    let _large = if temporary > 32 * 1024 * 1024 {
        Some(LARGE.lock().ok()?)
    } else {
        None
    };
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let scaled = if jpeg && w.max(h) >= 1024 {
        scaled_jpeg(bytes)
    } else {
        None
    };
    let mut decoded = match scaled {
        Some(image) => image,
        None => image::DynamicImage::from_decoder(decoder).ok()?,
    };
    decoded.apply_orientation(orientation);
    if decoded.color().has_alpha() {
        let mut png = Cursor::new(Vec::new());
        let size = decoded.width().max(decoded.height()).min(512);
        decoded
            .thumbnail(size, size)
            .write_to(&mut png, image::ImageFormat::Png)
            .ok()?;
        return Some(format!(
            "data:image/png;base64,{}",
            STANDARD.encode(png.into_inner())
        ));
    }
    let size = decoded.width().max(decoded.height()).min(512);
    let image = decoded.thumbnail(size, size).to_rgb8();
    let mut jpg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpg, 84)
        .encode_image(&image)
        .ok()?;
    Some(format!("data:image/jpeg;base64,{}", STANDARD.encode(jpg)))
}

pub(super) fn cover(path: &Path) -> Option<String> {
    if let Some(url) = sidecar(path, PICTURES)
        .and_then(|p| limited(&p, MAX_COVER))
        .and_then(|bytes| thumbnail(&bytes))
    {
        return Some(url);
    }
    if !regular(path) {
        return None;
    }
    let tagged = Probe::open(path)
        .ok()?
        .options(ParseOptions::new().read_properties(false))
        .read()
        .ok()?;
    tagged
        .tags()
        .iter()
        .flat_map(|tag| tag.pictures())
        .find_map(|picture| thumbnail(picture.data()))
}

fn fingerprint(path: &Path) -> io::Result<String> {
    use ring::digest::{Context, SHA256};
    let mut f = fs::File::open(path)?;
    let mut digest = Context::new(&SHA256);
    let mut buf = vec![0; 64 * 1024];
    loop {
        let count = f.read(&mut buf)?;
        if count == 0 {
            break;
        }
        digest.update(&buf[..count]);
    }
    Ok(STANDARD.encode(digest.finish().as_ref()))
}

pub(crate) fn private_root(data: &Path) -> PathBuf {
    data.join("local-music")
}

fn real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

pub(super) fn resolve(data: &Path, id: &str, file: &AudioFile) -> Option<PathBuf> {
    let path = Path::new(&file.path);
    if !audio(path) {
        return None;
    }
    if file.fingerprint.is_none() {
        return path.is_absolute().then(|| path.to_owned());
    }
    let key = uuid::Uuid::parse_str(id.strip_prefix(PREFIX)?)
        .ok()?
        .to_string();
    if file.path != format!("{key}.{}", path.extension()?.to_str()?) {
        return None;
    }
    let root = private_root(data);
    let dir = root.join(key);
    (real_dir(&root) && real_dir(&dir)).then(|| dir.join(path))
}

/// No recursive deletion or guesses based on a path prefix. Unexpected files
/// and copies changed outside the app are deliberately left alone.
pub(super) fn delete_copy(data: &Path, id: &str, file: &AudioFile) {
    let Some(expected) = file.fingerprint.as_deref() else {
        return;
    };
    let Some(path) = resolve(data, id, file) else {
        return;
    };
    if regular(&path)
        && fingerprint(&path).is_ok_and(|actual| actual == expected)
        && fs::remove_file(&path).is_ok()
    {
        for side in [sidecar(&path, LYRICS), sidecar(&path, PICTURES)]
            .into_iter()
            .flatten()
        {
            let _ = fs::remove_file(side);
        }
        if let Some(dir) = path.parent() {
            let _ = fs::remove_dir(dir);
        }
    }
}

// Roll back moves into a newly allocated private directory on failed import,
// duplicate audio or session change. Never own a path selected on desktop.
#[derive(Default)]
struct PendingFiles {
    dir: Option<PathBuf>,
    moved: Vec<PathBuf>,
}
impl Drop for PendingFiles {
    fn drop(&mut self) {
        if let Some(dir) = self.dir.take() {
            for path in &self.moved {
                let _ = fs::remove_file(path);
            }
            let _ = fs::remove_dir(dir);
        }
    }
}
pub(super) struct Pending {
    pub track: ImportTrack,
    files: PendingFiles,
}
impl Pending {
    pub fn commit(&mut self) {
        self.files.dir = None;
    }
}

pub(crate) fn filename_metadata(stem: &str) -> (&str, &str) {
    let stem = stem.trim();
    let rest = stem.trim_start_matches(|ch: char| ch.is_ascii_digit());
    let digits = stem.len() - rest.len();
    let numbered = (1..=3).contains(&digits) && rest.starts_with(['.', '、'])
        || digits == 2 && stem.starts_with('0') && rest.starts_with(' ');
    let stem = if numbered {
        rest.trim_start_matches([' ', '.', '、'])
    } else {
        stem
    };
    stem.split_once(" - ")
        .filter(|(artist, title)| !artist.trim().is_empty() && !title.trim().is_empty())
        .map(|(artist, title)| (title.trim(), artist.trim()))
        .unwrap_or((stem, ""))
}

pub(super) fn inspect(path: &Path, data: &Path, owned: bool) -> Option<Pending> {
    if !audio(path) || !regular(path) {
        return None;
    }
    let tagged = Probe::open(path)
        .ok()?
        .guess_file_type()
        .ok()?
        .read()
        .ok()?;
    let duration = tagged.properties().duration().as_secs_f64().round() as i64;
    let tag = tagged.primary_tag().or_else(|| tagged.first_tag());
    let stem = path.file_stem()?.to_string_lossy();
    let (file_title, file_artist) = filename_metadata(&stem);
    let field =
        |s: &str| (!s.trim().is_empty()).then(|| s.trim().chars().take(1000).collect::<String>());
    let title = tag
        .and_then(Accessor::title)
        .and_then(|v| field(&v))
        .or_else(|| field(file_title))?;
    let artist = tag
        .and_then(Accessor::artist)
        .and_then(|v| field(&v))
        .or_else(|| field(file_artist));
    let album = tag.and_then(Accessor::album).and_then(|v| field(&v));
    let picture = sidecar(path, PICTURES);
    let has_cover = picture.is_some() || tagged.tags().iter().any(|t| !t.pictures().is_empty());
    drop(tagged);
    let key = uuid::Uuid::new_v4().to_string();
    let id = format!("{PREFIX}{key}");
    let mut files = PendingFiles::default();
    let file = if owned {
        let hash = fingerprint(path).ok()?;
        let root = private_root(data);
        fs::create_dir_all(&root).ok()?;
        if !real_dir(&root) {
            return None;
        }
        let dir = root.join(&key);
        fs::create_dir(&dir).ok()?;
        files.dir = Some(dir.clone());
        let name = format!(
            "{}.{}",
            key,
            path.extension()?.to_str()?.to_ascii_lowercase()
        );
        let destination = dir.join(&name);
        fs::rename(path, &destination).ok()?;
        files.moved.push(destination.clone());
        for side in [picture, sidecar(path, LYRICS)].into_iter().flatten() {
            let out = destination.with_extension(side.extension()?);
            fs::rename(side, &out).ok()?;
            files.moved.push(out);
        }
        AudioFile {
            path: name,
            fingerprint: Some(hash),
        }
    } else {
        AudioFile {
            path: path.canonicalize().ok()?.to_str()?.to_owned(),
            fingerprint: None,
        }
    };
    Some(Pending {
        track: ImportTrack {
            id,
            file,
            title,
            artist,
            album,
            duration,
            has_cover,
        },
        files,
    })
}

#[cfg(test)]
mod cover_tests {
    use super::*;
    #[test]
    fn scale_preserves_aspect_colour_alpha_and_input_limits() {
        for (w, h) in [(2048, 1024), (512, 2048), (1024, 1024)] {
            let mut jpg = Vec::new();
            let rgb = image::RgbImage::from_pixel(w, h, image::Rgb([214_u8, 62, 36]));
            image::codecs::jpeg::JpegEncoder::new(&mut jpg)
                .encode_image(&rgb)
                .unwrap();
            let small = scaled_jpeg(&jpg).unwrap();
            assert!(small.width().max(small.height()) <= 512);
            let data = thumbnail(&jpg).unwrap();
            let thumb =
                image::load_from_memory(&STANDARD.decode(data.split_once(',').unwrap().1).unwrap())
                    .unwrap()
                    .into_rgb8();
            assert_eq!(thumb.width() * h, thumb.height() * w);
            assert!(thumb.get_pixel(1, 1)[0].abs_diff(214) < 4);
        }
        let mut png = Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(64, 32, image::Rgba([9_u8, 21, 37, 118]))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let data = thumbnail(png.get_ref()).unwrap();
        let raw = STANDARD
            .decode(data.strip_prefix("data:image/png;base64,").unwrap())
            .unwrap();
        assert_eq!(
            image::load_from_memory(&raw)
                .unwrap()
                .into_rgba8()
                .get_pixel(0, 0)[3],
            118
        );
        assert!(thumbnail(b"bad image").is_none());
        assert!(thumbnail(&vec![0; MAX_COVER + 1]).is_none());
    }
}
