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
// Give it only the metadata. Never relocate media, even for fast-start files;
// for DASH fragmented MP4 (`moov(mvex)` preceding fragments with relative
// `tfhd` offsets), rewrite `moov` in place and stream the trailing fragments.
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
    fn validate_moof(source: &mut File, moof_start: u64, moof_size: u64) -> io::Result<()> {
        let moof_end = moof_start + moof_size;
        let mut pos = moof_start + 8;
        while pos < moof_end {
            source.seek(SeekFrom::Start(pos))?;
            let (size, kind) = header(source, moof_end - pos)?;
            if kind == *b"traf" {
                let traf_end = pos + size;
                let mut tpos = pos + 8;
                let mut saw_tfhd = false;
                while tpos < traf_end {
                    source.seek(SeekFrom::Start(tpos))?;
                    let (tsize, tkind) = header(source, traf_end - tpos)?;
                    if tkind == *b"tfhd" {
                        if tsize < 16 {
                            return Err(invalid());
                        }
                        let mut ver_flags = [0u8; 4];
                        source.read_exact(&mut ver_flags)?;
                        let flags =
                            u32::from_be_bytes([0, ver_flags[1], ver_flags[2], ver_flags[3]]);
                        if (flags & 0x000001) != 0 {
                            return Err(invalid());
                        }
                        saw_tfhd = true;
                    }
                    tpos += tsize;
                }
                if !saw_tfhd {
                    return Err(invalid());
                }
            }
            pos += size;
        }
        Ok(())
    }
    fn has_movie_chunk_offsets(movie: &[u8]) -> io::Result<bool> {
        fn walk(mut slice: &[u8], path: &[&[u8; 4]]) -> io::Result<bool> {
            while !slice.is_empty() {
                let mut reader = slice;
                let (n, kind) = header(&mut reader, slice.len() as u64)?;
                let body = &slice[8..n as usize];
                if path.is_empty() {
                    if kind == *b"stco" || kind == *b"co64" {
                        if body.len() < 8 {
                            return Err(invalid());
                        }
                        let count = u32::from_be_bytes([body[4], body[5], body[6], body[7]]);
                        if count != 0 {
                            return Ok(true);
                        }
                    }
                } else if kind == *path[0] && walk(body, &path[1..])? {
                    return Ok(true);
                }
                slice = &slice[n as usize..];
            }
            Ok(false)
        }
        walk(movie, &[b"trak", b"mdia", b"minf", b"stbl"])
    }
    fn write_movie(
        target: &mut File,
        movie_size: u64,
        movie: &[u8],
        rewritten: &[u8],
    ) -> io::Result<()> {
        target.write_all(&(movie_size as u32).to_be_bytes())?;
        target.write_all(b"moov")?;
        let mut rest = movie;
        while !rest.is_empty() {
            let mut reader = rest;
            let (n, key) = header(&mut reader, rest.len() as u64)?;
            if key != *b"udta" {
                target.write_all(&rest[..n as usize])?;
            }
            rest = &rest[n as usize..];
        }
        target.write_all(rewritten)
    }

    let len = source.metadata()?.len();
    let (prefix, kind) = header(source, len)?;
    if kind != *b"ftyp" || prefix > 65536 {
        return Err(invalid());
    }
    let mut pos = prefix;
    let mut movie = None;
    let mut first_payload = None;
    let mut has_fragment = false;
    let mut has_moof = false;
    while pos < len {
        source.seek(SeekFrom::Start(pos))?;
        let (size, kind) = header(source, len - pos)?;
        match &kind {
            b"moov" if movie.is_none() && size <= MAX_MP4_MOVIE => movie = Some((pos, size)),
            b"moof" => {
                if movie.is_none() {
                    return Err(invalid());
                }
                first_payload.get_or_insert(pos);
                has_fragment = true;
                has_moof = true;
                validate_moof(source, pos, size)?;
            }
            b"sidx" | b"styp" => {
                first_payload.get_or_insert(pos);
                has_fragment = true;
            }
            b"mdat" => {
                first_payload.get_or_insert(pos);
            }
            b"free" | b"skip" | b"wide" => (),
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
    let mut has_mvex = false;
    while !rest.is_empty() {
        let mut reader = rest;
        let (n, key) = header(&mut reader, rest.len() as u64)?;
        if key == *b"mvex" {
            has_mvex = true;
        }
        if key == *b"udta" && user.replace(&rest[..n as usize]).is_some() {
            return Err(invalid());
        }
        rest = &rest[n as usize..];
    }
    let fragmented = has_mvex || has_fragment;
    if fragmented
        && (!has_mvex
            || !has_moof
            || !first_payload.is_some_and(|first| start + size <= first)
            || has_movie_chunk_offsets(&movie)?)
    {
        return Err(invalid());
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
    if fragmented {
        if io::copy(&mut Read::take(&mut *source, start), target)? != start {
            return Err(invalid());
        }
        write_movie(target, movie_size, &movie, rewritten)?;
        source.seek(SeekFrom::Start(start + size))?;
        let tail = len - (start + size);
        if io::copy(&mut Read::take(&mut *source, tail), target)? != tail {
            return Err(invalid());
        }
        return Ok(());
    }
    let copy = if start + size == len { start } else { len };
    if io::copy(&mut Read::take(&mut *source, copy), target)? != copy {
        return Err(invalid());
    }
    if copy == len {
        target.seek(SeekFrom::Start(start + 4))?;
        target.write_all(b"free")?;
        target.seek(SeekFrom::Start(copy))?;
    }
    write_movie(target, movie_size, &movie, rewritten)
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

    fn mp4_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + body.len());
        out.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }

    fn mp4_full_box(kind: &[u8; 4], version: u8, flags: u32, body: &[u8]) -> Vec<u8> {
        let mut payload = Vec::with_capacity(4 + body.len());
        let f = flags.to_be_bytes();
        payload.extend_from_slice(&[version, f[1], f[2], f[3]]);
        payload.extend_from_slice(body);
        mp4_box(kind, &payload)
    }

    /// Minimal Bilibili-style DASH Fragmented MP4:
    /// `[ftyp(iso5/dash)][moov(mvhd, trak(stbl/stco), mvex)][sidx][moof(mfhd, traf/tfhd)][mdat]`
    fn minimal_dash_fmp4(tfhd_flags: u32, stco_entries: &[u32]) -> (Vec<u8>, Vec<u8>) {
        // ftyp: major=iso5, minor=512, compat=[iso5, iso6, mp41, dash]
        let mut ftyp_body = Vec::new();
        ftyp_body.extend_from_slice(b"iso5");
        ftyp_body.extend_from_slice(&512u32.to_be_bytes());
        ftyp_body.extend_from_slice(b"iso5iso6mp41dash");
        let ftyp = mp4_box(b"ftyp", &ftyp_body);

        // mvhd v0 (96 bytes after version+flags)
        let mut mvhd_body = vec![0u8; 96];
        mvhd_body[8..12].copy_from_slice(&44_100u32.to_be_bytes()); // timescale
        mvhd_body[16..20].copy_from_slice(&0x0001_0000u32.to_be_bytes()); // rate 1.0
        mvhd_body[20..22].copy_from_slice(&0x0100u16.to_be_bytes()); // volume 1.0
        mvhd_body[32..36].copy_from_slice(&0x0001_0000u32.to_be_bytes()); // matrix[0]
        mvhd_body[48..52].copy_from_slice(&0x0001_0000u32.to_be_bytes()); // matrix[4]
        mvhd_body[64..68].copy_from_slice(&0x4000_0000u32.to_be_bytes()); // matrix[8]
        mvhd_body[92..96].copy_from_slice(&2u32.to_be_bytes()); // next_track_ID
        let mvhd = mp4_full_box(b"mvhd", 0, 0, &mvhd_body);

        // trak -> tkhd + mdia(mdhd, hdlr(soun), minf(smhd, stbl(stsd, stts, stsc, stsz, stco)))
        let mut tkhd_body = vec![0u8; 80];
        tkhd_body[8..12].copy_from_slice(&1u32.to_be_bytes()); // track_ID = 1
        tkhd_body[32..34].copy_from_slice(&0x0100u16.to_be_bytes()); // volume
        let tkhd = mp4_full_box(b"tkhd", 0, 3, &tkhd_body);

        let mut mdhd_body = vec![0u8; 20];
        mdhd_body[8..12].copy_from_slice(&44_100u32.to_be_bytes()); // timescale
        let mdhd = mp4_full_box(b"mdhd", 0, 0, &mdhd_body);

        let mut hdlr_body = vec![0u8; 21];
        hdlr_body[4..8].copy_from_slice(b"soun");
        let hdlr = mp4_full_box(b"hdlr", 0, 0, &hdlr_body);

        let smhd = mp4_full_box(b"smhd", 0, 0, &[0u8; 4]);
        let stsd = mp4_full_box(b"stsd", 0, 0, &0u32.to_be_bytes());
        let stts = mp4_full_box(b"stts", 0, 0, &0u32.to_be_bytes());
        let stsc = mp4_full_box(b"stsc", 0, 0, &0u32.to_be_bytes());
        let stsz = mp4_full_box(b"stsz", 0, 0, &[0u8; 8]);
        let mut stco_body = Vec::new();
        stco_body.extend_from_slice(&(stco_entries.len() as u32).to_be_bytes());
        for offset in stco_entries {
            stco_body.extend_from_slice(&offset.to_be_bytes());
        }
        let stco = mp4_full_box(b"stco", 0, 0, &stco_body);
        let stbl = mp4_box(b"stbl", &[stsd, stts, stsc, stsz, stco].concat());
        let minf = mp4_box(b"minf", &[smhd, stbl].concat());
        let mdia = mp4_box(b"mdia", &[mdhd, hdlr, minf].concat());
        let trak = mp4_box(b"trak", &[tkhd, mdia].concat());

        // mvex -> trex
        let mut trex_body = Vec::new();
        trex_body.extend_from_slice(&1u32.to_be_bytes()); // track_ID
        trex_body.extend_from_slice(&1u32.to_be_bytes()); // default_sample_description_index
        trex_body.extend_from_slice(&1024u32.to_be_bytes()); // default_sample_duration
        trex_body.extend_from_slice(&0u32.to_be_bytes()); // default_sample_size
        trex_body.extend_from_slice(&0u32.to_be_bytes()); // default_sample_flags
        let trex = mp4_full_box(b"trex", 0, 0, &trex_body);
        let mvex = mp4_box(b"mvex", &trex);

        let moov = mp4_box(b"moov", &[mvhd, trak, mvex].concat());

        // Fragment: moof(mfhd, traf(tfhd, trun)) + mdat
        let mfhd = mp4_full_box(b"mfhd", 0, 0, &1u32.to_be_bytes());
        let mut tfhd_body = Vec::new();
        tfhd_body.extend_from_slice(&1u32.to_be_bytes()); // track_ID
        if (tfhd_flags & 0x000001) != 0 {
            tfhd_body.extend_from_slice(&0u64.to_be_bytes()); // base_data_offset
        }
        let tfhd = mp4_full_box(b"tfhd", 0, tfhd_flags, &tfhd_body);
        let trun = mp4_full_box(b"trun", 0, 0, &0u32.to_be_bytes());
        let traf = mp4_box(b"traf", &[tfhd, trun].concat());
        let moof = mp4_box(b"moof", &[mfhd, traf].concat());
        let mdat = mp4_box(b"mdat", b"dash-aac-audio-payload");

        // sidx referencing [moof][mdat] relative to end of sidx (first_offset = 0)
        let mut sidx_body = Vec::new();
        sidx_body.extend_from_slice(&1u32.to_be_bytes()); // reference_ID
        sidx_body.extend_from_slice(&44_100u32.to_be_bytes()); // timescale
        sidx_body.extend_from_slice(&0u32.to_be_bytes()); // earliest_presentation_time
        sidx_body.extend_from_slice(&0u32.to_be_bytes()); // first_offset
        sidx_body.extend_from_slice(&0u16.to_be_bytes()); // reserved
        sidx_body.extend_from_slice(&1u16.to_be_bytes()); // reference_count
        sidx_body.extend_from_slice(&((moof.len() + mdat.len()) as u32).to_be_bytes());
        sidx_body.extend_from_slice(&1024u32.to_be_bytes()); // subsegment_duration
        sidx_body.extend_from_slice(&0x8000_0000u32.to_be_bytes()); // starts_with_SAP
        let sidx = mp4_full_box(b"sidx", 0, 0, &sidx_body);

        let tail = [sidx, moof, mdat].concat();
        let file = [ftyp, moov, tail.clone()].concat();
        (file, tail)
    }

    #[test]
    fn dash_fmp4_m4a_writes_tags_and_cover_while_preserving_fragments() {
        use lofty::file::TaggedFileExt;
        use lofty::probe::Probe;

        let directory =
            std::env::temp_dir().join(format!("bilimusic-tags-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let source_path = directory.join("dash.m4a");
        let target_path = directory.join("dash-tagged.m4a");
        let retagged_path = directory.join("dash-retagged.m4a");
        let (original, tail) = minimal_dash_fmp4(0x020000, &[]);
        std::fs::write(&source_path, &original).unwrap();
        let mut source = File::open(&source_path).unwrap();
        let mut target = create_target(&target_path);

        let written = write(
            &mut source,
            &mut target,
            "m4a",
            &TrackTags {
                title: "  兰亭序  ".into(),
                artist: Some("周杰伦".into()),
                album: Some("魔杰座".into()),
                comment: Some("BiliMusic · BV1dash · cid 42".into()),
                cover: Some(fixture_cover()),
            },
        )
        .unwrap();
        assert!(written);
        assert_eq!(std::fs::read(&source_path).unwrap(), original);

        let tagged_bytes = std::fs::read(&target_path).unwrap();
        assert!(
            tagged_bytes.ends_with(&tail),
            "trailing [sidx][moof][mdat] must be copied verbatim"
        );
        assert!(
            tagged_bytes.windows(4).any(|w| w == b"mvex"),
            "mvex atom must remain inside rewritten moov"
        );

        let tagged = Probe::open(&target_path)
            .unwrap()
            .guess_file_type()
            .unwrap()
            .read()
            .unwrap();
        let tag = tagged.primary_tag().expect("mp4 ilst tag");
        assert_eq!(tag.title().as_deref(), Some("兰亭序"));
        assert_eq!(tag.artist().as_deref(), Some("周杰伦"));
        assert_eq!(tag.album().as_deref(), Some("魔杰座"));
        assert_eq!(
            tag.comment().as_deref(),
            Some("BiliMusic · BV1dash · cid 42")
        );
        assert_eq!(tag.pictures().len(), 1);

        // Re-tagging a DASH fMP4 that already contains a udta box replaces tags cleanly.
        let mut second_source = File::open(&target_path).unwrap();
        let mut second_target = create_target(&retagged_path);
        assert!(
            write(
                &mut second_source,
                &mut second_target,
                "m4a",
                &TrackTags {
                    title: "稻香".into(),
                    artist: Some("周杰伦".into()),
                    album: None,
                    comment: None,
                    cover: None,
                },
            )
            .unwrap()
        );
        assert!(std::fs::read(&retagged_path).unwrap().ends_with(&tail));
        let retagged = Probe::open(&retagged_path)
            .unwrap()
            .guess_file_type()
            .unwrap()
            .read()
            .unwrap();
        assert_eq!(
            retagged.primary_tag().unwrap().title().as_deref(),
            Some("稻香")
        );
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn dash_fmp4_with_absolute_offsets_or_movie_stco_is_rejected() {
        let directory =
            std::env::temp_dir().join(format!("bilimusic-tags-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        for (name, (bytes, _)) in [
            ("abs-base-offset.m4a", minimal_dash_fmp4(0x000001, &[])),
            ("hybrid-stco.m4a", minimal_dash_fmp4(0x020000, &[128])),
        ] {
            let source_path = directory.join(name);
            let target_path = directory.join(format!("out-{name}"));
            std::fs::write(&source_path, &bytes).unwrap();
            let mut source = File::open(&source_path).unwrap();
            let mut target = create_target(&target_path);
            assert!(
                write(&mut source, &mut target, "m4a", &tags("歌名")).is_err(),
                "{name} must be rejected"
            );
            assert_eq!(target.metadata().unwrap().len(), 0);
            assert_eq!(std::fs::read(&source_path).unwrap(), bytes);
        }
        let _ = std::fs::remove_dir_all(&directory);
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
