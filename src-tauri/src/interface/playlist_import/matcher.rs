//! Rust song matching & ranking engine for external playlist imports (ARCH-02).
//!
//! Mirrors the identity-first scoring and acceptance criteria from
//! `playlistImportModel.ts` / `externalSongMatch.ts` / `songIdentity.ts`
//! so long-running playlist imports execute natively in Rust without holding
//! frontend JS workers or IndexedDB state.

use crate::infrastructure::providers::bilibili::{SearchItem, VideoPart, VideoParts, valid_bvid};
use crate::infrastructure::repositories::imported_entries::Song;
use crate::infrastructure::repositories::library::TrackInput;
use crate::infrastructure::repositories::song_recognition::UploaderAffinity;
use icu_normalizer::ComposingNormalizer;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum SongEdition {
    Live,
    Cover,
    Instrumental,
    Orchestral,
    Remix,
    Sped,
    Slowed,
    Remastered,
    Acoustic,
    Short,
    Cantonese,
    Mandarin,
}

#[derive(Debug, Clone)]
pub struct CandidateEvidence {
    pub bvid: String,
    pub cid: Option<i64>,
    pub page: Option<u32>,
    pub aid: Option<i64>,
    pub title: String,
    pub video_title: Option<String>,
    pub part_title: Option<String>,
    pub description: Option<String>,
    pub uploader_name: Option<String>,
    pub uploader_id: Option<i64>,
    pub cover_url: Option<String>,
    pub duration_seconds: Option<f64>,
    pub part_count: Option<usize>,
    pub details_verified: bool,
    pub play_count: Option<u64>,
    pub comment_count: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct ShortlistCandidate {
    pub item: SearchItem,
    pub decisive: bool,
}

struct Patterns {
    html_tag: Regex,
    html_num_entity: Regex,
    editions: Vec<(SongEdition, Regex)>,
    core_label_noise: Regex,
    core_suffix_noise: Regex,
    recording_label: Regex,
    featured_prefix: Regex,
    featured_tail: Regex,
    inst_orch_parens: Regex,
    ascii_parens: Regex,
    screen_record: Regex,
    mic_capture: Regex,
    hires: Regex,
    official: Regex,
    mv_tag: Regex,
    medley: Regex,
    quotes: Regex,
    work_prefix: Regex,
    soundtrack: Regex,
    year: Regex,
    bracket_tag: Regex,
    dash_pair: Regex,
    colon_pair: Regex,
    trailing_paren: Regex,
    presentation_noise: Regex,
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| Patterns {
        html_tag: Regex::new(r"<[^<>]*>").unwrap(),
        html_num_entity: Regex::new(r"(?i)&#(x[\da-f]+|\d+);").unwrap(),
        editions: vec![
            (
                SongEdition::Live,
                Regex::new(r"(?i)现场|演唱会|音乐会|\b(?:live|concert|the first take)\b").unwrap(),
            ),
            (
                SongEdition::Cover,
                Regex::new(r"(?i)翻唱|翻弹|歌ってみた|歌ってみました|弾いてみた|\bcover(?:ed)?\b")
                    .unwrap(),
            ),
            (
                SongEdition::Instrumental,
                Regex::new(r"(?i)伴奏|纯音乐|无人声|\b(?:instrumental|off[ -]?vocal|karaoke|inst)\b\.?")
                    .unwrap(),
            ),
            (
                SongEdition::Orchestral,
                Regex::new(r"(?i)管弦|交响|\b(?:orchestral|orchestra|orch)\b\.?").unwrap(),
            ),
            (
                SongEdition::Remix,
                Regex::new(r"(?i)混音|重混|\b(?:remix|dj)\b").unwrap(),
            ),
            (
                SongEdition::Sped,
                Regex::new(r"(?i)加速|\b(?:sped[ -]?up|nightcore)\b").unwrap(),
            ),
            (
                SongEdition::Slowed,
                Regex::new(r"(?i)降速|慢速|\bslowed\b").unwrap(),
            ),
            (
                SongEdition::Remastered,
                Regex::new(r"(?i)重制|重置|\bremaster(?:ed)?\b").unwrap(),
            ),
            (
                SongEdition::Acoustic,
                Regex::new(r"(?i)不插电|\bacoustic\b").unwrap(),
            ),
            (
                SongEdition::Short,
                Regex::new(r"(?i)片段|剪辑版|\b(?:short ver|tv size|tvサイズ)\b").unwrap(),
            ),
            (
                SongEdition::Cantonese,
                Regex::new(r"(?i)粤语|粵語|\bcantonese\b").unwrap(),
            ),
            (
                SongEdition::Mandarin,
                Regex::new(r"(?i)国语|國語|普通话|\bmandarin\b").unwrap(),
            ),
        ],
        core_label_noise: Regex::new(
            r"(?i)(?:^(?:official\s*|)(?:mv|audio|lyrics?|video))|(?:官方|无损|音质|字幕|\b[248]k\b)",
        )
        .unwrap(),
        core_suffix_noise: Regex::new(
            r"(?i)(?:\b(?:live|remix|instrumental|karaoke|cover|sped[ -]?up|slowed)\b|现场版|演唱会版|伴奏版|翻唱版|加速版|降速版)",
        )
        .unwrap(),
        recording_label: Regex::new(
            r"(?i)版本?|循环|\b(?:loop|demo|edit|mix|part|chapter|take|vol|version)\b",
        )
        .unwrap(),
        featured_prefix: Regex::new(r"(?i)^\s*(?:feat\.?|ft\.?|featuring)\s").unwrap(),
        featured_tail: Regex::new(r"(?i)\s(?:feat\.?|ft\.?|featuring)\s.+$").unwrap(),
        inst_orch_parens: Regex::new(r"(?i)[（(][^（(）)]*\b(?:inst|orch)\b\.?[^（(）)]*[）)]")
            .unwrap(),
        ascii_parens: Regex::new(r"[（(]([A-Za-z.\s]+)[）)]").unwrap(),
        screen_record: Regex::new(r"(?i)录屏|屏幕录制|\bscreen\s*record").unwrap(),
        mic_capture: Regex::new(r"(?i)麦克风.{0,12}(?:现场收录|收音)|外放录制").unwrap(),
        hires: Regex::new(
            r"(?i)(?:\bhi[- ]?res\b|\bflac\b|\b24\s*bit\b|无损(?:音质|音频|flac)?|母带|杜比全景声|\bdolby\s*atmos\b)",
        )
        .unwrap(),
        official: Regex::new(r"(?i)官方|\bofficial\b").unwrap(),
        mv_tag: Regex::new(r"(?i)\bMV\b|音乐录影带").unwrap(),
        medley: Regex::new(r"(?i)串烧|连唱|\b(?:medley|mashup)\b").unwrap(),
        quotes: Regex::new(r"《([^《》]+)》|「([^「」]+)」|“([^“”]+)”").unwrap(),
        work_prefix: Regex::new(
            r"(?:动画|動漫|动漫|番剧|电影|電影|电视剧|電視劇|游戏|遊戲|漫画|專輯|专辑)[\s:：]*$",
        )
        .unwrap(),
        soundtrack: Regex::new(r"主[题題]曲|片[头頭]曲|片尾曲|插曲").unwrap(),
        year: Regex::new(r"(?:19|20)\d{2}").unwrap(),
        bracket_tag: Regex::new(r"【[^【】]*】|\[[^\[\]]*\]").unwrap(),
        dash_pair: Regex::new(r"^(.+?)\s*[-–—]\s*(.+)$").unwrap(),
        colon_pair: Regex::new(r"^([^:：]{1,40})[:：]\s*(\S.*)$").unwrap(),
        trailing_paren: Regex::new(r"^(.+?)\s*[（(]([^()（）]+)[）)]$").unwrap(),
        presentation_noise: Regex::new(
            r"(?i)^(?:官方|无损|音质|高音质|高清|超清|纯享|完整|完整版|歌词|字幕|歌词版|字幕版|原声|音乐|歌曲|歌单|合集|专辑|现场|翻唱|伴奏|纯音乐|试听|推荐|收藏|循环|单曲循环|单曲|录音室|母带|原唱|演唱|主题曲|片头曲|片尾曲|插曲|影视|电影|动画|动漫|番剧|游戏|mv|official|audio|video|lyric|lyrics|hi[- ]?res|flac|mp3|wav|ost|hd|hq|4k|2k|8k|60fps|1080p|pv|op|ed|bgm|\d+p|\d+k|[\d.\s/|+_-]+)+$",
        )
        .unwrap(),
    })
}

