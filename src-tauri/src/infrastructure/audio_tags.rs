//! Embedded tags for downloaded audio.
//!
//! Downloads keep the source container, so the writer only fills the tag that
//! container already carries: FLAC gets Vorbis comments, MP4 audio gets an
//! `ilst`, and MP3 gets ID3v2. Containers without a portable tag (video MP4,
//! raw AAC) are skipped instead of being renamed or remuxed, and FLAC packed in
//! MP4 is skipped too because rewriting that combination is not safe.
//!
//! Writing is best effort: the caller keeps the file when this fails, because a
//! download without tags is still usable.

use lofty::config::WriteOptions;
use lofty::picture::{Picture, PictureType};
use lofty::tag::{Accessor, Tag, TagExt, TagType};
use std::fs::File;
use std::io::{self, Seek, SeekFrom, Write};

/// Cover bytes fetched from the track metadata before the download finishes.
pub struct Cover {
    pub data: Vec<u8>,
}

/// The values written into a downloaded file's embedded tag.
pub struct TrackTags {
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub comment: Option<String>,
    pub cover: Option<Cover>,
}

/// Writes `tags` into a fresh target file, leaving `source` untouched.
///
/// The caller creates `target` exclusively (`create_new`) and owns it. The
/// source bytes are copied into `target`, tagged in place through the target
/// handle, and read back from that same handle before this reports success.
/// `Ok(false)` means the container has no tag this app writes and `target` is
/// left empty.
pub fn write(
    source: &mut File,
    target: &mut File,
    extension: &str,
    tags: &TrackTags,
) -> Result<bool, String> {
    let Some(tag_type) = tag_type_for(extension) else {
        return Ok(false);
    };
    let mut tag = Tag::new(tag_type);
    tag.set_title(tags.title.trim().to_owned());
    if let Some(artist) = clean(tags.artist.as_deref()) {
        tag.set_artist(artist);
    }
    if let Some(album) = clean(tags.album.as_deref()) {
        tag.set_album(album);
    }
    if let Some(comment) = clean(tags.comment.as_deref()) {
        tag.set_comment(comment);
    }
    if let Some(cover) = &tags.cover {
        // Unsupported image formats (WebP, for example) drop the cover only.
        let mut reader = cover.data.as_slice();
        if let Ok(mut picture) = Picture::from_reader(&mut reader) {
            picture.set_pic_type(PictureType::CoverFront);
            tag.push_picture(picture);
        }
    }
    source
        .seek(SeekFrom::Start(0))
        .map_err(|error| error.to_string())?;
    target
        .seek(SeekFrom::Start(0))
        .map_err(|error| error.to_string())?;
    if tag_type == TagType::Mp4Ilst {
        stream_mp4(source, target, &tag).map_err(|e| e.to_string())?;
    } else {
        io::copy(source, target).map_err(|error| error.to_string())?;
        target.flush().map_err(|error| error.to_string())?;
        target
            .seek(SeekFrom::Start(0))
            .map_err(|error| error.to_string())?;
        tag.save_to(&mut *target, WriteOptions::default())
            .map_err(|error| error.to_string())?;
    }
    target.flush().map_err(|error| error.to_string())?;
    target.sync_all().map_err(|error| error.to_string())?;
    verify(target, tag_type, tags)?;
    Ok(true)
}

// Fast-start keeps the original index as free space and appends a new one.
// Share its maximum size with the download staging reservation.
pub(crate) const MAX_MP4_MOVIE: u64 = 16 << 20;