pub fn build_uploader_affinity_map(items: &[UploaderAffinity]) -> HashMap<String, u64> {
    let mut map = HashMap::new();
    for item in items {
        if item.uploader_id > 0 && item.music_plays > 0 {
            map.insert(format!("id:{}", item.uploader_id), item.music_plays);
        }
        let compact_name = song_text_identity(&item.uploader_name);
        if !compact_name.is_empty() && item.music_plays > 0 {
            map.entry(format!("name:{compact_name}"))
                .and_modify(|value| *value = (*value).max(item.music_plays))
                .or_insert(item.music_plays);
        }
    }
    map
}

fn decode_song_text(text: &str) -> String {
    let p = patterns();
    let without_tags = p.html_tag.replace_all(text, " ");
    let decoded_num = p
        .html_num_entity
        .replace_all(&without_tags, |caps: &regex::Captures<'_>| {
            let code = &caps[1];
            let parsed = if code.starts_with(['x', 'X']) {
                u32::from_str_radix(&code[1..], 16).ok()
            } else {
                code.parse::<u32>().ok()
            };
            parsed
                .and_then(char::from_u32)
                .map(|c| c.to_string())
                .unwrap_or_else(|| " ".to_owned())
        });
    let out = decoded_num
        .replace("&amp;", "&")
        .replace("&AMP;", "&")
        .replace("&quot;", "\"")
        .replace("&QUOT;", "\"")
        .replace("&apos;", "'")
        .replace("&APOS;", "'")
        .replace("&lt;", "<")
        .replace("&LT;", "<")
        .replace("&gt;", ">")
        .replace("&GT;", ">")
        .replace("&nbsp;", " ")
        .replace("&NBSP;", " ");
    ComposingNormalizer::new_nfkc().normalize(&out).into_owned()
}

fn readable_song_text(text: &str) -> String {
    decode_song_text(text).to_lowercase()
}

fn simplify_zh(text: &str) -> String {
    text.chars().map(super::t2s_table::simplify_char).collect()
}

fn song_words(text: &str) -> String {
    let lower = simplify_zh(&readable_song_text(text));
    let mut result = String::with_capacity(lower.len());
    let mut in_space = true;
    for ch in lower.chars() {
        if ch.is_alphanumeric() {
            result.push(ch);
            in_space = false;
        } else if !in_space {
            result.push(' ');
            in_space = true;
        }
    }
    result.trim().to_owned()
}

fn song_text_identity(text: &str) -> String {
    song_words(text).replace(' ', "")
}

fn replace_title_labels(
    text: &str,
    opening: &[char],
    closing: &[char],
    mut replace: impl FnMut(&str, &str) -> String,
) -> String {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut out = String::with_capacity(text.len());
    let mut label_start: Option<usize> = None;
    let mut chunk_start = 0usize;
    for (byte_idx, ch) in chars {
        if label_start.is_none() {
            if opening.contains(&ch) {
                label_start = Some(byte_idx);
            }
            continue;
        }
        if !closing.contains(&ch) {
            continue;
        }
        let start = label_start.take().unwrap();
        let end = byte_idx + ch.len_utf8();
        let first_len = text[start..].chars().next().map_or(1, char::len_utf8);
        let whole = &text[start..end];
        let label = &text[start + first_len..byte_idx];
        out.push_str(&text[chunk_start..start]);
        out.push_str(&replace(whole, label));
        chunk_start = end;
    }
    out.push_str(&text[chunk_start..]);
    out
}