// Lofty's MP4 writer materializes the whole input and rewrites chunk offsets.
// Give it only the metadata. Never relocate media, even for fast-start files.
fn stream_mp4(source: &mut File, target: &mut File, tag: &Tag) -> io::Result<()> {
    use std::io::{Cursor, Error, ErrorKind, Read};

    fn invalid() -> Error {
        Error::new(ErrorKind::InvalidData, "不支持的 M4A 结构")
    }
    fn header(r: &mut impl Read, remaining: u64) -> io::Result<(u64, [u8; 4])> {
        let mut buf = [0; 4];
        r.read_exact(&mut buf)?;
        let size = u32::from_be_bytes(buf) as u64;
        r.read_exact(&mut buf)?;
        if !(8..=remaining).contains(&size) {
            return Err(invalid());
        }
        Ok((size, buf))
    }
    let len = source.metadata()?.len();
    let (prefix, kind) = header(source, len)?;
    if kind != *b"ftyp" || prefix > 65536 {
        return Err(invalid());
    }
    let mut pos = prefix;
    let mut movie = None;
    while pos < len {
        source.seek(SeekFrom::Start(pos))?;
        let (size, kind) = header(source, len - pos)?;
        match &kind {
            b"moov" if movie.is_none() && size <= MAX_MP4_MOVIE => movie = Some((pos, size)),
            b"mdat" | b"free" | b"skip" | b"wide" => (),
            _ => return Err(invalid()),
        }
        pos += size;
    }
    let (start, size) = movie.ok_or_else(invalid)?;
    source.seek(SeekFrom::Start(start + 8))?;
    let mut movie = vec![0; size as usize - 8];
    source.read_exact(&mut movie)?;
    let mut rest = &movie[..];
    let mut user = None;
    while !rest.is_empty() {
        let mut reader = rest;
        let (n, key) = header(&mut reader, rest.len() as u64)?;
        if key == *b"mvex" {
            return Err(invalid());
        }
        if key == *b"udta" && user.replace(&rest[..n as usize]).is_some() {
            return Err(invalid());
        }
        rest = &rest[n as usize..];
    }
    let user = user.unwrap_or_default();
    source.rewind()?;
    let mut small = vec![0; prefix as usize];
    source.read_exact(&mut small)?;
    small.extend_from_slice(&(8 + user.len() as u32).to_be_bytes());
    small.extend_from_slice(b"moov");
    small.extend_from_slice(user);
    let mut cursor = Cursor::new(small);
    tag.save_to(&mut cursor, WriteOptions::default())
        .map_err(Error::other)?;
    let bytes = cursor.into_inner();
    let mut rewritten = &bytes[prefix as usize..];
    let avail = rewritten.len() as u64;
    let (n, key) = header(&mut rewritten, avail)?;
    if key != *b"moov" || n as usize != rewritten.len() + 8 || n > MAX_MP4_MOVIE {
        return Err(invalid());
    }
    let movie_size = size - user.len() as u64 + rewritten.len() as u64;
    if movie_size > MAX_MP4_MOVIE {
        return Err(invalid());
    }
    source.rewind()?;
    let copy = if start + size == len { start } else { len };
    if io::copy(&mut source.take(copy), target)? != copy {
        return Err(invalid());
    }
    if copy == len {
        target.seek(SeekFrom::Start(start + 4))?;
        target.write_all(b"free")?;
        target.seek(SeekFrom::Start(copy))?;
    }
    target.write_all(&(movie_size as u32).to_be_bytes())?;
    target.write_all(b"moov")?;
    let mut rest = &movie[..];
    while !rest.is_empty() {
        let mut reader = rest;
        let (n, key) = header(&mut reader, rest.len() as u64)?;
        if key != *b"udta" {
            target.write_all(&rest[..n as usize])?
        }
        rest = &rest[n as usize..];
    }
    target.write_all(rewritten)
}

/// Reads the rewritten file back so a container the writer damaged is never
/// used as the publication source.
fn verify(file: &mut File, tag_type: TagType, expected: &TrackTags) -> Result<(), String> {
    use lofty::file::TaggedFileExt;
    use lofty::probe::Probe;
    file.seek(SeekFrom::Start(0))
        .map_err(|error| error.to_string())?;
    let reader = std::io::BufReader::new(&mut *file);
    let file = Probe::new(reader)
        .guess_file_type()
        .map_err(|error| error.to_string())?
        .read()
        .map_err(|error| error.to_string())?;
    let tag = file
        .tag(tag_type)
        .or_else(|| file.primary_tag())
        .ok_or_else(|| "标签写入后无法读回".to_owned())?;
    let title = expected.title.trim();
    if !title.is_empty() && tag.title().as_deref() != Some(title) {
        return Err("标签写入后歌名不一致".to_owned());
    }
    if let Some(artist) = clean(expected.artist.as_deref())
        && tag.artist().as_deref() != Some(artist.as_str())
    {
        return Err("标签写入后歌手不一致".to_owned());
    }
    if let Some(album) = clean(expected.album.as_deref())
        && tag.album().as_deref() != Some(album.as_str())
    {
        return Err("标签写入后专辑不一致".to_owned());
    }
    Ok(())
}