fn song_editions(text: &str) -> HashSet<SongEdition> {
    let readable = simplify_zh(&readable_song_text(text));
    patterns()
        .editions
        .iter()
        .filter(|(_, re)| re.is_match(&readable))
        .map(|(edition, _)| *edition)
        .collect()
}

fn song_version_conflict(left: &str, right: &str) -> bool {
    song_editions(left) != song_editions(right)
}

fn core_song_title(text: &str) -> String {
    let p = patterns();
    let readable = readable_song_text(text);
    let stripped = replace_title_labels(
        &readable,
        &['（', '(', '【', '['],
        &['）', ')', '】', ']'],
        |whole, label| {
            let is_edition = p.editions.iter().any(|(_, re)| re.is_match(label));
            if is_edition || p.core_label_noise.is_match(label) {
                " ".to_owned()
            } else {
                whole.to_owned()
            }
        },
    );
    p.core_suffix_noise
        .replace_all(&stripped, " ")
        .trim()
        .to_owned()
}

fn contains_song_title(candidate: &str, title: &str) -> bool {
    let phrase = song_words(title);
    if phrase.is_empty() {
        return false;
    }
    if phrase.is_ascii() {
        let hay = format!(" {} ", song_words(candidate));
        let needle = format!(" {phrase} ");
        return hay.contains(&needle);
    }
    let hay = song_text_identity(candidate);
    let needle = song_text_identity(title);
    !needle.is_empty() && hay.contains(&needle)
}

fn edit_similarity(a: &str, b: &str) -> f64 {
    let left: Vec<char> = song_text_identity(a).chars().take(160).collect();
    let right: Vec<char> = song_text_identity(b).chars().take(160).collect();
    if left.is_empty() || right.is_empty() {
        return 0.0;
    }
    let mut previous: Vec<usize> = (0..=right.len()).collect();
    let mut current = vec![0usize; right.len() + 1];
    for (i, lc) in left.iter().enumerate() {
        current[0] = i + 1;
        for (j, rc) in right.iter().enumerate() {
            let cost = usize::from(lc != rc);
            current[j + 1] = (current[j] + 1)
                .min(previous[j + 1] + 1)
                .min(previous[j] + cost);
        }
        std::mem::swap(&mut previous, &mut current);
    }
    1.0 - (previous[right.len()] as f64) / (left.len().max(right.len()) as f64)
}

fn primary_song_title(title: &str) -> String {
    let p = patterns();
    let decoded = decode_song_text(title);
    let cleaned = replace_title_labels(&decoded, &['('], &[')'], |whole, label| {
        let main = decoded.replace(whole, "");
        let translated = label.is_ascii() && !main.is_ascii();
        let featured = p.featured_prefix.is_match(label);
        if song_editions(label).is_empty()
            && (featured || (!p.recording_label.is_match(label) && translated))
        {
            " ".to_owned()
        } else {
            whole.to_owned()
        }
    });
    let no_feat = p.featured_tail.replace(&cleaned, "");
    no_feat.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn import_keyword(song: &Song, simple: bool) -> String {
    let p = patterns();
    let base = primary_song_title(&song.title);
    let without_inst = p.inst_orch_parens.replace_all(&base, "");
    let cleaned = p
        .ascii_parens
        .replace_all(&without_inst, |caps: &regex::Captures<'_>| {
            let label = &caps[1];
            if !song_editions(label).is_empty() {
                caps[0].to_owned()
            } else {
                String::new()
            }
        });
    let primary = cleaned.trim();
    if simple {
        primary.to_owned()
    } else if let Some(artist) = song.artists.first().filter(|a| !a.trim().is_empty()) {
        format!("{primary} {}", artist.trim()).trim().to_owned()
    } else {
        primary.to_owned()
    }
}

pub fn import_keywords(song: &Song) -> Vec<String> {
    let primary = import_keyword(song, false);
    let fallback = import_keyword(song, true);
    let mut result = Vec::new();
    if !primary.is_empty() {
        result.push(primary);
    }
    if !fallback.is_empty() && !result.contains(&fallback) {
        result.push(fallback);
    }
    result
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TitleEvidence {
    Exact,
    Fuzzy,
}

struct RankedCandidate {
    candidate: CandidateEvidence,
    score: f64,
    title_evidence: TitleEvidence,
    automatic_eligible: bool,
    duration_difference: Option<f64>,
    capture_penalty: f64,
    version_conflict: bool,
    identity_conflict: bool,
    artist_score: f64,
}

fn source_titles(song: &Song) -> Vec<String> {
    let mut titles = Vec::new();
    let primary = core_song_title(&song.title);
    if !primary.is_empty() {
        titles.push(primary);
    }
    let clean = primary_song_title(&song.title);
    let clean_core = core_song_title(&clean);
    if !clean_core.is_empty() && !titles.contains(&clean_core) {
        titles.push(clean_core);
    }
    for alias in &song.aliases {
        let alias_core = core_song_title(alias);
        if !alias_core.is_empty() && !titles.contains(&alias_core) {
            titles.push(alias_core);
        }
    }
    titles
}

fn publication_bonus(artist_hits: usize, official: bool, mv_tag: bool) -> f64 {
    if artist_hits == 0 {
        return 0.0;
    }
    if official {
        3.5
    } else if mv_tag {
        2.0
    } else {
        0.0
    }
}

fn hires_bonus(eligible: bool, mentioned: bool, plays: u64, comments: u64) -> f64 {
    if !eligible || !mentioned {
        return 0.0;
    }
    if plays >= 2_000 || comments >= 10 {
        3.5
    } else if plays >= 500 {
        1.5
    } else {
        0.0
    }
}

fn cold_upload_penalty(has_popular: bool, conflict: bool, plays: u64, comments: u64) -> f64 {
    if !has_popular || conflict {
        return 0.0;
    }
    if plays < 500 && comments < 3 {
        10.0
    } else if plays < 2_000 && comments < 5 {
        5.0
    } else {
        0.0
    }
}

fn clean_explicit_artist_candidate(raw: &str) -> Option<String> {
    let p = patterns();
    let stripped = p.bracket_tag.replace_all(raw, " ");
    let trimmed = stripped
        .trim()
        .trim_matches(|c: char| {
            matches!(
                c,
                '-' | '–' | '—' | ':' | '：' | '|' | '丨' | '/' | '·' | ',' | '，' | ' '
            )
        })
        .trim();
    if trimmed.is_empty() || trimmed.chars().count() > 28 {
        return None;
    }
    let folded = simplify_zh(&readable_song_text(trimmed));
    if folded.is_empty()
        || p.presentation_noise.is_match(&folded)
        || p.core_label_noise.is_match(&folded)
        || p.recording_label.is_match(&folded)
        || p.hires.is_match(&folded)
        || !song_editions(trimmed).is_empty()
    {
        return None;
    }
    let id = song_text_identity(trimmed);
    if id.is_empty() || id.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(trimmed.to_owned())
}

/// Extracts explicit artist attributions paired with the matched song title
/// inside a candidate video title (e.g. `歌手《歌名》`, `歌手 - 歌名`,
/// `歌名 - 歌手`, `歌手：歌名`, `歌名（歌手）`), ignoring presentation tags.
fn extract_explicit_artists(title: &str, wanted_titles: &[String]) -> Vec<String> {
    let p = patterns();
    let decoded = decode_song_text(title);
    let mut found = Vec::new();
    let matches_wanted = |segment: &str| {
        let core = core_song_title(segment);
        wanted_titles
            .iter()
            .any(|wanted| contains_song_title(&core, wanted))
    };

    // 1. Quoted song titles: `歌手《歌名》`, `《歌名》- 歌手`, `《歌名》原唱：歌手`.
    for cap in p.quotes.captures_iter(&decoded) {
        let Some(whole) = cap.get(0) else {
            continue;
        };
        let Some(inner) = cap.get(1).or_else(|| cap.get(2)).or_else(|| cap.get(3)) else {
            continue;
        };
        if !matches_wanted(inner.as_str()) {
            continue;
        }
        let before = &decoded[..whole.start()];
        let prefix_start = before.floor_char_boundary(before.len().saturating_sub(36));
        if p.work_prefix.is_match(&before[prefix_start..]) {
            continue;
        }
        if let Some(artist) = clean_explicit_artist_candidate(before) {
            found.push(artist);
        }
        let after = decoded[whole.end()..].trim();
        let after_cleaned = after
            .strip_prefix("原唱")
            .or_else(|| after.strip_prefix("演唱"))
            .unwrap_or(after);
        if after.starts_with(['-', '–', '—', ':', '：', '|', '丨'])
            || after.starts_with("原唱")
            || after.starts_with("演唱")
        {
            let head = after_cleaned
                .trim_start_matches(['-', '–', '—', ':', '：', '|', '丨', ' '])
                .split(['【', '[', '(', '（', '|', '丨'])
                .next()
                .unwrap_or("");
            if let Some(artist) = clean_explicit_artist_candidate(head) {
                found.push(artist);
            }
        }
    }

    // 2. Dash / colon / trailing paren pairs after stripping presentation brackets.
    let cleaned = p.bracket_tag.replace_all(&decoded, " ");
    let cleaned = cleaned.trim();
    if let Some(cap) = p.dash_pair.captures(cleaned) {
        let left = cap.get(1).map_or("", |m| m.as_str().trim());
        let right = cap.get(2).map_or("", |m| m.as_str().trim());
        let left_matches = matches_wanted(left);
        let right_matches = matches_wanted(right);
        if right_matches && !left_matches {
            if let Some(artist) = clean_explicit_artist_candidate(left) {
                found.push(artist);
            }
        } else if left_matches && !right_matches {
            let right_head = right.split(['(', '（', '|', '丨']).next().unwrap_or(right);
            if let Some(artist) = clean_explicit_artist_candidate(right_head) {
                found.push(artist);
            }
        }
    } else if let Some(cap) = p.colon_pair.captures(cleaned) {
        let left = cap.get(1).map_or("", |m| m.as_str().trim());
        let right = cap.get(2).map_or("", |m| m.as_str().trim());
        if matches_wanted(right)
            && !matches_wanted(left)
            && let Some(artist) = clean_explicit_artist_candidate(left)
        {
            found.push(artist);
        }
    } else if let Some(cap) = p.trailing_paren.captures(cleaned) {
        let main_part = cap.get(1).map_or("", |m| m.as_str().trim());
        let paren = cap.get(2).map_or("", |m| m.as_str().trim());
        if matches_wanted(main_part)
            && !matches_wanted(paren)
            && let Some(artist) = clean_explicit_artist_candidate(paren)
        {
            found.push(artist);
        }
    }

    found
}

fn rank_candidates(
    song: &Song,
    candidates: &[CandidateEvidence],
    affinities: &HashMap<String, u64>,
) -> Vec<RankedCandidate> {
    let p = patterns();
    let wanted_titles = source_titles(song);
    if wanted_titles.is_empty() {
        return Vec::new();
    }
    let artists: Vec<&str> = song
        .artists
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let resolved_bvids: HashSet<&str> = candidates
        .iter()
        .filter(|c| c.details_verified)
        .map(|c| c.bvid.as_str())
        .collect();
    let mut unique: HashMap<String, CandidateEvidence> = HashMap::new();
    for c in candidates {
        if !c.details_verified && resolved_bvids.contains(c.bvid.as_str()) {
            continue;
        }
        let key = format!("{}:{}", c.bvid, c.cid.unwrap_or(0));
        if !unique.contains_key(&key) || c.details_verified {
            unique.insert(key, c.clone());
        }
    }

    struct ScoredRaw {
        candidate: CandidateEvidence,
        base_score: f64,
        plays: u64,
        comments: u64,
        title_evidence: TitleEvidence,
        eligible_identity: bool,
        automatic_eligible: bool,
        duration_difference: Option<f64>,
        capture_penalty: f64,
        version_conflict: bool,
        identity_conflict: bool,
        artist_score: f64,
    }

    let title_size = wanted_titles
        .iter()
        .map(|t| song_text_identity(t).chars().count())
        .max()
        .unwrap_or(0);

    let mut scored = Vec::new();
    for candidate in unique.into_values() {
        let title = match (candidate.part_title.as_deref(), candidate.part_count) {
            (Some(part), Some(count)) if count > 1 && !part.trim().is_empty() => part,
            _ => candidate.title.as_str(),
        };
        let candidate_core = core_song_title(title);
        let context = format!(
            "{} {}",
            title,
            candidate.video_title.as_deref().unwrap_or("")
        );
        let exact = wanted_titles
            .iter()
            .any(|wanted| contains_song_title(&candidate_core, wanted));
        let fuzzy = !exact
            && wanted_titles
                .iter()
                .map(|wanted| edit_similarity(wanted, &candidate_core))
                .fold(0.0_f64, f64::max)
                >= 0.84;
        let title_evidence = if exact {
            TitleEvidence::Exact
        } else if fuzzy {
            TitleEvidence::Fuzzy
        } else {
            continue;
        };

        let artist_hits = artists
            .iter()
            .filter(|artist| contains_song_title(&context, artist))
            .count();
        let explicit_artists = extract_explicit_artists(title, &wanted_titles);
        let artist_conflict =
            !artists.is_empty() && !explicit_artists.is_empty() && artist_hits == 0;
        let version_conflict = song_version_conflict(&song.title, &context);
        let actual_duration = if candidate.details_verified {
            candidate.duration_seconds.unwrap_or(0.0)
        } else {
            0.0
        };
        let duration = song.duration_seconds.unwrap_or(0.0);
        let delta = if actual_duration > 0.0 && duration > 0.0 {
            Some((actual_duration - duration).abs())
        } else {
            None
        };
        let sigma = (duration * 0.08).max(12.0);
        let duration_score = match delta {
            Some(d) => 8.0 * (-0.5 * ((d - 2.0).max(0.0) / sigma).powi(2)).exp(),
            None => 0.0,
        };
        let artist_score = if !artists.is_empty() && artist_hits == artists.len() {
            24.0
        } else if artist_hits > 0 {
            19.0
        } else {
            0.0
        };
        let capture_penalty = if p.screen_record.is_match(title) {
            4.0
        } else if p
            .mic_capture
            .is_match(candidate.description.as_deref().unwrap_or(""))
        {
            1.0
        } else {
            0.0
        };
        let plays = candidate.play_count.unwrap_or(0);
        let comments = candidate.comment_count.unwrap_or(0);
        let play_score = ((1.0 + plays as f64).log10() * 2.15).min(14.0);
        let comment_score = ((1.0 + comments as f64).log10() * 2.1).min(8.0);
        let popularity_score = play_score + comment_score;
        let verified = candidate.details_verified && candidate.cid.is_some_and(|cid| cid > 0);

        let all_quotes: Vec<_> = p.quotes.captures_iter(title).collect();
        let mut song_quotes = HashSet::new();
        let mut song_quote_count = 0usize;
        for cap in &all_quotes {
            let m = cap.get(0).unwrap();
            let prefix_start = title.floor_char_boundary(m.start().saturating_sub(36));
            if !p.work_prefix.is_match(&title[prefix_start..m.start()]) {
                song_quote_count += 1;
                if let Some(inner) = cap.get(1).or_else(|| cap.get(2)).or_else(|| cap.get(3)) {
                    song_quotes.insert(song_text_identity(inner.as_str()));
                }
            }
        }
        let soundtrack_context =
            all_quotes.len() > song_quote_count && p.soundtrack.is_match(title);
        let official_tag = p.official.is_match(title);
        let mv_tag = !soundtrack_context && p.mv_tag.is_match(title);
        let publication_score = publication_bonus(artist_hits, official_tag, mv_tag);
        let medley =
            song_quotes.len() > 1 || (p.medley.is_match(title) && !p.medley.is_match(&song.title));
        let giant_duration_conflict = delta.is_some_and(|d| d > (duration * 0.3).max(45.0));
        let strong_identity = artist_hits > 0
            || (title_size > 4 && delta.is_some_and(|d| d <= (duration * 0.08).max(15.0)));
        let short_clear = title_size > 2
            || wanted_titles
                .iter()
                .any(|w| song_text_identity(&candidate_core) == song_text_identity(w))
            || title.contains(['《', '「', '“']);
        let eligible_identity = exact && strong_identity && short_clear;
        let identity_conflict =
            version_conflict || artist_conflict || giant_duration_conflict || medley;

        let uploader_affinity = candidate
            .uploader_id
            .and_then(|id| affinities.get(&format!("id:{id}")).copied())
            .or_else(|| {
                candidate
                    .uploader_name
                    .as_deref()
                    .map(song_text_identity)
                    .filter(|name| !name.is_empty())
                    .and_then(|name| affinities.get(&format!("name:{name}")).copied())
            })
            .unwrap_or(0);
        let uploader_affinity_score =
            if eligible_identity && !identity_conflict && uploader_affinity > 0 {
                ((uploader_affinity as f64).ln_1p() * 1.4).min(5.0)
            } else {
                0.0
            };
        let hires_mentioned = p.hires.is_match(&format!(
            "{context} {}",
            candidate.description.as_deref().unwrap_or("")
        ));
        let hires_score = hires_bonus(
            eligible_identity && !identity_conflict && capture_penalty == 0.0,
            hires_mentioned,
            plays,
            comments,
        );
        let base_score = (if exact { 50.0 } else { 32.0 })
            + artist_score
            + duration_score
            + popularity_score
            + publication_score
            + uploader_affinity_score
            + hires_score
            - capture_penalty
            - if version_conflict { 70.0 } else { 0.0 }
            - if giant_duration_conflict || medley {
                35.0
            } else {
                0.0
            }
            - if artist_conflict { 40.0 } else { 0.0 };
        scored.push(ScoredRaw {
            candidate,
            base_score,
            plays,
            comments,
            title_evidence,
            eligible_identity,
            automatic_eligible: verified && eligible_identity && !identity_conflict,
            duration_difference: delta,
            capture_penalty,
            version_conflict,
            identity_conflict,
            artist_score,
        });
    }

    let has_popular = scored.iter().any(|item| {
        item.eligible_identity
            && !item.identity_conflict
            && (item.plays >= 5_000 || item.comments >= 20)
    });

    let mut ranked: Vec<RankedCandidate> = scored
        .into_iter()
        .map(|item| {
            let cold = cold_upload_penalty(
                has_popular,
                item.identity_conflict,
                item.plays,
                item.comments,
            );
            RankedCandidate {
                candidate: item.candidate,
                score: (item.base_score - cold).max(0.0),
                title_evidence: item.title_evidence,
                automatic_eligible: item.automatic_eligible,
                duration_difference: item.duration_difference,
                capture_penalty: item.capture_penalty,
                version_conflict: item.version_conflict,
                identity_conflict: item.identity_conflict,
                artist_score: item.artist_score,
            }
        })
        .collect();

    ranked.sort_by(|a, b| {
        b.automatic_eligible
            .cmp(&a.automatic_eligible)
            .then_with(|| a.identity_conflict.cmp(&b.identity_conflict))
            .then_with(|| {
                (b.title_evidence == TitleEvidence::Exact)
                    .cmp(&(a.title_evidence == TitleEvidence::Exact))
            })
            .then_with(|| b.score.total_cmp(&a.score))
            .then_with(|| b.artist_score.total_cmp(&a.artist_score))
            .then_with(|| {
                a.duration_difference
                    .unwrap_or(f64::INFINITY)
                    .total_cmp(&b.duration_difference.unwrap_or(f64::INFINITY))
            })
            .then_with(|| a.candidate.bvid.cmp(&b.candidate.bvid))
            .then_with(|| {
                a.candidate
                    .cid
                    .unwrap_or(0)
                    .cmp(&b.candidate.cid.unwrap_or(0))
            })
    });
    ranked
}

pub fn shortlist_search_items(
    song: &Song,
    items: &[SearchItem],
    affinities: &HashMap<String, u64>,
) -> Vec<ShortlistCandidate> {
    let mut by_bvid: HashMap<&str, &SearchItem> = HashMap::new();
    let candidates: Vec<CandidateEvidence> = items
        .iter()
        .filter(|item| valid_bvid(&item.bvid))
        .map(|item| {
            by_bvid.entry(item.bvid.as_str()).or_insert(item);
            CandidateEvidence {
                bvid: item.bvid.clone(),
                cid: None,
                page: None,
                aid: None,
                title: item.title.clone(),
                video_title: None,
                part_title: None,
                description: Some(item.description.clone()),
                uploader_name: Some(item.uploader_name.clone()),
                uploader_id: (item.uploader_id > 0).then_some(item.uploader_id),
                cover_url: Some(item.cover_url.clone()),
                duration_seconds: Some(item.duration_seconds as f64),
                part_count: None,
                details_verified: false,
                play_count: Some(item.play_count),
                comment_count: item.comment_count,
            }
        })
        .collect();

    let ranked: Vec<RankedCandidate> = rank_candidates(song, &candidates, affinities)
        .into_iter()
        .filter(|hit| !hit.version_conflict)
        .take(5)
        .collect();
    let second_score = ranked.get(1).map_or(0.0, |item| item.score);
    let min_margin = if song.duration_seconds.is_some() {
        6.0
    } else {
        9.0
    };
    ranked
        .iter()
        .enumerate()
        .filter_map(|(index, hit)| {
            let item = (*by_bvid.get(hit.candidate.bvid.as_str())?).clone();
            let margin = hit.score - second_score;
            let decisive = index == 0
                && hit.title_evidence == TitleEvidence::Exact
                && (hit.artist_score - 24.0).abs() < f64::EPSILON
                && !hit.identity_conflict
                && hit.capture_penalty == 0.0
                && hit.candidate.play_count.unwrap_or(0) >= 20_000
                && margin >= min_margin;
            Some(ShortlistCandidate { item, decisive })
        })
        .collect()
}

pub fn candidates_from_video_parts(
    detail: &VideoParts,
    search_item: &SearchItem,
) -> Vec<CandidateEvidence> {
    let part_count = detail.parts.len();
    detail
        .parts
        .iter()
        .filter(|part| part.cid > 0)
        .map(|part: &VideoPart| {
            let display_title = if part_count > 1 && !part.title.trim().is_empty() {
                part.title.clone()
            } else {
                detail.title.clone()
            };
            CandidateEvidence {
                bvid: detail.bvid.clone(),
                cid: Some(part.cid),
                page: Some(part.page.max(1)),
                aid: (detail.aid > 0).then_some(detail.aid),
                title: display_title,
                video_title: Some(detail.title.clone()),
                part_title: Some(part.title.clone()),
                description: Some(search_item.description.clone()),
                uploader_name: Some(detail.uploader_name.clone()),
                uploader_id: (detail.uploader_id > 0)
                    .then_some(detail.uploader_id)
                    .or_else(|| (search_item.uploader_id > 0).then_some(search_item.uploader_id)),
                cover_url: (!part.cover_url.is_empty())
                    .then(|| part.cover_url.clone())
                    .or_else(|| (!detail.cover_url.is_empty()).then(|| detail.cover_url.clone())),
                duration_seconds: Some(part.duration_seconds as f64),
                part_count: Some(part_count),
                details_verified: true,
                play_count: detail.play_count.or(Some(search_item.play_count)),
                comment_count: detail.comment_count.or(search_item.comment_count),
            }
        })
        .collect()
}

pub fn confirmed_import_leader(
    song: &Song,
    candidate: &CandidateEvidence,
    affinities: &HashMap<String, u64>,
) -> bool {
    if candidate.part_count != Some(1)
        || !candidate.details_verified
        || candidate.play_count.unwrap_or(0) < 10_000
    {
        return false;
    }
    if let Some(wanted_dur) = song.duration_seconds.filter(|d| *d > 0.0) {
        let Some(actual_dur) = candidate.duration_seconds.filter(|d| *d > 0.0) else {
            return false;
        };
        if (wanted_dur - actual_dur).abs() > (wanted_dur * 0.02).max(3.0) {
            return false;
        }
    }
    let ranked = rank_candidates(song, std::slice::from_ref(candidate), affinities);
    let Some(hit) = ranked.first() else {
        return false;
    };
    hit.automatic_eligible
        && (hit.artist_score - 24.0).abs() < f64::EPSILON
        && hit.capture_penalty == 0.0
        && choose_import_match(song, std::slice::from_ref(candidate), affinities).is_some()
}

pub fn choose_import_match(
    song: &Song,
    candidates: &[CandidateEvidence],
    affinities: &HashMap<String, u64>,
) -> Option<CandidateEvidence> {
    let p = patterns();
    let scored = rank_candidates(song, candidates, affinities);
    let live = song_editions(&song.title).contains(&SongEdition::Live);
    let wanted_year = if live {
        song.album
            .as_deref()
            .and_then(|album| p.year.find(album).map(|m| m.as_str().to_owned()))
    } else {
        None
    };
    let title_size = song_text_identity(&import_keyword(song, true))
        .chars()
        .count();

    for item in scored {
        let c = &item.candidate;
        if !item.automatic_eligible
            || !c.details_verified
            || c.cid.is_none_or(|cid| cid <= 0)
            || !valid_bvid(&c.bvid)
            || item.version_conflict
            || item.title_evidence == TitleEvidence::Fuzzy
        {
            continue;
        }
        let context = song_text_identity(&format!(
            "{} {} {} {}",
            c.title,
            c.video_title.as_deref().unwrap_or(""),
            c.part_title.as_deref().unwrap_or(""),
            c.description.as_deref().unwrap_or("")
        ));
        let artist_hit = song.artists.iter().any(|artist| {
            let norm = song_text_identity(artist);
            !norm.is_empty() && context.contains(&norm)
        });
        let distinctive = title_size > 4
            || (title_size >= 3 && item.duration_difference.is_some_and(|d| d <= 1.5));
        let album_hit = song.album.as_deref().is_some_and(|album| {
            let norm = song_text_identity(album);
            norm.chars().count() > 5 && context.contains(&norm)
        });
        if !artist_hit && !distinctive && !album_hit {
            continue;
        }
        if let Some(year) = wanted_year.as_deref() {
            let heading = format!(
                "{} {} {}",
                c.title,
                c.video_title.as_deref().unwrap_or(""),
                c.part_title.as_deref().unwrap_or("")
            );
            let actual_years: Vec<&str> = p.year.find_iter(&heading).map(|m| m.as_str()).collect();
            if !actual_years.is_empty() && !actual_years.contains(&year) {
                continue;
            }
        }
        let duration = song.duration_seconds.unwrap_or(0.0);
        if duration > 0.0
            && let Some(delta) = item.duration_difference
        {
            let max_delta = if live {
                (duration * 0.4).max(90.0)
            } else {
                (duration * 0.3).max(45.0)
            };
            if delta > max_delta {
                continue;
            }
        }
        if duration <= 0.0 && (!artist_hit || item.capture_penalty > 0.0) {
            continue;
        }
        return Some(item.candidate);
    }
    None
}

pub fn candidate_to_track_input(candidate: &CandidateEvidence) -> Option<TrackInput> {
    let cid = candidate.cid.filter(|cid| *cid > 0)?;
    if !valid_bvid(&candidate.bvid) {
        return None;
    }
    let title = candidate.title.trim();
    if title.is_empty() {
        return None;
    }
    let source_title = candidate
        .video_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(title)
        .to_owned();
    let duration_seconds = candidate
        .duration_seconds
        .filter(|d| d.is_finite() && *d >= 0.0)
        .map(|d| d.round() as i64)
        .unwrap_or(0)
        .clamp(0, 604_800);
    Some(TrackInput {
        id: format!("bilibili:{}:{cid}", candidate.bvid),
        bvid: candidate.bvid.clone(),
        aid: candidate.aid,
        cid,
        page: i32::try_from(candidate.page.unwrap_or(1).max(1)).unwrap_or(1),
        source_title,
        source_title_context: None,
        title: title.chars().take(1000).collect(),
        artist: candidate
            .uploader_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        album: None,
        cover_url: candidate.cover_url.clone(),
        duration_seconds,
        uploader_id: candidate.uploader_id,
        uploader_name: candidate.uploader_name.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_song(title: &str, artist: &str, duration: Option<f64>) -> Song {
        Song {
            source_id: "1".into(),
            title: title.into(),
            artists: vec![artist.into()],
            aliases: Vec::new(),
            duration_seconds: duration,
            album: None,
            cover_url: None,
        }
    }

    #[test]
    fn selects_exact_match_and_rejects_version_conflict() {
        let song = sample_song("晴天", "周杰伦", Some(269.0));
        let cover = CandidateEvidence {
            bvid: "BV1Wr4218772".into(),
            cid: Some(2),
            page: Some(1),
            aid: Some(2),
            title: "周杰伦《晴天》翻唱版".into(),
            video_title: Some("周杰伦《晴天》翻唱版".into()),
            part_title: Some("晴天翻唱".into()),
            description: None,
            uploader_name: Some("翻唱UP".into()),
            uploader_id: Some(2),
            cover_url: None,
            duration_seconds: Some(269.0),
            part_count: Some(1),
            details_verified: true,
            play_count: Some(500_000),
            comment_count: Some(1000),
        };
        let studio = CandidateEvidence {
            bvid: "BV1GJ411x7h7".into(),
            cid: Some(1),
            page: Some(1),
            aid: Some(1),
            title: "周杰伦《晴天》官方MV".into(),
            video_title: Some("周杰伦《晴天》官方MV".into()),
            part_title: Some("晴天".into()),
            description: None,
            uploader_name: Some("音乐馆".into()),
            uploader_id: Some(1),
            cover_url: None,
            duration_seconds: Some(269.0),
            part_count: Some(1),
            details_verified: true,
            play_count: Some(100_000),
            comment_count: Some(500),
        };
        let picked = choose_import_match(&song, &[cover, studio], &HashMap::new()).unwrap();
        assert_eq!(picked.bvid, "BV1GJ411x7h7");
        assert_eq!(picked.cid, Some(1));
    }

    #[test]
    fn ascii_word_boundary_prevents_star_matching_starlight() {
        assert!(!contains_song_title("Starlight Official MV", "Star"));
        assert!(contains_song_title("Star - Official MV", "Star"));
    }

    #[test]
    fn matches_traditional_and_simplified_chinese_titles_and_artists() {
        let trad_song = sample_song("紅豆", "周杰倫", Some(255.0));
        let simp_upload = CandidateEvidence {
            bvid: "BV1GJ411x7h7".into(),
            cid: Some(11),
            page: Some(1),
            aid: Some(11),
            title: "周杰伦《红豆》无损音质".into(),
            video_title: Some("周杰伦《红豆》无损音质".into()),
            part_title: Some("红豆".into()),
            description: None,
            uploader_name: Some("华语经典".into()),
            uploader_id: Some(7),
            cover_url: None,
            duration_seconds: Some(255.0),
            part_count: Some(1),
            details_verified: true,
            play_count: Some(50_000),
            comment_count: Some(200),
        };
        let picked = choose_import_match(&trad_song, &[simp_upload], &HashMap::new())
            .expect("Traditional Chinese query must match Simplified Bilibili upload");
        assert_eq!(picked.bvid, "BV1GJ411x7h7");

        // Reverse: Simplified query against Traditional upload.
        let simp_song = sample_song("红豆", "陈奕迅", Some(240.0));
        let trad_upload = CandidateEvidence {
            bvid: "BV1Wr4218772".into(),
            cid: Some(12),
            page: Some(1),
            aid: Some(12),
            title: "陳奕迅《紅豆》官方MV".into(),
            video_title: Some("陳奕迅《紅豆》官方MV".into()),
            part_title: Some("紅豆".into()),
            description: None,
            uploader_name: Some("音樂館".into()),
            uploader_id: Some(8),
            cover_url: None,
            duration_seconds: Some(240.0),
            part_count: Some(1),
            details_verified: true,
            play_count: Some(60_000),
            comment_count: Some(240),
        };
        let picked_rev = choose_import_match(&simp_song, &[trad_upload], &HashMap::new())
            .expect("Simplified Chinese query must match Traditional Bilibili upload");
        assert_eq!(picked_rev.bvid, "BV1Wr4218772");
    }

    #[test]
    fn rejects_conflicting_explicit_artist_for_long_title_with_matching_duration() {
        // 7-character title + matching duration would satisfy strong_identity
        // without artistHits; explicit conflicting artist must still block auto-match.
        let song = sample_song("不为谁而作的歌", "林俊杰", Some(265.0));
        let wrong_quoted = CandidateEvidence {
            bvid: "BV1GJ411x7h7".into(),
            cid: Some(21),
            page: Some(1),
            aid: Some(21),
            title: "周杰伦《不为谁而作的歌》".into(),
            video_title: Some("周杰伦《不为谁而作的歌》".into()),
            part_title: Some("不为谁而作的歌".into()),
            description: None,
            uploader_name: Some("某UP".into()),
            uploader_id: Some(9),
            cover_url: None,
            duration_seconds: Some(265.0),
            part_count: Some(1),
            details_verified: true,
            play_count: Some(300_000),
            comment_count: Some(1200),
        };
        let wrong_dash = CandidateEvidence {
            bvid: "BV1Wr4218772".into(),
            cid: Some(22),
            page: Some(1),
            aid: Some(22),
            title: "【无损音质】陈奕迅 - 不为谁而作的歌".into(),
            video_title: Some("【无损音质】陈奕迅 - 不为谁而作的歌".into()),
            part_title: Some("不为谁而作的歌".into()),
            description: None,
            uploader_name: Some("另一UP".into()),
            uploader_id: Some(10),
            cover_url: None,
            duration_seconds: Some(265.0),
            part_count: Some(1),
            details_verified: true,
            play_count: Some(300_000),
            comment_count: Some(1200),
        };
        assert!(
            choose_import_match(&song, &[wrong_quoted, wrong_dash], &HashMap::new()).is_none(),
            "explicit conflicting artist must block automatic import acceptance"
        );

        // Unattributed upload with presentation tag only and matching duration
        // should still be eligible (presentation tag is not an explicit artist).
        let unattributed = CandidateEvidence {
            bvid: "BV1xx411c7mD".into(),
            cid: Some(23),
            page: Some(1),
            aid: Some(23),
            title: "【无损音质】不为谁而作的歌".into(),
            video_title: Some("【无损音质】不为谁而作的歌".into()),
            part_title: Some("不为谁而作的歌".into()),
            description: None,
            uploader_name: Some("音乐分享".into()),
            uploader_id: Some(11),
            cover_url: None,
            duration_seconds: Some(265.0),
            part_count: Some(1),
            details_verified: true,
            play_count: Some(100_000),
            comment_count: Some(500),
        };
        let picked = choose_import_match(&song, &[unattributed], &HashMap::new())
            .expect("presentation-only bracket tag must not be treated as artist conflict");
        assert_eq!(picked.bvid, "BV1xx411c7mD");
    }
}