/// Whether a downloaded container gets an embedded tag at all.
pub fn supported(extension: &str) -> bool {
    tag_type_for(extension).is_some()
}

/// Maps a downloaded container to the tag third-party players read.
fn tag_type_for(extension: &str) -> Option<TagType> {
    match extension.to_ascii_lowercase().as_str() {
        "flac" => Some(TagType::VorbisComments),
        "m4a" => Some(TagType::Mp4Ilst),
        "mp3" => Some(TagType::Id3v2),
        _ => None,
    }
}

fn clean(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tags(title: &str) -> TrackTags {
        TrackTags {
            title: title.to_owned(),
            artist: None,
            album: None,
            comment: None,
            cover: None,
        }
    }

    #[test]
    fn containers_map_to_the_tag_third_party_players_read() {
        assert_eq!(tag_type_for("flac"), Some(TagType::VorbisComments));
        assert_eq!(tag_type_for("m4a"), Some(TagType::Mp4Ilst));
        assert_eq!(tag_type_for("MP3"), Some(TagType::Id3v2));
        for skipped in ["mp4", "aac", "wav", ""] {
            assert_eq!(tag_type_for(skipped), None, "{skipped}");
        }
    }

    fn create_target(path: &std::path::Path) -> File {
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(path)
            .unwrap()
    }

    #[test]
    fn skipped_containers_keep_the_downloaded_bytes() {
        let directory =
            std::env::temp_dir().join(format!("bilimusic-tags-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let source_path = directory.join("sample.aac");
        let target_path = directory.join("tagged.aac");
        std::fs::write(&source_path, b"raw audio bytes").unwrap();
        let mut source = File::open(&source_path).unwrap();
        let mut target = create_target(&target_path);
        let written = write(&mut source, &mut target, "aac", &tags("歌名")).unwrap();
        assert!(!written);
        assert_eq!(std::fs::read(&source_path).unwrap(), b"raw audio bytes");
        assert_eq!(target.metadata().unwrap().len(), 0);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn failed_rewrite_keeps_the_downloaded_bytes() {
        let directory =
            std::env::temp_dir().join(format!("bilimusic-tags-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let source_path = directory.join("sample.m4a");
        let target_path = directory.join("tagged.m4a");
        let original = b"not an mp4 container".to_vec();
        std::fs::write(&source_path, &original).unwrap();
        let mut source = File::open(&source_path).unwrap();
        let mut target = create_target(&target_path);
        let error = write(&mut source, &mut target, "m4a", &tags("歌名")).unwrap_err();
        assert!(!error.is_empty());
        assert_eq!(std::fs::read(&source_path).unwrap(), original);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn fragmented_and_oversized_movies_reject_before_publication() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        for kind in [b"moof", b"moov"] {
            let path = dir.join("in");
            let mut data = b"\0\0\0\x10ftypM4A \0\0\0\0".to_vec();
            data.extend_from_slice(&((17u32 << 20).to_be_bytes()));
            data.extend_from_slice(kind);
            std::fs::write(&path, &data).unwrap();
            File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_len((17 << 20) + 16)
                .unwrap();
            let mut source = File::open(path).unwrap();
            let mut output = create_target(&dir.join(String::from_utf8_lossy(kind).as_ref()));
            assert!(write(&mut source, &mut output, "m4a", &tags("x")).is_err());
            assert_eq!(output.metadata().unwrap().len(), 0);
            assert_eq!(source.metadata().unwrap().len(), (17 << 20) + 16);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn blank_optional_fields_are_not_written() {
        assert_eq!(clean(Some("  歌名 ")), Some("歌名".into()));
        assert_eq!(clean(Some("   ")), None);
        assert_eq!(clean(None), None);
    }

    /// A minimal FLAC container: STREAMINFO plus a placeholder frame. It covers
    /// the metadata rewrite without committing real audio; decoding that audio is
    /// outside this test's scope.
    fn minimal_flac() -> Vec<u8> {
        let mut file = b"fLaC".to_vec();
        file.push(0x80); // last metadata block, STREAMINFO
        file.extend_from_slice(&[0, 0, 34]);
        file.extend_from_slice(&4096u16.to_be_bytes()); // min block size
        file.extend_from_slice(&4096u16.to_be_bytes()); // max block size
        file.extend_from_slice(&[0; 6]); // min/max frame size
        let packed: u64 = (44_100u64 << 44) | (1u64 << 41) | (15u64 << 36) | 44_100u64;
        file.extend_from_slice(&packed.to_be_bytes()); // rate, channels, depth, samples
        file.extend_from_slice(&[0; 16]); // MD5
        file.extend_from_slice(&[0xff, 0xf8, 0x69, 0x08, 0x00, 0x00]);
        file
    }

    fn fixture_cover() -> Cover {
        Cover {
            data: include_bytes!("../../tests/fixtures/tag-cover.png").to_vec(),
        }
    }

    #[test]
    fn flac_container_keeps_title_artist_album_and_cover() {
        use lofty::file::TaggedFileExt;
        use lofty::probe::Probe;

        let directory =
            std::env::temp_dir().join(format!("bilimusic-tags-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let source_path = directory.join("sample.flac");
        let target_path = directory.join("tagged.flac");
        std::fs::write(&source_path, minimal_flac()).unwrap();
        let mut source = File::open(&source_path).unwrap();
        let mut target = create_target(&target_path);

        let written = write(
            &mut source,
            &mut target,
            "flac",
            &TrackTags {
                title: "  晴天  ".into(),
                artist: Some("周杰伦".into()),
                album: Some("叶惠美".into()),
                comment: Some("BiliMusic · BV1test".into()),
                cover: Some(fixture_cover()),
            },
        )
        .unwrap();
        assert!(written);
        assert_eq!(std::fs::read(&source_path).unwrap(), minimal_flac());

        let tagged = Probe::open(&target_path)
            .unwrap()
            .guess_file_type()
            .unwrap()
            .read()
            .unwrap();
        let tag = tagged.primary_tag().expect("tag");
        assert_eq!(tag.title().as_deref(), Some("晴天"));
        assert_eq!(tag.artist().as_deref(), Some("周杰伦"));
        assert_eq!(tag.album().as_deref(), Some("叶惠美"));
        assert_eq!(tag.comment().as_deref(), Some("BiliMusic · BV1test"));
        let pictures = tag.pictures();
        assert_eq!(pictures.len(), 1);
        assert_eq!(pictures[0].pic_type(), PictureType::CoverFront);
        let _ = std::fs::remove_dir_all(&directory);
    }

    /// Container rewrite on files from a real encoder, both containers the
    /// download can produce.
    #[test]
    #[ignore = "requires BILIMUSIC_FFMPEG test executable"]
    fn real_encoded_containers_read_back_after_tagging() {
        use lofty::file::TaggedFileExt;
        use lofty::probe::Probe;

        let ffmpeg = std::env::var("BILIMUSIC_FFMPEG").expect("set BILIMUSIC_FFMPEG");
        let directory =
            std::env::temp_dir().join(format!("bilimusic-tags-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        for (name, codec) in [
            ("sample.flac", "flac"),
            ("sample.m4a", "aac"),
            ("head.m4a", "aac"),
        ] {
            let path = directory.join(name);
            let output = std::process::Command::new(&ffmpeg)
                .args([
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=997:duration=1",
                    "-ar",
                    "44100",
                    "-c:a",
                    codec,
                    "-y",
                ])
                .args(if name == "head.m4a" {
                    vec!["-movflags", "+faststart"]
                } else {
                    vec![]
                })
                .arg(&path)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let extension = path.extension().unwrap().to_str().unwrap();
            let target_path = directory.join(format!("{name}.tagged"));
            let mut source = File::open(&path).unwrap();
            let mut target = create_target(&target_path);
            let written = write(
                &mut source,
                &mut target,
                extension,
                &TrackTags {
                    title: "晴天".into(),
                    artist: Some("周杰伦".into()),
                    album: Some("叶惠美".into()),
                    comment: Some("BiliMusic · BV1test".into()),
                    cover: Some(fixture_cover()),
                },
            )
            .unwrap();
            assert!(written, "{name}");

            let tagged = Probe::open(&target_path)
                .unwrap()
                .guess_file_type()
                .unwrap()
                .read()
                .unwrap();
            let tag = tagged.primary_tag().expect(name);
            assert_eq!(tag.title().as_deref(), Some("晴天"), "{name}");
            assert_eq!(tag.artist().as_deref(), Some("周杰伦"), "{name}");
            assert_eq!(tag.pictures().len(), 1, "{name}");
        }
        let _ = std::fs::remove_dir_all(&directory);
    }
}
