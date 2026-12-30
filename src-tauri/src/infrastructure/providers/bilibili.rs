#[path = "bilibili_account.rs"]
mod account;
#[path = "bilibili_audio.rs"]
mod audio;
#[path = "bilibili_comments.rs"]
mod comments;
pub use comments::{CommentItem, CommentPage};
#[path = "bilibili_creators.rs"]
mod bilibili_creators;
#[cfg(test)]
pub(crate) use audio::prefer_progressive_startup;
use audio::*;
#[path = "bilibili_extras.rs"]
mod bilibili_extras;
#[cfg(any(not(feature = "external-desktop-plugins"), test))]
#[path = "bilibili_feed.rs"]
mod feed;
#[cfg(any(not(feature = "external-desktop-plugins"), test))]
pub use feed::FeedPage;
#[path = "bilibili_requests.rs"]
mod requests;
#[path = "bilibili_wbi.rs"]
mod wbi;
pub use bilibili_extras::*;
pub(crate) use requests::{Priority as RequestPriority, initialize as initialize_requests};
use reqwest::{
    Client, Url,
    cookie::{CookieStore, Jar},
    header::{ACCEPT, ACCEPT_LANGUAGE, COOKIE, HeaderMap, HeaderValue, ORIGIN, REFERER},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use thiserror::Error;
use tokio::sync::{Mutex, RwLock, Semaphore};

const API_ORIGIN: &str = "https://api.bilibili.com";
const WEB_ORIGIN: &str = "https://www.bilibili.com/";

pub(crate) fn valid_bvid(value: &str) -> bool {
    (10..=16).contains(&value.len())
        && value.starts_with("BV")
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn normalize_bvid(value: &str) -> Option<String> {
    let prefix = value.get(..2)?;
    if !prefix.eq_ignore_ascii_case("BV") {
        return None;
    }
    let bvid = format!("BV{}", &value[2..]);
    valid_bvid(&bvid).then_some(bvid)
}

fn video_link(input: &str) -> Option<Url> {
    let url = Url::parse(input)
        .or_else(|_| Url::parse(&format!("https://{input}")))
        .ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return None;
    }
    match url.host_str()? {
        "b23.tv" if url.path().len() > 1 => Some(url),
        "www.bilibili.com" | "m.bilibili.com" | "bilibili.com" if bvid_from_url(&url).is_some() => {
            Some(url)
        }
        _ => None,
    }
}

fn bvid_from_url(url: &Url) -> Option<String> {
    let mut path = url.path_segments()?;
    if path.next()? != "video" {
        return None;
    }
    let bvid = normalize_bvid(path.next()?)?;
    path.all(str::is_empty).then_some(bvid)
}

#[derive(Debug, Error)]
pub enum ProviderError {
    #[error("网络请求失败: {0}")]
    Network(#[from] reqwest::Error),
    #[error("B 站请求受限，请稍后继续")]
    RateLimited(requests::Restriction),
    #[error("B 站要求验证，请完成验证后继续")]
    VerificationRequired(requests::Restriction),
    #[error("B 站返回了无法读取的响应")]
    UnexpectedResponse,
    #[error("未能确认 B 站操作结果，请先刷新查看")]
    WriteUnconfirmed,
    #[error("B 站账号已切换，请重新操作")]
    AccountChanged,
    #[error("Bilibili 接口返回错误 {code}: {message}")]
    Api { code: i64, message: String },
    #[error("B 站视频已失效")]
    SourceExpired,
    #[error("没有找到可播放的音频流")]
    NoAudio,
    #[error("没有找到兼容的视频流")]
    NoVideo,
    #[error("{0}")]
    AccessRestricted(VideoAccess),
    #[error("B 站仅提供试看，请在 B 站视频页查看完整内容的观看条件")]
    PreviewOnly,
    #[error("弹幕数据解码失败: {0}")]
    DanmakuDecode(String),
    #[error("请先登录 Bilibili 账号")]
    NotAuthenticated,
    #[error("未找到视频，请复制完整的 B 站视频链接或 BV 号")]
    InvalidVideoLink,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum VideoAccess {
    Paid,
    ChargeExclusive,
    ChargeEarlyAccess,
}

impl std::fmt::Display for VideoAccess {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Paid => "该视频为付费内容，当前账号无法播放完整版，请在 B 站视频页查看购买方式",
            Self::ChargeExclusive => {
                "该视频为充电专属，当前账号无法播放完整版，请在 B 站视频页查看充电方式"
            }
            Self::ChargeEarlyAccess => {
                "该视频为充电抢先看，当前账号无法播放完整版，可在 B 站查看充电方式或等待公开"
            }
        })
    }
}

impl ProviderError {
    pub(crate) fn retryable_read(&self) -> bool {
        match self {
            Self::Network(error) => {
                error.is_timeout()
                    || error.is_connect()
                    || error
                        .status()
                        .is_some_and(|s| matches!(s.as_u16(), 408 | 500 | 502 | 503 | 504))
            }
            _ => false,
        }
    }

    pub(crate) fn is_request_restricted(&self) -> bool {
        matches!(self, Self::RateLimited(_) | Self::VerificationRequired(_))
    }
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub items: Vec<SearchItem>,
    pub page: u32,
    pub page_size: u32,
    pub total: u64,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SearchItem {
    pub published_at: Option<u64>,
    pub bvid: String,
    pub title: String,
    pub uploader_name: String,
    pub uploader_id: i64,
    pub cover_url: String,
    pub duration_seconds: u64,
    pub play_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment_count: Option<u64>,
    pub description: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct VideoParts {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<VideoAccess>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub play_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment_count: Option<u64>,
    pub published_at: Option<u64>,
    pub bvid: String,
    pub aid: i64,
    pub title: String,
    pub cover_url: String,
    pub uploader_name: String,
    pub uploader_id: i64,
    pub parts: Vec<VideoPart>,
    pub season: Option<SeasonSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct VideoPart {
    pub cid: i64,
    pub page: u32,
    pub title: String,
    pub duration_seconds: u64,
    pub cover_url: String,
    pub first_frame_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSource {
    pub quality_id: u32,
    pub audio_url: String,
    pub backup_urls: Vec<String>,
    pub mime_type: String,
    pub codecs: String,
    pub bandwidth: u64,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct VideoSource {
    pub video_url: String,
    pub backup_urls: Vec<String>,
    pub mime_type: String,
    pub codecs: String,
    pub bandwidth: u64,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DanmakuItem {
    pub time_seconds: f64,
    pub mode: u8,
    pub font_size: u16,
    pub color: u32,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct QrLogin {
    pub key: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct QrLoginStatus {
    pub status: String,
    pub message: String,
    #[serde(skip_serializing)]
    pub cookie_header: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct AccountProfile {
    pub logged_in: bool,
    pub user_id: Option<i64>,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    pub level: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub senior_member: Option<bool>,
    pub vip_active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vip_type: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vip_theme: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vip_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct FavoriteFolder {
    pub id: i64,
    pub title: String,
    pub media_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct FavoriteVideo {
    #[serde(default)]
    pub pubtime: Option<u64>,
    #[serde(default, rename = "id", deserialize_with = "deserialize_null_default")]
    #[cfg_attr(all(test, desktop), specta(type = i64))]
    pub aid: i64,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    #[cfg_attr(all(test, desktop), specta(type = String))]
    pub bvid: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    #[cfg_attr(all(test, desktop), specta(type = String))]
    pub title: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    #[cfg_attr(all(test, desktop), specta(type = String))]
    pub cover: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    #[cfg_attr(all(test, desktop), specta(type = u64))]
    pub duration: u64,
    #[serde(default)]
    pub cnt_info: serde_json::Value,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    #[cfg_attr(all(test, desktop), specta(type = u64))]
    pub attr: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct FavoritePage {
    #[serde(default)]
    pub medias: Option<Vec<FavoriteVideo>>,
    pub has_more: bool,
}

#[derive(Deserialize)]
struct FavoriteFoldersData {
    #[serde(default)]
    list: Option<Vec<FavoriteFolder>>,
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SubscribedSeason {
    pub reference: String,
    pub title: String,
    pub cover_url: String,
    pub uploader_name: String,
    pub video_count: Option<u64>,
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SubscribedSeasonPage {
    pub items: Vec<SubscribedSeason>,
    pub folders: Vec<FavoriteFolder>,
    pub next_page: Option<u32>,
}

#[derive(Deserialize)]
struct CollectedFoldersData {
    list: Option<Vec<serde_json::Value>>,
    has_more: bool,
}

impl CollectedFoldersData {
    fn into_season_page(self, page: u32) -> SubscribedSeasonPage {
        let rows = self.list.unwrap_or_default();
        let next_page = if self.has_more && !rows.is_empty() {
            page.checked_add(1)
        } else {
            None
        };
        let folders = rows
            .iter()
            .filter(|row| row["type"].as_i64() == Some(11))
            .filter_map(|row| {
                Some(FavoriteFolder {
                    id: row["id"].as_i64().filter(|id| *id > 0)?,
                    title: row["title"].as_str()?.trim().to_owned(),
                    media_count: row["media_count"].as_i64().unwrap_or_default().max(0),
                })
            })
            .filter(|folder| !folder.title.is_empty())
            .collect();
        let items = rows
            .into_iter()
            .filter_map(|row| {
                if row["type"].as_i64() != Some(21) {
                    return None;
                }
                let season_id = row["id"].as_i64().filter(|id| *id > 0)?;
                let uploader_id = row["upper"]["mid"]
                    .as_i64()
                    .filter(|id| *id > 0)
                    .or_else(|| row["mid"].as_i64().filter(|id| *id > 0))?;
                Some(SubscribedSeason {
                    reference: format!("season:{uploader_id}:{season_id}"),
                    title: row["title"].as_str().unwrap_or_default().to_owned(),
                    cover_url: normalize_url(row["cover"].as_str().unwrap_or_default()),
                    uploader_name: row["upper"]["name"].as_str().unwrap_or_default().to_owned(),
                    video_count: row["media_count"].as_u64(),
                })
            })
            .collect();
        SubscribedSeasonPage {
            items,
            folders,
            next_page,
        }
    }
}

#[derive(Deserialize)]
struct Envelope<T> {
    code: i64,
    #[serde(default)]
    message: String,
    data: Option<T>,
}

#[derive(Deserialize)]
struct SearchData {
    #[serde(default, deserialize_with = "deserialize_search_videos")]
    result: Vec<SearchVideo>,
    #[serde(
        default,
        rename = "numResults",
        deserialize_with = "deserialize_lossy_u64"
    )]
    num_results: u64,
    #[serde(default, deserialize_with = "deserialize_lossy_u32")]
    page: u32,
    #[serde(
        default,
        rename = "pagesize",
        deserialize_with = "deserialize_lossy_u32"
    )]
    page_size: u32,
}

#[derive(Deserialize)]
struct SearchVideo {
    #[serde(default, deserialize_with = "deserialize_optional_count")]
    pubdate: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    bvid: String,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    title: String,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    author: String,
    #[serde(default, deserialize_with = "deserialize_lossy_i64")]
    mid: i64,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    pic: String,
    #[serde(default, deserialize_with = "deserialize_lossy_duration_string")]
    duration: String,
    #[serde(default, deserialize_with = "deserialize_lossy_u64")]
    play: u64,
    #[serde(
        default,
        rename = "review",
        deserialize_with = "deserialize_optional_count"
    )]
    comment_count: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    description: String,
}

fn deserialize_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn deserialize_nullable_string<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    Option::<String>::deserialize(deserializer).map(Option::unwrap_or_default)
}

fn deserialize_search_videos<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<SearchVideo>, D::Error> {
    let serde_json::Value::Array(items) = serde_json::Value::deserialize(deserializer)? else {
        return Ok(Vec::new());
    };
    Ok(items
        .into_iter()
        .filter(serde_json::Value::is_object)
        .filter_map(|item| serde_json::from_value::<SearchVideo>(item).ok())
        .collect())
}

fn deserialize_optional_count<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u64>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse().ok()))
}

fn deserialize_lossy_u64<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<u64, D::Error> {
    Ok(deserialize_optional_count(deserializer)?.unwrap_or(0))
}

fn deserialize_lossy_u32<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<u32, D::Error> {
    Ok(deserialize_optional_count(deserializer)?
        .and_then(|value| u32::try_from(value).ok())
        .unwrap_or(0))
}

fn deserialize_lossy_i64<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<i64, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value
        .as_i64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .unwrap_or(0))
}

fn deserialize_lossy_duration_string<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(match value {
        serde_json::Value::String(text) => text,
        serde_json::Value::Number(number) => number
            .as_u64()
            .map(|seconds| seconds.to_string())
            .unwrap_or_default(),
        _ => String::new(),
    })
}

#[derive(Deserialize)]
struct DetailData {
    #[serde(flatten)]
    access: AccessFlags,
    #[serde(default)]
    stat: Option<VideoStats>,
    #[serde(default)]
    pubdate: Option<u64>,
    bvid: String,
    aid: i64,
    title: String,
    pic: String,
    #[serde(default)]
    desc: Option<String>,
    #[serde(default)]
    desc_v2: serde_json::Value,
    #[serde(default)]
    duration: u64,
    owner: Owner,
    #[serde(default)]
    pages: Vec<PageData>,
    #[serde(default)]
    ugc_season: Option<serde_json::Value>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct AccessFlags {
    rights: Option<VideoRights>,
    is_upower_exclusive: bool,
    is_upower_play: bool,
    is_upower_preview: bool,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct VideoRights {
    pay: u32,
    ugc_pay: u32,
    arc_pay: u32,
    free_watch: u32,
}

impl AccessFlags {
    fn kind(&self, charge: Option<&ChargeInfo>) -> Option<VideoAccess> {
        if self.is_upower_exclusive {
            let early = charge
                .and_then(|info| info.show_info.as_ref())
                .and_then(|info| info.high_level.as_ref())
                .is_some_and(|level| level.title.contains("抢先看"));
            return Some(if early {
                VideoAccess::ChargeEarlyAccess
            } else {
                VideoAccess::ChargeExclusive
            });
        }
        let rights = self.rights.as_ref()?;
        (rights.free_watch == 0 && (rights.pay > 0 || rights.ugc_pay > 0 || rights.arc_pay > 0))
            .then_some(VideoAccess::Paid)
    }

    fn blocked_kind(&self, charge: Option<&ChargeInfo>) -> Option<VideoAccess> {
        self.kind(charge)
            .filter(|kind| *kind == VideoAccess::Paid || !self.is_upower_play)
    }
}

#[derive(Deserialize)]
struct ChargeInfo {
    show_info: Option<ChargeBanner>,
}

#[derive(Deserialize)]
struct ChargeBanner {
    high_level: Option<ChargeLevel>,
}

#[derive(Deserialize)]
struct ChargeLevel {
    #[serde(default)]
    title: String,
}

#[derive(Deserialize)]
struct VideoStats {
    #[serde(default)]
    view: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_optional_count")]
    reply: Option<u64>,
}

#[derive(Deserialize)]
struct Owner {
    mid: i64,
    name: String,
}

#[derive(Deserialize)]
pub(super) struct PageData {
    cid: i64,
    page: u32,
    part: String,
    duration: u64,
    #[serde(default)]
    first_frame: String,
}

#[derive(Deserialize)]
struct PlayData {
    dash: Option<DashData>,
    format: Option<String>,
    timelength: Option<u64>,
    durl: Option<Vec<DurlSegment>>,
    #[serde(default)]
    is_preview: serde_json::Value,
    #[serde(default)]
    volume: serde_json::Value,
}

impl PlayData {
    fn is_preview(&self) -> bool {
        self.is_preview.as_bool() == Some(true) || self.is_preview.as_u64() == Some(1)
    }

    fn has_audio(&self) -> bool {
        self.dash
            .as_ref()
            .is_some_and(|dash| audio_streams(dash).next().is_some())
    }

    fn progressive_mp4(
        &self,
        part_seconds: Option<u64>,
        guest: bool,
    ) -> Result<Option<ProgressiveMp4>, ProviderError> {
        let Some([segment]) = self.durl.as_deref() else {
            return Ok(None);
        };
        let part_ms = part_seconds
            .filter(|duration| *duration > 0)
            .map(|duration| duration.saturating_mul(1000));
        let length = segment.length;
        // playurl can report the full duration while only serving a preview.
        // Also check the independent duration of this CID, rounded to seconds.
        if length > 0
            && (length < self.timelength.unwrap_or_default()
                || part_ms.is_some_and(|full| length.saturating_add(999) < full))
        {
            return Err(if guest {
                ProviderError::NotAuthenticated
            } else {
                ProviderError::PreviewOnly
            });
        }
        if !matches!(self.format.as_deref(), Some("mp4" | "hdmp4"))
            || self.timelength.unwrap_or_default() == 0
            || !part_ms.is_some_and(|full| full.abs_diff(length) < 1000)
            || segment.order.is_some_and(|order| order != 1)
            || segment.size == 0
            || length == 0
            || !is_https_mp4(&segment.url)
        {
            return Ok(None);
        }
        Ok(Some(ProgressiveMp4 {
            url: segment.url.clone(),
            backup_urls: segment
                .backup_url
                .iter()
                .flatten()
                .filter(|url| is_https_mp4(url))
                .cloned()
                .collect(),
            bandwidth: segment.size.saturating_mul(8000) / length,
        }))
    }

    fn into_dash(
        self,
        bvid: &str,
        cid: i64,
        part_seconds: Option<u64>,
        guest: bool,
    ) -> Result<DashData, ProviderError> {
        if self.is_preview() {
            return Err(ProviderError::PreviewOnly);
        }
        let progressive_mp4 = if self.has_audio() {
            None
        } else {
            self.progressive_mp4(part_seconds, guest)?
        };
        if self.dash.is_none() && progressive_mp4.is_none() {
            return Err(ProviderError::NoAudio);
        }
        let mut dash = self.dash.unwrap_or_default();
        dash.progressive_mp4 = progressive_mp4;
        dash.loudness =
            crate::domain::loudness::LoudnessDescriptor::from_volume(bvid, cid, &self.volume);
        Ok(dash)
    }
}

#[derive(Deserialize)]
struct DurlSegment {
    order: Option<u32>,
    #[serde(default)]
    url: String,
    backup_url: Option<Vec<String>>,
    #[serde(default)]
    length: u64,
    #[serde(default)]
    size: u64,
}

fn is_https_mp4(raw: &str) -> bool {
    Url::parse(raw).is_ok_and(|url| {
        url.scheme() == "https"
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
            && url
                .path()
                .rsplit_once('.')
                .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("mp4"))
    })
}

struct ProgressiveMp4 {
    url: String,
    backup_urls: Vec<String>,
    bandwidth: u64,
}

impl ProgressiveMp4 {
    fn audio_source(&self) -> PlaybackSource {
        PlaybackSource {
            quality_id: 0,
            audio_url: self.url.clone(),
            backup_urls: self.backup_urls.clone(),
            mime_type: "video/mp4".into(),
            // durl identifies the container and total bitrate only.
            codecs: String::new(),
            bandwidth: self.bandwidth,
        }
    }

    fn video_source(&self) -> VideoSource {
        VideoSource {
            video_url: self.url.clone(),
            backup_urls: self.backup_urls.clone(),
            mime_type: "video/mp4".into(),
            codecs: String::new(),
            bandwidth: self.bandwidth,
        }
    }
}

#[derive(Default, Deserialize)]
struct DashData {
    #[serde(skip)]
    loudness: Option<crate::domain::loudness::LoudnessDescriptor>,
    #[serde(skip)]
    progressive_mp4: Option<ProgressiveMp4>,
    #[serde(default)]
    flac: Option<FlacData>,
    #[serde(default, deserialize_with = "null_dash_streams")]
    audio: Vec<DashStream>,
    #[serde(default, deserialize_with = "null_dash_streams")]
    video: Vec<DashStream>,
}

fn null_dash_streams<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<DashStream>, D::Error> {
    Option::deserialize(deserializer).map(Option::unwrap_or_default)
}

impl DashData {
    fn audio_sources(
        &self,
        audio_id: u32,
        progressive_startup: bool,
    ) -> Result<(PlaybackSource, Option<PlaybackSource>), ProviderError> {
        if let Some(target) = select_audio(self, audio_id) {
            let initial = progressive_startup
                .then(|| startup_audio(self, target))
                .flatten()
                .cloned()
                .map(BilibiliProvider::audio_source);
            return Ok((BilibiliProvider::audio_source(target.clone()), initial));
        }
        self.progressive_audio_source().map(|source| (source, None))
    }

    fn progressive_audio_source(&self) -> Result<PlaybackSource, ProviderError> {
        self.progressive_mp4
            .as_ref()
            .map(ProgressiveMp4::audio_source)
            .ok_or(ProviderError::NoAudio)
    }

    fn video_source(
        &self,
        height: u32,
        ios: bool,
        compatible: bool,
    ) -> Result<VideoSource, ProviderError> {
        BilibiliProvider::select_video_for_platform(&self.video, height, ios, compatible).or_else(
            |error| {
                self.progressive_mp4
                    .as_ref()
                    .map(ProgressiveMp4::video_source)
                    .ok_or(error)
            },
        )
    }
}

#[derive(Deserialize)]
struct FlacData {
    audio: Option<DashStream>,
}

#[derive(Clone, Deserialize)]
struct DashStream {
    #[serde(default)]
    id: u32,
    #[serde(default)]
    height: u32,
    #[serde(default)]
    base_url: String,
    #[serde(default, rename = "baseUrl")]
    base_url_camel: String,
    #[serde(default)]
    backup_url: Vec<String>,
    #[serde(default, rename = "backupUrl")]
    backup_url_camel: Vec<String>,
    #[serde(default)]
    mime_type: String,
    #[serde(default, rename = "mimeType")]
    mime_type_camel: String,
    #[serde(default)]
    codecs: String,
    #[serde(default)]
    bandwidth: u64,
}

fn dash_cache_ttl(dash: &DashData) -> Duration {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    dash.audio
        .iter()
        .chain(dash.flac.as_ref().and_then(|flac| flac.audio.as_ref()))
        .chain(&dash.video)
        .flat_map(|stream| [&stream.base_url, &stream.base_url_camel])
        .chain(dash.progressive_mp4.as_ref().map(|mp4| &mp4.url))
        .filter_map(|raw| Url::parse(raw).ok())
        .filter_map(|url| {
            url.query_pairs()
                .find(|(key, _)| key == "deadline")
                .and_then(|(_, value)| value.parse::<u64>().ok())
        })
        .map(|deadline| Duration::from_secs(deadline.saturating_sub(now + 30)))
        .min()
        .unwrap_or(DASH_TTL)
        .min(DASH_TTL)
}

type DashKey = (String, i64, bool);
type DashEntry = Arc<tokio::sync::OnceCell<(Instant, std::time::SystemTime, Arc<DashData>)>>;
const DASH_TTL: Duration = Duration::from_secs(180);
const DASH_CACHE_LIMIT: usize = 32;
type DetailEntry = Arc<tokio::sync::OnceCell<(Instant, VideoParts)>>;
/// Cached season response with its fetch time.
type SeasonEntry = (Instant, Season);
const DETAIL_TTL: Duration = Duration::from_secs(120);
const DETAIL_CACHE_LIMIT: usize = 100;

#[derive(Clone)]
struct HttpSession {
    client: Client,
    cookies: Arc<Jar>,
}

impl HttpSession {
    fn new() -> Result<Self, reqwest::Error> {
        let cookies = Arc::new(Jar::default());
        let client = BilibiliProvider::build_client(cookies.clone())?;
        Ok(Self { client, cookies })
    }
}

pub struct BilibiliProvider {
    #[cfg(test)]
    api_origin: String,
    http: std::sync::RwLock<HttpSession>,
    requests: Arc<requests::Policy>,
    search_session: Mutex<Option<u64>>,
    wbi_salt: RwLock<Option<wbi::CachedWbiSalt>>,
    wbi_fetch: Mutex<()>,
    session_cookie: RwLock<Option<String>>,
    dash_cache: RwLock<HashMap<DashKey, DashEntry>>,
    catalog_epoch: AtomicU64,
    seasons: RwLock<HashMap<(u64, i64, i64), SeasonEntry>>,
    pages: RwLock<HashMap<(u64, String), PageEntry>>,
    details: RwLock<HashMap<(u64, String), DetailEntry>>,
    player_metadata: RwLock<HashMap<(u64, String, i64), PlayerMetadataEntry>>,
    page_slots: Semaphore,
}

impl BilibiliProvider {
    pub fn new() -> Result<Self, reqwest::Error> {
        let http = HttpSession::new()?;
        Ok(Self {
            #[cfg(test)]
            api_origin: API_ORIGIN.into(),
            http: std::sync::RwLock::new(http),
            requests: requests::shared(),
            search_session: Mutex::new(None),
            wbi_salt: RwLock::new(None),
            wbi_fetch: Mutex::new(()),
            session_cookie: RwLock::new(None),
            dash_cache: RwLock::new(HashMap::new()),
            catalog_epoch: AtomicU64::new(0),
            seasons: RwLock::new(HashMap::new()),
            pages: RwLock::new(HashMap::new()),
            details: RwLock::new(HashMap::new()),
            player_metadata: RwLock::new(HashMap::new()),
            page_slots: Semaphore::new(3),
        })
    }

    fn http_session(&self) -> HttpSession {
        self.http.read().expect("Bilibili HTTP session").clone()
    }

    fn build_client(cookies: Arc<Jar>) -> Result<Client, reqwest::Error> {
        let mut headers = HeaderMap::new();
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("application/json, text/plain, */*"),
        );
        headers.insert(
            ACCEPT_LANGUAGE,
            HeaderValue::from_static("zh-CN,zh;q=0.9,en;q=0.8"),
        );
        headers.insert(ORIGIN, HeaderValue::from_static("https://www.bilibili.com"));
        headers.insert(REFERER, HeaderValue::from_static(WEB_ORIGIN));
        Client::builder()
            .cookie_provider(cookies)
            .pool_idle_timeout(Duration::from_secs(30))
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(20))
            .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36")
            .build()
    }

    pub async fn set_session_cookie(&self, cookie: Option<String>) {
        let _: Result<(), std::convert::Infallible> =
            self.commit_session_cookie(cookie, || Ok(())).await;
    }

    pub async fn commit_session_cookie<E>(
        &self,
        cookie: Option<String>,
        commit: impl FnOnce() -> Result<(), E>,
    ) -> Result<(), E> {
        let next_http = HttpSession::new().expect("Bilibili HTTP client configuration");
        let mut cache = self.dash_cache.write().await;
        {
            let mut session = self.session_cookie.write().await;
            commit()?;
            *session = cookie;
            *self.http.write().expect("Bilibili HTTP session") = next_http;
            self.catalog_epoch.fetch_add(1, Ordering::Release);
        }
        *self.wbi_salt.write().await = None;
        if let Ok(mut ready) = self.search_session.try_lock() {
            *ready = None;
        }
        cache.clear();
        self.seasons.write().await.clear();
        self.pages.write().await.clear();
        self.details.write().await.clear();
        self.player_metadata.write().await.clear();
        Ok(())
    }

    pub async fn favorite_folders(&self) -> Result<Vec<FavoriteFolder>, ProviderError> {
        self.check_favorite_requests(RequestPriority::Foreground)
            .await?;
        let profile = self.account_profile().await?;
        let uid = profile.user_id.ok_or(ProviderError::NotAuthenticated)?;
        self.favorite_folders_for(uid).await
    }

    pub async fn favorite_folders_for(
        &self,
        uid: i64,
    ) -> Result<Vec<FavoriteFolder>, ProviderError> {
        self.favorite_folders_for_with_priority(uid, RequestPriority::Foreground)
            .await
    }

    pub async fn favorite_folders_for_with_priority(
        &self,
        uid: i64,
        priority: RequestPriority,
    ) -> Result<Vec<FavoriteFolder>, ProviderError> {
        let mut url = self.api_url("/x/v3/fav/folder/created/list-all");
        url.query_pairs_mut()
            .append_pair("up_mid", &uid.to_string());
        let data: FavoriteFoldersData = self.favorite_data(url, priority).await?;
        Ok(data.list.unwrap_or_default())
    }

    pub async fn subscribed_seasons(
        &self,
        page: u32,
    ) -> Result<SubscribedSeasonPage, ProviderError> {
        self.check_favorite_requests(RequestPriority::Foreground)
            .await?;
        let uid = self
            .account_profile()
            .await?
            .user_id
            .filter(|uid| *uid > 0)
            .ok_or(ProviderError::NotAuthenticated)?;
        self.collected_page(uid, page, RequestPriority::Foreground)
            .await
    }

    pub async fn collected_page(
        &self,
        uid: i64,
        page: u32,
        priority: RequestPriority,
    ) -> Result<SubscribedSeasonPage, ProviderError> {
        let mut url = self.api_url("/x/v3/fav/folder/collected/list");
        url.query_pairs_mut()
            .append_pair("up_mid", &uid.to_string())
            .append_pair("pn", &page.to_string())
            .append_pair("ps", "20")
            .append_pair("platform", "web");
        let data: CollectedFoldersData = self.favorite_data(url, priority).await?;
        Ok(data.into_season_page(page))
    }

    pub async fn favorite_videos(
        &self,
        folder_id: i64,
        page: u32,
    ) -> Result<FavoritePage, ProviderError> {
        self.favorite_videos_with_priority(folder_id, page, RequestPriority::Foreground)
            .await
    }

    pub async fn favorite_videos_with_priority(
        &self,
        folder_id: i64,
        page: u32,
        priority: RequestPriority,
    ) -> Result<FavoritePage, ProviderError> {
        let mut url = self.api_url("/x/v3/fav/resource/list");
        url.query_pairs_mut()
            .append_pair("media_id", &folder_id.to_string())
            .append_pair("pn", &page.max(1).to_string())
            .append_pair("ps", "20")
            .append_pair("order", "mtime")
            .append_pair("type", "0");
        self.favorite_data(url, priority).await
    }

    pub async fn check_favorite_requests(
        &self,
        priority: RequestPriority,
    ) -> Result<(), ProviderError> {
        let (_, session) = self.request_session().await;
        self.requests.check_read(
            requests::Stage::Favorites,
            session_uid(session.as_deref()),
            priority,
        )
    }

    pub async fn change_favorite_video(
        &self,
        folder_id: i64,
        aid: i64,
        add: bool,
    ) -> Result<(), ProviderError> {
        let field = if add {
            "add_media_ids"
        } else {
            "del_media_ids"
        };
        let form = [
            ("rid", aid.to_string()),
            ("type", "2".into()),
            (field, folder_id.to_string()),
            ("csrf", self.csrf_token().await?),
        ];
        let _: serde_json::Value = self
            .post_data(self.api_url("/x/v3/fav/resource/deal"), &form)
            .await?;
        Ok(())
    }

    pub async fn create_favorite_folder(
        &self,
        title: &str,
    ) -> Result<FavoriteFolder, ProviderError> {
        let csrf = self.csrf_token().await?;
        let form = [
            ("title", title.to_owned()),
            ("intro", String::new()),
            ("privacy", "1".into()),
            ("cover", String::new()),
            ("csrf", csrf),
        ];
        let data: serde_json::Value = self
            .post_data(self.api_url("/x/v3/fav/folder/add"), &form)
            .await?;
        let id = data["id"]
            .as_i64()
            .filter(|id| *id > 0)
            .ok_or_else(|| ProviderError::Api {
                code: -1,
                message: "新建收藏夹响应无效，请在 B 站检查是否已创建".into(),
            })?;
        Ok(FavoriteFolder {
            id,
            title: title.to_owned(),
            media_count: 0,
        })
    }

    pub async fn search_suggestions(&self, keyword: &str) -> Result<Vec<String>, ProviderError> {
        let keyword = keyword.trim();
        if keyword.is_empty()
            || keyword.chars().count() > 100
            || normalize_bvid(keyword).is_some()
            || video_link(keyword).is_some()
        {
            return Ok(vec![]);
        }
        let (epoch, session, http) = self.request_session_http().await;
        let lease = self
            .requests
            .acquire(
                requests::Stage::Search,
                session_uid(session.as_deref()),
                RequestPriority::Background,
                true,
            )
            .await?;
        self.check_request_epoch(epoch)?;
        let response = http
            .client
            .get("https://s.search.bilibili.com/main/suggest")
            .query(&[
                ("term", keyword),
                ("main_ver", "v1"),
                ("func", "suggest"),
                ("suggest_type", "accurate"),
                ("sub_type", "tag"),
                ("tag_num", "8"),
                ("highlight", ""),
            ])
            .header(reqwest::header::REFERER, "https://search.bilibili.com/")
            .timeout(std::time::Duration::from_secs(3))
            .send()
            .await
            .map_err(safe_network_error)?;
        let (status, headers, value) = response_json(response, &lease, false).await?;
        let code = value["code"]
            .as_i64()
            .ok_or(ProviderError::UnexpectedResponse)?;
        inspect_code(
            &lease,
            status,
            &headers,
            code,
            value.get("data"),
            value["message"].as_str().unwrap_or_default().into(),
        )?;
        self.check_request_epoch(epoch)?;
        Ok(suggestion_words(&value))
    }

    pub async fn search(
        &self,
        keyword: &str,
        page: u32,
        page_size: u32,
    ) -> Result<SearchPage, ProviderError> {
        let link = video_link(keyword);
        let bvid = match (normalize_bvid(keyword), link) {
            (Some(bvid), _) => Some(bvid),
            (None, Some(link)) => Some(self.resolve_video_link(link).await?),
            (None, None) => None,
        };
        if let Some(bvid) = bvid {
            let page = page.max(1);
            let items = if page == 1 {
                let detail = self.video_detail(&bvid).await?;
                vec![SearchItem {
                    published_at: detail.pubdate.filter(|date| *date > 0),
                    bvid: detail.bvid,
                    title: detail.title,
                    uploader_name: detail.owner.name,
                    uploader_id: detail.owner.mid,
                    cover_url: normalize_url(&detail.pic),
                    duration_seconds: detail.duration,
                    play_count: detail.stat.as_ref().and_then(|stat| stat.view).unwrap_or(0),
                    comment_count: detail.stat.and_then(|stat| stat.reply),
                    description: detail.desc.unwrap_or_default(),
                }]
            } else {
                vec![]
            };
            return Ok(SearchPage {
                items,
                page,
                page_size: page_size.clamp(1, 50),
                total: 1,
            });
        }
        let page = page.max(1);
        let page_size = page_size.clamp(1, 50);
        let web_origin = Url::parse(WEB_ORIGIN).expect("web origin");
        let epoch = self.catalog_epoch.load(Ordering::Acquire);
        let build_wbi_url = |salt: &str| {
            let timestamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let query = wbi::signed_query(
                std::collections::BTreeMap::from([
                    ("search_type", "video".into()),
                    ("keyword", keyword.to_owned()),
                    ("page", page.to_string()),
                    ("page_size", page_size.to_string()),
                ]),
                timestamp,
                salt,
            );
            let mut url = self.api_url("/x/web-interface/wbi/search/type");
            url.set_query(Some(&query));
            url
        };
        let data = match self.wbi_salt_cached(false).await {
            Ok((salt, from_cache)) => {
                self.check_request_epoch(epoch)?;
                let url = build_wbi_url(&salt);
                match self.search_response(url, web_origin.clone()).await {
                    Ok(data) => data,
                    Err(error) if from_cache && wbi::is_retryable_failure(&error) => {
                        self.invalidate_wbi_salt(epoch).await;
                        let fresh = self.wbi_salt_fresh(false).await?;
                        self.check_request_epoch(epoch)?;
                        let retry_url = build_wbi_url(&fresh);
                        match self.search_response(retry_url, web_origin).await {
                            Ok(data) => data,
                            Err(retry_error) => {
                                if retry_error.is_request_restricted()
                                    || wbi::is_retryable_failure(&retry_error)
                                {
                                    self.invalidate_wbi_salt(epoch).await;
                                }
                                return Err(retry_error);
                            }
                        }
                    }
                    Err(error) => {
                        if error.is_request_restricted() || wbi::is_retryable_failure(&error) {
                            self.invalidate_wbi_salt(epoch).await;
                        }
                        return Err(error);
                    }
                }
            }
            Err(error)
                if error.is_request_restricted()
                    || matches!(error, ProviderError::AccountChanged) =>
            {
                return Err(error);
            }
            Err(_) => {
                let mut url = self.api_url("/x/web-interface/search/type");
                url.query_pairs_mut()
                    .append_pair("search_type", "video")
                    .append_pair("keyword", keyword)
                    .append_pair("page", &page.to_string())
                    .append_pair("pagesize", &page_size.to_string());
                self.search_response(url, web_origin).await?
            }
        };
        Ok(SearchPage {
            page: if data.page > 0 { data.page } else { page },
            page_size: if data.page_size > 0 {
                data.page_size
            } else {
                page_size
            },
            total: data.num_results,
            items: data
                .result
                .into_iter()
                .map(|item| SearchItem {
                    published_at: item.pubdate.filter(|date| *date > 0),
                    bvid: item.bvid,
                    title: clean_html(&item.title),
                    uploader_name: item.author,
                    uploader_id: item.mid,
                    cover_url: normalize_url(&item.pic),
                    duration_seconds: parse_duration(&item.duration),
                    play_count: item.play,
                    comment_count: item.comment_count,
                    description: clean_html(&item.description),
                })
                .collect(),
        })
    }

    async fn resolve_video_link(&self, mut url: Url) -> Result<String, ProviderError> {
        if url.host_str() != Some("b23.tv") {
            return bvid_from_url(&url).ok_or(ProviderError::InvalidVideoLink);
        }
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .user_agent("Mozilla/5.0")
            .build()?;
        for _ in 0..3 {
            let response = client.get(url.clone()).send().await?.error_for_status()?;
            let next = response
                .headers()
                .get(reqwest::header::LOCATION)
                .filter(|_| response.status().is_redirection())
                .and_then(|value| value.to_str().ok())
                .and_then(|value| url.join(value).ok())
                .and_then(|next| video_link(next.as_str()))
                .ok_or(ProviderError::InvalidVideoLink)?;
            if next.host_str() != Some("b23.tv") {
                return bvid_from_url(&next).ok_or(ProviderError::InvalidVideoLink);
            }
            url = next;
        }
        Err(ProviderError::InvalidVideoLink)
    }

    async fn ensure_search_session(
        &self,
        epoch: u64,
        http: &HttpSession,
        web_url: Url,
        session: Option<&str>,
        lease: &requests::Lease<'_>,
    ) -> Result<(), ProviderError> {
        let mut ready = self.search_session.lock().await;
        if *ready == Some(epoch) {
            return Ok(());
        }
        self.check_request_epoch(epoch)?;
        lease.validate()?;
        // Complete the ordinary website cookie handshake before the search API call.
        let response = Self::authenticated_get_with(http, web_url, session)
            .header(ACCEPT, "text/html")
            .send()
            .await
            .map_err(safe_network_error)?;
        if let Some(error) = lease.http_restriction(response.status(), response.headers()) {
            return Err(error);
        }
        response.error_for_status().map_err(safe_network_error)?;
        self.check_request_epoch(epoch)?;
        *ready = Some(epoch);
        Ok(())
    }

    async fn search_response(&self, url: Url, web_url: Url) -> Result<SearchData, ProviderError> {
        self.get_data_for(
            url,
            requests::Stage::Search,
            RequestPriority::Foreground,
            Some(web_url),
        )
        .await
    }

    async fn video_detail(&self, bvid: &str) -> Result<DetailData, ProviderError> {
        self.video_detail_with_priority(bvid, RequestPriority::Foreground)
            .await
    }

    async fn video_detail_with_priority(
        &self,
        bvid: &str,
        priority: RequestPriority,
    ) -> Result<DetailData, ProviderError> {
        let mut url = self.api_url("/x/web-interface/view");
        url.query_pairs_mut().append_pair("bvid", bvid);
        self.get_data_with_priority(url, priority)
            .await
            .map_err(|error| match error {
                ProviderError::Api {
                    code: -404 | 62002 | 62004 | 62012,
                    ..
                } => ProviderError::SourceExpired,
                error => error,
            })
    }

    async fn video_detail_after_not_found(
        &self,
        bvid: &str,
        priority: RequestPriority,
    ) -> Result<Option<DetailData>, ProviderError> {
        match tokio::time::timeout(
            Duration::from_secs(3),
            self.video_detail_with_priority(bvid, priority),
        )
        .await
        {
            Ok(Ok(detail)) => Ok(Some(detail)),
            Ok(Err(error @ (ProviderError::SourceExpired | ProviderError::AccountChanged))) => {
                Err(error)
            }
            Ok(Err(error)) if error.is_request_restricted() => Err(error),
            _ => Ok(None),
        }
    }

    async fn charge_info_with_priority(
        &self,
        detail: &DetailData,
        priority: RequestPriority,
    ) -> Option<ChargeInfo> {
        if !detail.access.is_upower_exclusive {
            return None;
        }
        let mut url = self.api_url("/x/web-interface/elec/show");
        url.query_pairs_mut()
            .append_pair("aid", &detail.aid.to_string())
            .append_pair("mid", &detail.owner.mid.to_string());
        tokio::time::timeout(
            Duration::from_secs(2),
            self.get_data_with_priority(url, priority),
        )
        .await
        .ok()?
        .ok()
    }

    pub async fn video_tags(&self, bvid: &str) -> Result<Vec<String>, ProviderError> {
        let mut url = self.api_url("/x/tag/archive/tags");
        url.query_pairs_mut().append_pair("bvid", bvid);
        let rows: Vec<serde_json::Value> = self
            .get_data_with_priority(url, RequestPriority::Background)
            .await?;
        Ok(rows
            .into_iter()
            .filter_map(|row| row["tag_name"].as_str().map(str::to_owned))
            .collect())
    }

    pub async fn video_parts(&self, bvid: &str) -> Result<VideoParts, ProviderError> {
        self.video_parts_with_priority(bvid, RequestPriority::Foreground)
            .await
    }

    pub async fn video_parts_with_priority(
        &self,
        bvid: &str,
        priority: RequestPriority,
    ) -> Result<VideoParts, ProviderError> {
        self.video_parts_request(bvid, priority, false).await
    }

    pub async fn video_parts_request(
        &self,
        bvid: &str,
        priority: RequestPriority,
        refresh: bool,
    ) -> Result<VideoParts, ProviderError> {
        let epoch = self.catalog_epoch.load(Ordering::Relaxed);
        let key = (epoch, bvid.to_owned());
        let entry = {
            let mut details = self.details.write().await;
            if details
                .get(&key)
                .and_then(|entry| entry.get())
                .is_some_and(|(at, _)| refresh || at.elapsed() >= DETAIL_TTL)
            {
                details.remove(&key);
            }
            if details.len() >= DETAIL_CACHE_LIMIT && !details.contains_key(&key) {
                let oldest = details
                    .iter()
                    .filter_map(|(key, entry)| entry.get().map(|(at, _)| (key, *at)))
                    .min_by_key(|(_, at)| *at)
                    .map(|(key, _)| key.clone());
                if let Some(oldest) = oldest {
                    details.remove(&oldest);
                }
            }
            details.entry(key.clone()).or_default().clone()
        };
        let result = entry
            .get_or_try_init(|| async {
                let _slot = self.foreground_catalog_slot(priority).await;
                self.check_request_epoch(epoch)?;
                let detail = self.load_video_parts(bvid, epoch, priority).await?;
                Ok((Instant::now(), detail))
            })
            .await;
        match result {
            Ok((_, detail)) => {
                self.check_request_epoch(epoch)?;
                Ok(detail.clone())
            }
            Err(error) => {
                let mut details = self.details.write().await;
                if details
                    .get(&key)
                    .is_some_and(|saved| Arc::ptr_eq(saved, &entry))
                    && Arc::strong_count(&entry) == 2
                {
                    details.remove(&key);
                }
                Err(error)
            }
        }
    }

    async fn foreground_catalog_slot(
        &self,
        priority: RequestPriority,
    ) -> Option<tokio::sync::SemaphorePermit<'_>> {
        if priority == RequestPriority::Foreground {
            Some(
                self.page_slots
                    .acquire()
                    .await
                    .expect("page semaphore remains open"),
            )
        } else {
            None
        }
    }

    async fn load_video_parts(
        &self,
        bvid: &str,
        epoch: u64,
        priority: RequestPriority,
    ) -> Result<VideoParts, ProviderError> {
        let detail = self.video_detail_with_priority(bvid, priority).await;
        self.check_request_epoch(epoch)?;
        let detail = detail?;
        let charge = self.charge_info_with_priority(&detail, priority).await;
        let fallback_cover = normalize_url(&detail.pic);
        let season = detail
            .ugc_season
            .as_ref()
            .and_then(|season| season_summary(season, &detail.owner));
        let title = detail.title;
        let parts = normalize_pages(detail.pages, &title, &fallback_cover);
        self.remember_pages(epoch, bvid, parts.clone()).await;
        if let (Some(raw), Some(summary)) = (detail.ugc_season.as_ref(), season.as_ref())
            && let Some(snapshot) = complete_season(raw, summary, &detail.bvid)
        {
            self.remember_season(epoch, snapshot).await;
        }
        if self.catalog_epoch.load(Ordering::Relaxed) != epoch {
            return Err(ProviderError::AccountChanged);
        }
        Ok(VideoParts {
            access: detail.access.kind(charge.as_ref()),
            play_count: detail.stat.as_ref().and_then(|stat| stat.view),
            comment_count: detail.stat.and_then(|stat| stat.reply),
            published_at: detail.pubdate.filter(|date| *date > 0),
            bvid: detail.bvid,
            aid: detail.aid,
            title,
            cover_url: fallback_cover,
            uploader_name: detail.owner.name,
            uploader_id: detail.owner.mid,
            parts,
            season,
        })
    }

    #[cfg(test)]
    pub async fn playback_source(
        &self,
        bvid: &str,
        cid: i64,
    ) -> Result<PlaybackSource, ProviderError> {
        self.playback_source_with_quality(bvid, cid, 0).await
    }
    pub async fn playback_source_with_quality(
        &self,
        bvid: &str,
        cid: i64,
        audio_id: u32,
    ) -> Result<PlaybackSource, ProviderError> {
        let dash = self.play_dash(bvid, cid, false).await?;
        dash.audio_sources(audio_id, false)
            .map(|(source, _)| source)
    }

    pub async fn playback_startup_sources(
        &self,
        bvid: &str,
        cid: i64,
        audio_id: u32,
    ) -> Result<(PlaybackSource, Option<PlaybackSource>), ProviderError> {
        self.playback_startup_sources_with_priority(
            bvid,
            cid,
            audio_id,
            RequestPriority::Foreground,
        )
        .await
    }

    pub async fn playback_startup_sources_with_priority(
        &self,
        bvid: &str,
        cid: i64,
        audio_id: u32,
        priority: RequestPriority,
    ) -> Result<(PlaybackSource, Option<PlaybackSource>), ProviderError> {
        let dash = self
            .play_dash_with_priority(bvid, cid, false, priority)
            .await?;
        dash.audio_sources(audio_id, true)
    }

    pub(crate) async fn compatible_audio_source(
        &self,
        bvid: &str,
        cid: i64,
    ) -> Result<PlaybackSource, ProviderError> {
        let dash = self.play_dash(bvid, cid, false).await?;
        compatible_audio(&dash)
            .cloned()
            .map(Self::audio_source)
            .map_or_else(|| dash.progressive_audio_source(), Ok)
    }

    fn audio_source(stream: DashStream) -> PlaybackSource {
        let audio_url = if stream.base_url_camel.is_empty() {
            stream.base_url
        } else {
            stream.base_url_camel
        };
        let backup_urls = if stream.backup_url_camel.is_empty() {
            stream.backup_url
        } else {
            stream.backup_url_camel
        };
        let mime_type = if stream.mime_type_camel.is_empty() {
            stream.mime_type
        } else {
            stream.mime_type_camel
        };
        PlaybackSource {
            quality_id: stream.id,
            audio_url,
            backup_urls,
            mime_type,
            codecs: stream.codecs,
            bandwidth: stream.bandwidth,
        }
    }

    #[cfg(test)]
    pub async fn video_source(&self, bvid: &str, cid: i64) -> Result<VideoSource, ProviderError> {
        self.video_source_with_quality(bvid, cid, 0, false).await
    }
    pub async fn video_source_with_quality(
        &self,
        bvid: &str,
        cid: i64,
        video_height: u32,
        compatible: bool,
    ) -> Result<VideoSource, ProviderError> {
        let expanded = !compatible && video_height > 1080;
        if video_height != 0 && !expanded {
            let cache = self.dash_cache.read().await;
            let key = (bvid.to_owned(), cid, true);
            if let Some((expires, wall_expires, dash)) =
                cache.get(&key).and_then(|entry| entry.get())
                && *expires > Instant::now()
                && *wall_expires > std::time::SystemTime::now()
                && let Ok(source) =
                    dash.video_source(video_height, cfg!(target_os = "ios"), compatible)
            {
                return Ok(source);
            }
        }
        let dash = self.play_dash(bvid, cid, expanded).await?;
        dash.video_source(video_height, cfg!(target_os = "ios"), compatible)
    }

    pub async fn invalidate_playback(&self, bvid: &str, cid: i64) {
        self.dash_cache
            .write()
            .await
            .retain(|(video, part, _), _| video != bvid || *part != cid);
    }

    #[cfg(test)]
    pub(crate) async fn seed_playurl(
        &self,
        bvid: &str,
        cid: i64,
        response: serde_json::Value,
        part_seconds: u64,
    ) {
        let dash = serde_json::from_value::<PlayData>(response)
            .unwrap()
            .into_dash(bvid, cid, Some(part_seconds), true)
            .unwrap();
        let dash = Arc::new(dash);
        let ttl = dash_cache_ttl(&dash);
        let expires = Instant::now() + ttl;
        let wall_expires = std::time::SystemTime::now() + ttl;
        let mut cache = self.dash_cache.write().await;
        for expanded in [false, true] {
            cache.insert(
                (bvid.to_owned(), cid, expanded),
                Arc::new(tokio::sync::OnceCell::new_with(Some((
                    expires,
                    wall_expires,
                    dash.clone(),
                )))),
            );
        }
    }

    /// Reads only the existing DASH result, never adds a network request.
    pub async fn cached_loudness(
        &self,
        bvid: &str,
        cid: i64,
    ) -> Option<crate::domain::loudness::LoudnessDescriptor> {
        self.dash_cache
            .read()
            .await
            .get(&(bvid.to_owned(), cid, false))?
            .get()?
            .2
            .loudness
            .clone()
    }

    // Called from `bili_warm_playback`, registered as a Tauri IPC command in
    // `lib.rs`; the handler table is built by a macro, so dead-code analysis
    // cannot see that reference.
    #[allow(dead_code)]
    pub async fn warm_playback(&self, bvid: &str, cid: i64) -> Result<(), ProviderError> {
        self.play_dash_with_priority(bvid, cid, false, RequestPriority::Background)
            .await
            .map(|_| ())
    }

    async fn play_dash(
        &self,
        bvid: &str,
        cid: i64,
        expanded: bool,
    ) -> Result<Arc<DashData>, ProviderError> {
        self.play_dash_with_priority(bvid, cid, expanded, RequestPriority::Foreground)
            .await
    }

    async fn play_dash_with_priority(
        &self,
        bvid: &str,
        cid: i64,
        expanded: bool,
        priority: RequestPriority,
    ) -> Result<Arc<DashData>, ProviderError> {
        let entry = {
            let mut cache = self.dash_cache.write().await;
            let now = Instant::now();
            let wall_now = std::time::SystemTime::now();
            cache.retain(|_, entry| {
                entry.get().is_none_or(|(expires, wall_expires, _)| {
                    *expires > now && *wall_expires > wall_now
                })
            });
            let key = (bvid.to_owned(), cid, expanded);
            if let Some(entry) = cache.get(&key) {
                entry.clone()
            } else {
                if cache.len() >= DASH_CACHE_LIMIT {
                    let oldest = cache
                        .iter()
                        .filter(|(_, entry)| Arc::strong_count(entry) == 1)
                        .min_by_key(|(_, entry)| entry.get().map(|(expires, _, _)| *expires))
                        .map(|(key, _)| key.clone());
                    if let Some(oldest) = oldest {
                        cache.remove(&oldest);
                    }
                }
                let entry = Arc::new(tokio::sync::OnceCell::new());
                if cache.len() < DASH_CACHE_LIMIT {
                    cache.insert(key, entry.clone());
                }
                entry
            }
        };
        // The same playurl response contains both audio and video URLs. Share
        // the in-flight request when the user enables video during audio startup.
        let (_, _, dash) = entry
            .get_or_try_init(|| async {
                let dash = self.fetch_dash(bvid, cid, expanded, priority).await?;
                let ttl = dash_cache_ttl(&dash);
                Ok::<_, ProviderError>((
                    Instant::now() + ttl,
                    std::time::SystemTime::now() + ttl,
                    Arc::new(dash),
                ))
            })
            .await?;
        Ok(dash.clone())
    }

    async fn fetch_dash(
        &self,
        bvid: &str,
        cid: i64,
        expanded: bool,
        priority: RequestPriority,
    ) -> Result<DashData, ProviderError> {
        let (epoch, session) = self.request_session().await;
        let mut url = self.api_url("/x/player/playurl");
        url.query_pairs_mut()
            .append_pair("bvid", bvid)
            .append_pair("cid", &cid.to_string())
            .append_pair("qn", if expanded { "120" } else { "80" })
            .append_pair("voice_balance", "1")
            .append_pair("fnver", "0")
            .append_pair("fnval", if expanded { "4048" } else { "1040" })
            .append_pair("fourk", if expanded { "1" } else { "0" });
        let play: PlayData = match self.get_data_with_priority(url, priority).await {
            Ok(play) => play,
            Err(
                error @ ProviderError::Api {
                    code: -403 | -10403 | -101,
                    ..
                },
            ) => {
                let detail = self.playback_detail(bvid, priority).await;
                let restriction = self.playback_restriction(detail.as_ref(), priority).await;
                self.check_request_epoch(epoch)?;
                return Err(restriction.unwrap_or(error));
            }
            Err(error @ ProviderError::Api { code: -404, .. }) => {
                let detail = self.video_detail_after_not_found(bvid, priority).await;
                self.check_request_epoch(epoch)?;
                return Err(detail.err().unwrap_or(error));
            }
            Err(error) => return Err(error),
        };
        let mut part_seconds = None;
        if play.is_preview() || !play.has_audio() {
            if !play.is_preview() && matches!(play.durl.as_deref(), Some([_])) {
                // The part list can remain available even when the detail API fails.
                part_seconds = tokio::time::timeout(
                    Duration::from_secs(3),
                    self.video_pagelist_with_priority(bvid, priority),
                )
                .await
                .ok()
                .and_then(Result::ok)
                .and_then(|parts| parts.into_iter().find(|part| part.cid == cid))
                .map(|part| part.duration_seconds);
            }
            let detail = self.playback_detail(bvid, priority).await;
            let restriction = self.playback_restriction(detail.as_ref(), priority).await;
            self.check_request_epoch(epoch)?;
            if let Some(error) = restriction {
                return Err(error);
            }
            part_seconds = detail
                .as_ref()
                .filter(|detail| detail.bvid == bvid)
                .and_then(|detail| detail.pages.iter().find(|page| page.cid == cid))
                .map(|page| page.duration)
                .or(part_seconds);
        }
        self.check_request_epoch(epoch)?;
        play.into_dash(bvid, cid, part_seconds, session.is_none())
    }

    async fn playback_detail(&self, bvid: &str, priority: RequestPriority) -> Option<DetailData> {
        tokio::time::timeout(
            Duration::from_secs(3),
            self.video_detail_with_priority(bvid, priority),
        )
        .await
        .ok()?
        .ok()
    }

    async fn playback_restriction(
        &self,
        detail: Option<&DetailData>,
        priority: RequestPriority,
    ) -> Option<ProviderError> {
        let detail = detail?;
        if detail.access.blocked_kind(None).is_some() {
            let charge = self.charge_info_with_priority(detail, priority).await;
            return detail
                .access
                .blocked_kind(charge.as_ref())
                .map(ProviderError::AccessRestricted);
        }
        (detail.access.is_upower_preview && !detail.access.is_upower_play)
            .then_some(ProviderError::PreviewOnly)
    }

    #[cfg(test)]
    pub(crate) async fn video_probe_for_platform(
        &self,
        bvid: &str,
        cid: i64,
        height: u32,
        ios: bool,
    ) -> Result<VideoSource, ProviderError> {
        let dash = self.play_dash(bvid, cid, height > 1080).await?;
        dash.video_source(height, ios, false)
    }
    fn select_video_for_platform(
        streams: &[DashStream],
        height: u32,
        ios: bool,
        compatible: bool,
    ) -> Result<VideoSource, ProviderError> {
        let maximum = if compatible {
            if height > 0 { height.min(480) } else { 480 }
        } else if height > 0 {
            height
        } else if ios {
            480
        } else {
            720
        };
        let preferred = if ios && !compatible { "hvc1" } else { "avc" };
        let within_limit = |prefix: &str| {
            streams
                .iter()
                .filter(|s| s.codecs.starts_with(prefix) && s.height > 0 && s.height <= maximum)
                .max_by_key(|s| (s.height, s.bandwidth))
        };
        let preferred_stream = within_limit(preferred);
        let avc_stream = within_limit("avc");
        let stream = if height == 0 || compatible {
            let budget = if ios || compatible {
                650_000
            } else {
                1_200_000
            };
            let compatible = || {
                streams.iter().filter(|s| {
                    s.codecs.starts_with(preferred) && s.height > 0 && s.height <= maximum
                })
            };
            compatible()
                .filter(|s| s.bandwidth <= budget)
                .max_by_key(|s| (s.height, s.bandwidth))
                .or_else(|| compatible().min_by_key(|s| s.bandwidth))
                .or_else(|| {
                    streams
                        .iter()
                        .filter(|s| s.codecs.starts_with("avc"))
                        .min_by_key(|s| s.bandwidth)
                })
        } else {
            match (preferred_stream, avc_stream) {
                (Some(hevc), Some(avc)) if avc.height > hevc.height => Some(avc),
                (preferred, avc) => preferred.or(avc),
            }
        }
        .or_else(|| {
            streams
                .iter()
                .filter(|s| s.codecs.starts_with(preferred) || s.codecs.starts_with("avc"))
                .min_by_key(|s| s.bandwidth)
        })
        .ok_or(ProviderError::NoVideo)?;
        let source = VideoSource {
            backup_urls: if stream.backup_url_camel.is_empty() {
                stream.backup_url.clone()
            } else {
                stream.backup_url_camel.clone()
            },
            video_url: if stream.base_url_camel.is_empty() {
                stream.base_url.clone()
            } else {
                stream.base_url_camel.clone()
            },
            mime_type: if stream.mime_type_camel.is_empty() {
                stream.mime_type.clone()
            } else {
                stream.mime_type_camel.clone()
            },
            codecs: stream.codecs.clone(),
            bandwidth: stream.bandwidth,
        };
        Ok(source)
    }

    pub async fn danmaku(&self, cid: i64) -> Result<Vec<DanmakuItem>, ProviderError> {
        let client = Client::builder()
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .user_agent("Mozilla/5.0 Resonance/0.1")
            .build()?;
        let (epoch, session) = self.request_session().await;
        let lease = self
            .requests
            .acquire(
                requests::Stage::Comments,
                session_uid(session.as_deref()),
                RequestPriority::Foreground,
                true,
            )
            .await?;
        self.check_request_epoch(epoch)?;
        let response = client
            .get(format!("{API_ORIGIN}/x/v1/dm/list.so?oid={cid}"))
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(safe_network_error)?;
        if let Some(error) = lease.http_restriction(response.status(), response.headers()) {
            return Err(error);
        }
        let bytes = response
            .error_for_status()
            .map_err(safe_network_error)?
            .bytes()
            .await
            .map_err(safe_network_error)?;
        let body = if bytes.starts_with(b"<") {
            String::from_utf8_lossy(&bytes).into_owned()
        } else {
            use std::io::Read;
            let mut body = String::new();
            flate2::read::DeflateDecoder::new(bytes.as_ref())
                .read_to_string(&mut body)
                .map_err(|error| ProviderError::DanmakuDecode(error.to_string()))?;
            body
        };
        let items = parse_danmaku(&body);
        let _session = self.session_cookie.read().await;
        self.check_request_epoch(epoch)?;
        lease.succeeded();
        Ok(items)
    }

    fn api_url(&self, path: &str) -> Url {
        #[cfg(test)]
        let origin = &self.api_origin;
        #[cfg(not(test))]
        let origin = API_ORIGIN;
        Url::parse(&format!("{origin}{path}")).expect("static API URL")
    }

    #[cfg(any(not(feature = "external-desktop-plugins"), test))]
    pub(crate) async fn hot_search(
        &self,
        limit: usize,
    ) -> Result<serde_json::Value, ProviderError> {
        let mut url = self.api_url("/x/web-interface/search/square");
        url.query_pairs_mut()
            .append_pair("limit", &limit.to_string())
            .append_pair("platform", "web");
        self.get_data_with_priority(url, RequestPriority::Background)
            .await
    }

    #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
    pub(crate) async fn application_read(
        &self,
        path: &str,
        query: std::collections::BTreeMap<String, String>,
        authenticated: bool,
        signed_query: bool,
    ) -> Result<serde_json::Value, ProviderError> {
        let (epoch, session) = self.request_session().await;
        if authenticated && session.is_none() {
            return Err(ProviderError::NotAuthenticated);
        }
        let priority = if authenticated {
            RequestPriority::Foreground
        } else {
            RequestPriority::Background
        };
        if signed_query {
            let build_url = |salt: &str| {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs();
                let signed = wbi::signed_query(
                    query
                        .iter()
                        .map(|(key, value)| (key.as_str(), value.clone()))
                        .collect(),
                    now,
                    salt,
                );
                let mut url = self.api_url(path);
                url.set_query(Some(&signed));
                url
            };
            let (salt, from_cache) = self.wbi_salt_cached(authenticated).await?;
            self.check_request_epoch(epoch)?;
            let url = build_url(&salt);
            let data = match self.get_data_with_priority(url, priority).await {
                Ok(data) => data,
                Err(error) if from_cache && wbi::is_retryable_failure(&error) => {
                    self.invalidate_wbi_salt(epoch).await;
                    let fresh = self.wbi_salt_fresh(authenticated).await?;
                    self.check_request_epoch(epoch)?;
                    let retry_url = build_url(&fresh);
                    match self.get_data_with_priority(retry_url, priority).await {
                        Ok(data) => data,
                        Err(retry_error) => {
                            if retry_error.is_request_restricted()
                                || wbi::is_retryable_failure(&retry_error)
                            {
                                self.invalidate_wbi_salt(epoch).await;
                            }
                            return Err(retry_error);
                        }
                    }
                }
                Err(error) => {
                    if error.is_request_restricted() || wbi::is_retryable_failure(&error) {
                        self.invalidate_wbi_salt(epoch).await;
                    }
                    return Err(error);
                }
            };
            self.check_request_epoch(epoch)?;
            return Ok(data);
        }
        let mut url = self.api_url(path);
        url.query_pairs_mut().extend_pairs(query);
        self.check_request_epoch(epoch)?;
        let data = self.get_data_with_priority(url, priority).await?;
        self.check_request_epoch(epoch)?;
        Ok(data)
    }

    async fn get_data<T: DeserializeOwned>(&self, url: Url) -> Result<T, ProviderError> {
        self.get_data_with_priority(url, RequestPriority::Foreground)
            .await
    }

    async fn get_data_with_priority<T: DeserializeOwned>(
        &self,
        url: Url,
        priority: RequestPriority,
    ) -> Result<T, ProviderError> {
        let stage = requests::Stage::for_url(&url);
        self.get_data_for(url, stage, priority, None).await
    }

    async fn get_data_for<T: DeserializeOwned>(
        &self,
        url: Url,
        stage: requests::Stage,
        priority: RequestPriority,
        web_url: Option<Url>,
    ) -> Result<T, ProviderError> {
        self.read_json(
            url,
            stage,
            priority,
            web_url,
            |lease, status, headers, value| envelope_data(lease, status, headers, value, false),
        )
        .await
    }

    async fn read_json<T>(
        &self,
        url: Url,
        stage: requests::Stage,
        priority: RequestPriority,
        web_url: Option<Url>,
        parse: impl FnOnce(
            &requests::Lease<'_>,
            reqwest::StatusCode,
            &HeaderMap,
            serde_json::Value,
        ) -> Result<T, ProviderError>,
    ) -> Result<T, ProviderError> {
        let (epoch, session, http) = self.request_session_http().await;
        let lease = self
            .requests
            .acquire(stage, session_uid(session.as_deref()), priority, true)
            .await?;
        let result = async {
            self.check_request_epoch(epoch)?;
            if let Some(web_url) = web_url {
                self.ensure_search_session(epoch, &http, web_url, session.as_deref(), &lease)
                    .await?;
            }
            self.check_request_epoch(epoch)?;
            lease.validate()?;
            // Native queue resolution has a 20 s deadline. Keep the two playurl
            // attempts inside it, including body reads, under one policy lease.
            let playback =
                priority == RequestPriority::Foreground && url.path() == "/x/player/playurl";
            let send = |http: &HttpSession| {
                let request = Self::authenticated_get_with(http, url.clone(), session.as_deref());
                let request = if playback {
                    request.timeout(Duration::from_secs(8))
                } else {
                    request
                };
                async {
                    let response = request.send().await.map_err(safe_network_error)?;
                    response_json(response, &lease, false).await
                }
            };
            let (status, headers, json) = match send(&http).await {
                Err(error @ ProviderError::Network(_))
                    if !lease.is_probe()
                        && ((playback && error.retryable_read())
                            || matches!(&error, ProviderError::Network(e)
                                if e.is_connect() || (e.is_request() && !e.is_timeout()))) =>
                {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    self.check_request_epoch(epoch)?;
                    lease.validate()?;
                    let fresh = HttpSession {
                        client: Self::build_client(http.cookies.clone())
                            .map_err(safe_network_error)?,
                        cookies: http.cookies.clone(),
                    };
                    send(&fresh).await?
                }
                response => response?,
            };
            let data = parse(&lease, status, &headers, json)?;
            let _session = self.session_cookie.read().await;
            self.check_request_epoch(epoch)?;
            lease.succeeded();
            Ok(data)
        }
        .await;
        if result.as_ref().is_err_and(ProviderError::retryable_read) {
            let _session = self.session_cookie.read().await;
            self.check_request_epoch(epoch)?;
            if let Some(error) = lease.extend_failed_probe() {
                return Err(error);
            }
        }
        result
    }

    async fn favorite_data<T: DeserializeOwned>(
        &self,
        url: Url,
        priority: RequestPriority,
    ) -> Result<T, ProviderError> {
        self.get_data_for(url, requests::Stage::Favorites, priority, None)
            .await
    }

    async fn request_session(&self) -> (u64, Option<String>) {
        let session = self.session_cookie.read().await;
        (self.catalog_epoch.load(Ordering::Acquire), session.clone())
    }

    async fn request_session_http(&self) -> (u64, Option<String>, HttpSession) {
        let session = self.session_cookie.read().await;
        let epoch = self.catalog_epoch.load(Ordering::Acquire);
        let http = self.http_session();
        (epoch, session.clone(), http)
    }

    fn check_request_epoch(&self, expected: u64) -> Result<(), ProviderError> {
        if self.catalog_epoch.load(Ordering::Acquire) != expected {
            return Err(ProviderError::AccountChanged);
        }
        Ok(())
    }

    fn authenticated_get_with(
        http: &HttpSession,
        url: Url,
        session: Option<&str>,
    ) -> reqwest::RequestBuilder {
        let request = http.client.get(url.clone());
        match session {
            Some(session) => {
                // Explicit login headers otherwise replace the jar's visitor cookies.
                let visitor = http.cookies.cookies(&url);
                let visitor = visitor
                    .as_ref()
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or("");
                let mut cookies: HashMap<&str, &str> = visitor
                    .split(';')
                    .chain(session.split(';'))
                    .filter_map(|entry| entry.trim().split_once('='))
                    .collect();
                let mut entries: Vec<_> = cookies.drain().collect();
                entries.sort_by_key(|entry| entry.0);
                request.header(
                    COOKIE,
                    entries
                        .into_iter()
                        .map(|(key, value)| format!("{key}={value}"))
                        .collect::<Vec<_>>()
                        .join("; "),
                )
            }
            None => request,
        }
    }

    async fn csrf_token(&self) -> Result<String, ProviderError> {
        let cookie = self
            .session_cookie
            .read()
            .await
            .clone()
            .ok_or(ProviderError::NotAuthenticated)?;
        cookie
            .split(';')
            .map(str::trim)
            .find_map(|part| part.strip_prefix("bili_jct="))
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .ok_or(ProviderError::NotAuthenticated)
    }

    async fn post_data<T: DeserializeOwned>(
        &self,
        url: Url,
        form: &[(&str, String)],
    ) -> Result<T, ProviderError> {
        let (epoch, session, http) = self.request_session_http().await;
        let cookie = session.ok_or(ProviderError::NotAuthenticated)?;
        let stage = requests::Stage::for_url(&url);
        let lease = self
            .requests
            .acquire(
                stage,
                session_uid(Some(&cookie)),
                RequestPriority::Foreground,
                false,
            )
            .await?;
        self.check_request_epoch(epoch)?;
        lease.validate()?;
        let response = http
            .client
            .post(url)
            .header(COOKIE, cookie)
            .form(form)
            .send()
            .await
            .map_err(|_| ProviderError::WriteUnconfirmed)?;
        let (status, headers, json) = response_json(response, &lease, true).await?;
        let data = envelope_data(&lease, status, &headers, json, true)?;
        self.check_request_epoch(epoch)?;
        Ok(data)
    }
}

fn safe_network_error(error: reqwest::Error) -> ProviderError {
    ProviderError::Network(error.without_url())
}

fn session_uid(cookie: Option<&str>) -> u64 {
    cookie
        .into_iter()
        .flat_map(|cookie| cookie.split(';'))
        .find_map(|pair| pair.trim().strip_prefix("DedeUserID=")?.parse().ok())
        .unwrap_or(0)
}

fn inspect_code(
    lease: &requests::Lease<'_>,
    status: reqwest::StatusCode,
    headers: &HeaderMap,
    code: i64,
    data: Option<&serde_json::Value>,
    message: String,
) -> Result<(), ProviderError> {
    if data
        .and_then(|data| data.get("v_voucher"))
        .and_then(serde_json::Value::as_str)
        .is_some_and(|voucher| !voucher.is_empty())
    {
        return Err(lease.restrict(true, Some(status.as_u16()), Some(code), None));
    }
    if requests::is_rate_code(lease.stage(), code) {
        return Err(lease.restrict(
            false,
            Some(status.as_u16()),
            Some(code),
            requests::delay_from_header(headers, std::time::SystemTime::now()),
        ));
    }
    if code != 0 {
        return Err(ProviderError::Api { code, message });
    }
    Ok(())
}

fn is_html_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            let media = value.split(';').next().unwrap_or("").trim();
            media.eq_ignore_ascii_case("text/html")
                || media.eq_ignore_ascii_case("application/xhtml+xml")
        })
}

fn looks_like_html_or_challenge(body: &[u8]) -> bool {
    let sample = &body[..body.len().min(4096)];
    let text = String::from_utf8_lossy(sample);
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("<!doctype html")
        || lower.starts_with("<html")
        || lower.starts_with("<!--")
        || lower.contains("<head")
        || lower.contains("<body")
        || lower.contains("<script")
        || lower.contains("v_voucher")
        || lower.contains("geetest")
        || lower.contains("bili-waf")
        || lower.contains("安全验证")
        || lower.contains("访问被拦截")
        || lower.contains("验证码")
}

async fn response_json(
    response: reqwest::Response,
    lease: &requests::Lease<'_>,
    write: bool,
) -> Result<(reqwest::StatusCode, HeaderMap, serde_json::Value), ProviderError> {
    let status = response.status();
    let headers = response.headers().clone();
    let html_header = is_html_content_type(&headers);
    if status == reqwest::StatusCode::PRECONDITION_FAILED {
        if html_header {
            eprintln!(
                "[bilibili] stage={} status=412 html_challenge=true",
                lease.stage().as_str()
            );
            return Err(lease.restrict(true, Some(status.as_u16()), None, None));
        }
        if let Ok(bytes) = response.bytes().await
            && looks_like_html_or_challenge(&bytes)
        {
            eprintln!(
                "[bilibili] stage={} status=412 html_challenge=true",
                lease.stage().as_str()
            );
            return Err(lease.restrict(true, Some(status.as_u16()), None, None));
        }
        if let Some(error) = lease.http_restriction(status, &headers) {
            return Err(error);
        }
        return Err(lease.restrict(false, Some(status.as_u16()), None, None));
    }
    if let Some(error) = lease.http_restriction(status, &headers) {
        return Err(error);
    }
    if write && (status.is_server_error() || status == reqwest::StatusCode::REQUEST_TIMEOUT) {
        return Err(ProviderError::WriteUnconfirmed);
    }
    let bytes = response
        .error_for_status()
        .map_err(safe_network_error)?
        .bytes()
        .await
        .map_err(|error| {
            if write {
                ProviderError::WriteUnconfirmed
            } else if error.is_timeout() || error.is_connect() {
                safe_network_error(error)
            } else {
                ProviderError::UnexpectedResponse
            }
        })?;
    let json = serde_json::from_slice(&bytes).map_err(|_| {
        if !write && (html_header || looks_like_html_or_challenge(&bytes)) {
            eprintln!(
                "[bilibili] stage={} status={} html_challenge=true",
                lease.stage().as_str(),
                status.as_u16()
            );
            lease.restrict(true, Some(status.as_u16()), None, None)
        } else if write {
            ProviderError::WriteUnconfirmed
        } else {
            eprintln!(
                "[bilibili] stage={} status={} decode=unexpected_response",
                lease.stage().as_str(),
                status.as_u16()
            );
            ProviderError::UnexpectedResponse
        }
    })?;
    Ok((status, headers, json))
}

fn envelope_data<T: DeserializeOwned>(
    lease: &requests::Lease<'_>,
    status: reqwest::StatusCode,
    headers: &HeaderMap,
    value: serde_json::Value,
    write: bool,
) -> Result<T, ProviderError> {
    let invalid = |code: Option<i64>| {
        if write {
            ProviderError::WriteUnconfirmed
        } else {
            match code {
                Some(code) => eprintln!(
                    "[bilibili] stage={} status={} code={code} decode=schema_mismatch",
                    lease.stage().as_str(),
                    status.as_u16()
                ),
                None => eprintln!(
                    "[bilibili] stage={} status={} decode=envelope_mismatch",
                    lease.stage().as_str(),
                    status.as_u16()
                ),
            }
            ProviderError::UnexpectedResponse
        }
    };
    let envelope: Envelope<serde_json::Value> =
        serde_json::from_value(value).map_err(|_| invalid(None))?;
    let code = envelope.code;
    inspect_code(
        lease,
        status,
        headers,
        code,
        envelope.data.as_ref(),
        envelope.message,
    )?;
    match envelope.data {
        Some(data) => serde_json::from_value(data).map_err(|_| invalid(Some(code))),
        None if write => {
            serde_json::from_value(serde_json::Value::Null).map_err(|_| invalid(Some(code)))
        }
        None => Err(invalid(Some(code))),
    }
}

fn parse_danmaku(xml: &str) -> Vec<DanmakuItem> {
    use quick_xml::{Reader, events::Event};
    let mut reader = Reader::from_str(xml);
    let mut result = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(element)) if element.name().as_ref() == "d" => {
                let parameters = element
                    .attributes()
                    .flatten()
                    .find(|attribute| attribute.key.as_ref() == "p")
                    .map(|attribute| attribute.value.into_owned());
                if let Some(parameters) = parameters {
                    let mut content = String::new();
                    loop {
                        match reader.read_event() {
                            Ok(Event::Text(text)) => content.push_str(text.as_ref()),
                            Ok(Event::GeneralRef(entity)) => {
                                let entity_name = entity.as_ref();
                                content.push_str(match entity_name {
                                    "amp" => "&",
                                    "lt" => "<",
                                    "gt" => ">",
                                    "quot" => "\"",
                                    "apos" => "'",
                                    _ => "",
                                })
                            }
                            Ok(Event::End(end)) if end.name().as_ref() == "d" => break,
                            Ok(Event::Eof) | Err(_) => break,
                            _ => {}
                        }
                    }
                    let values: Vec<&str> = parameters.split(',').collect();
                    if values.len() >= 4 {
                        result.push(DanmakuItem {
                            time_seconds: values[0].parse().unwrap_or(0.0),
                            mode: values[1].parse().unwrap_or(1),
                            font_size: values[2].parse().unwrap_or(25),
                            color: values[3].parse().unwrap_or(0xffffff),
                            text: content,
                        });
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    result
}

fn normalize_url(value: &str) -> String {
    let upgraded = if value.starts_with("//") {
        format!("https:{value}")
    } else if let Some(path) = value.strip_prefix("http://") {
        format!("https://{path}")
    } else {
        value.to_owned()
    };
    normalize_bilibili_cover(&upgraded).unwrap_or(upgraded)
}

fn normalize_bilibili_cover(value: &str) -> Option<String> {
    let rest = value.strip_prefix("https://")?;
    let (host, path) = rest.split_once('/')?;
    let host_lower = host.to_ascii_lowercase();
    let number = host_lower.strip_prefix('i')?.strip_suffix(".hdslb.com")?;
    if number.is_empty() || !number.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let path_end = path.find(['?', '#']).unwrap_or(path.len());
    let path = &path[..path_end];
    let image = path.split_once('@').map_or(path, |(image, _)| image);
    let file = image.strip_prefix("bfs/")?;
    let lower = file.to_ascii_lowercase();
    let extension = [".jpg", ".jpeg", ".png", ".webp"]
        .into_iter()
        .find(|extension| lower.ends_with(*extension))?;
    if file.len() <= extension.len() {
        return None;
    }
    Some(format!("https://{host}/bfs/{file}"))
}

fn parse_duration(value: &str) -> u64 {
    value.split(':').fold(0_u64, |total, part| {
        total
            .saturating_mul(60)
            .saturating_add(part.parse().unwrap_or(0))
    })
}

fn clean_html(value: &str) -> String {
    let mut result = String::with_capacity(value.len());
    let mut inside_tag = false;
    for character in value.chars() {
        match character {
            '<' => inside_tag = true,
            '>' => inside_tag = false,
            _ if !inside_tag => result.push(character),
            _ => {}
        }
    }
    result
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

fn suggestion_words(value: &serde_json::Value) -> Vec<String> {
    let mut words = Vec::new();
    if value["code"].as_i64() != Some(0) {
        return words;
    }
    if let Some(tags) = value["result"]["tag"].as_array() {
        for tag in tags {
            if let Some(word) = tag["value"].as_str().or_else(|| tag["term"].as_str()) {
                let word = word.trim();
                if !word.is_empty()
                    && word.chars().count() <= 100
                    && !words.iter().any(|v| v == word)
                {
                    words.push(word.to_owned());
                    if words.len() == 8 {
                        break;
                    }
                }
            }
        }
    }
    words
}

#[cfg(test)]
mod tests {
    #[test]
    fn normalize_url_strips_bilibili_cover_variants_after_scheme_upgrade() {
        use super::normalize_url;

        for (input, expected) in [
            (
                "//i0.hdslb.com/bfs/archive/cover.jpg",
                "https://i0.hdslb.com/bfs/archive/cover.jpg",
            ),
            (
                "http://i1.hdslb.com/bfs/archive/cover.PNG",
                "https://i1.hdslb.com/bfs/archive/cover.PNG",
            ),
            (
                "https://i2.hdslb.com/bfs/archive/cover.jpg?x-oss-process=image/resize,w_200",
                "https://i2.hdslb.com/bfs/archive/cover.jpg",
            ),
            (
                "https://i2.hdslb.com/bfs/archive/cover.jpg@100w_100h",
                "https://i2.hdslb.com/bfs/archive/cover.jpg",
            ),
            (
                "https://i0.hdslb.com/bfs/archive/cover.jpg@100w_100h.webp?x-oss-process=image/resize#preview",
                "https://i0.hdslb.com/bfs/archive/cover.jpg",
            ),
            (
                "https://i0.hdslb.com/bfs/archive/cover.jpg#preview",
                "https://i0.hdslb.com/bfs/archive/cover.jpg",
            ),
            (
                "//i3.hdslb.com/bfs/archive/cover.webp?x=1",
                "https://i3.hdslb.com/bfs/archive/cover.webp",
            ),
            (
                "http://i4.hdslb.com/bfs/archive/cover.jpeg@100w_100h",
                "https://i4.hdslb.com/bfs/archive/cover.jpeg",
            ),
            (
                "https://i0.hdslb.com/bfs/archive/cover.jpg",
                "https://i0.hdslb.com/bfs/archive/cover.jpg",
            ),
        ] {
            assert_eq!(normalize_url(input), expected, "{input}");
        }
    }

    #[test]
    fn normalize_url_keeps_other_or_invalid_urls_unchanged() {
        use super::normalize_url;

        for input in [
            "",
            "not a url",
            "https://example.test/cover.jpg?x-oss-process=image/resize",
            "//example.test/cover.jpg",
            "https://i0.hdslb.com/bfs/archive/cover?x=1",
            "https://i0.hdslb.com/bfs/.jpg?x=1",
            "https://i0.hdslb.com/not-bfs/cover.jpg?x=1",
            "https://i0.hdslb.com:443/bfs/archive/cover.jpg?x=1",
            "https://i.hdslb.com/bfs/archive/cover.jpg?x=1",
            "https://evil.hdslb.com/bfs/archive/cover.jpg?x=1",
        ] {
            let expected = match input {
                "//example.test/cover.jpg" => "https://example.test/cover.jpg",
                _ => input,
            };
            assert_eq!(normalize_url(input), expected, "{input}");
        }
    }

    #[tokio::test]
    async fn search_exposes_review_counts_from_the_existing_response() {
        use axum::{Json, Router, routing::get};
        use serde_json::json;

        let app = Router::new().route(
            "/x/web-interface/search/type",
            get(|| async {
                Json(json!({"code": 0, "data": {"result": [
                    {"review": 92}, {"review": "123"}, {"review": 0}, {"review": "0"},
                    {}, {"review": null}, {"review": "invalid"}, {"review": -1}
                ]}}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut provider = super::BilibiliProvider::new().unwrap();
        provider.api_origin = format!("http://{}", listener.local_addr().unwrap());
        provider.requests = super::Arc::new(super::requests::Policy::new(None));
        *provider.search_session.lock().await =
            Some(provider.catalog_epoch.load(super::Ordering::Acquire));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let page = provider.search("music", 1, 20).await.unwrap();
        let counts: Vec<_> = page.items.iter().map(|item| item.comment_count).collect();
        assert_eq!(
            counts,
            [
                Some(92),
                Some(123),
                Some(0),
                Some(0),
                None,
                None,
                None,
                None
            ]
        );
        let items = serde_json::to_value(page.items).unwrap();
        assert_eq!(items[2]["commentCount"], 0);
        assert!(items[4].get("commentCount").is_none());
        server.abort();
    }

    #[tokio::test]
    async fn video_parts_and_direct_search_expose_stat_reply() {
        use axum::{Json, Router, extract::Query, routing::get};
        use serde_json::json;
        use std::collections::HashMap;

        let app = Router::new().route(
            "/x/web-interface/view",
            get(|Query(query): Query<HashMap<String, String>>| async move {
                let bvid = &query["bvid"];
                let mut data = json!({
                    "bvid": bvid, "aid": 7, "title": "Video", "pic": "",
                    "owner": {"mid": 1, "name": "Owner"},
                    "pages": [{"cid": 7, "page": 1, "part": "Song", "duration": 240}]
                });
                match bvid.as_str() {
                    "BV1GJ411x7h7" => data["stat"] = json!({"view": 42, "reply": 9}),
                    "BV1Wr4218772" => data["stat"] = json!({"view": 42, "reply": 0}),
                    "BV1Xt4y1m7v3" => data["stat"] = json!({"view": 42}),
                    _ => {}
                }
                Json(json!({"code": 0, "data": data}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut provider = super::BilibiliProvider::new().unwrap();
        provider.api_origin = format!("http://{}", listener.local_addr().unwrap());
        provider.requests = super::Arc::new(super::requests::Policy::new(None));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        for (bvid, expected) in [
            ("BV1GJ411x7h7", Some(9)),
            ("BV1Wr4218772", Some(0)),
            ("BV1Xt4y1m7v3", None),
            ("BV1AB411x7h8", None),
        ] {
            let detail = provider.video_parts(bvid).await.unwrap();
            let items = provider
                .search(&format!("https://www.bilibili.com/video/{bvid}"), 1, 20)
                .await
                .unwrap()
                .items;
            assert_eq!(detail.comment_count, expected);
            assert_eq!(items[0].comment_count, expected);
            let serialized = serde_json::to_value(detail).unwrap();
            assert_eq!(
                serialized.get("commentCount").and_then(|v| v.as_u64()),
                expected
            );
        }
        server.abort();
    }

    #[tokio::test]
    async fn timed_out_audio_reports_the_source_stage_without_the_url() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/?token=private", listener.local_addr().unwrap());
        let error = reqwest::Client::new()
            .get(url)
            .timeout(std::time::Duration::from_millis(50))
            .send()
            .await
            .unwrap_err();
        let error =
            crate::interface::error::CommandError::audio_source(super::safe_network_error(error));
        assert_eq!(error.code, "source_timeout");
        assert!(error.retryable);
        assert!(!error.message.contains("token"));
    }

    #[tokio::test]
    async fn playback_read_retries_one_transient_failure_but_respects_server_backoff() {
        use axum::{Router, http::StatusCode, routing::get};
        use std::sync::atomic::{AtomicUsize, Ordering};
        for (status, retry_after, attempts) in [
            (StatusCode::BAD_GATEWAY, false, 2),
            (StatusCode::SERVICE_UNAVAILABLE, true, 1),
            (StatusCode::FORBIDDEN, false, 1),
            (StatusCode::TOO_MANY_REQUESTS, false, 1),
        ] {
            let calls = super::Arc::new(AtomicUsize::new(0));
            let count = calls.clone();
            let app = Router::new().route(
                "/x/player/playurl",
                get(move || {
                    let attempt = count.fetch_add(1, Ordering::SeqCst);
                    async move {
                        let mut headers = axum::http::HeaderMap::new();
                        if retry_after {
                            headers
                                .insert("retry-after", axum::http::HeaderValue::from_static("30"));
                        }
                        if attempt == 0 {
                            (status, headers, "")
                        } else {
                            (StatusCode::OK, headers, r#"{"code":0,"data":42}"#)
                        }
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut provider = super::BilibiliProvider::new().unwrap();
            provider.api_origin = format!("http://{}", listener.local_addr().unwrap());
            provider.requests = super::Arc::new(super::requests::Policy::new(None));
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let result = provider
                .get_data_with_priority::<i32>(
                    provider.api_url("/x/player/playurl"),
                    super::RequestPriority::Foreground,
                )
                .await;
            server.abort();
            assert_eq!(calls.load(Ordering::SeqCst), attempts);
            assert_eq!(result.ok(), (attempts == 2).then_some(42));
        }
    }

    #[tokio::test]
    async fn not_found_playback_probes_the_video_before_skipping() {
        use super::{BilibiliProvider, RequestPriority};
        use crate::interface::error::CommandError;
        use axum::{Json, Router, routing::get};
        use serde_json::json;

        let bvid = "BV1GJ411x7h7";
        for (detail_code, expected) in [
            (-404, "source_expired"),
            (62002, "source_expired"),
            (62004, "source_expired"),
            (62012, "source_expired"),
            (-412, "bili_rate_limited"),
            (0, "provider_error"),
        ] {
            let not_found = || async { Json(json!({"code": -404, "message": "not found"})) };
            let app = Router::new()
                .route("/x/player/playurl", get(not_found))
                .route("/x/player/pagelist", get(not_found))
                .route(
                    "/x/web-interface/view",
                    get(move || async move {
                        Json(json!({
                            "code": detail_code,
                            "data": {
                                "bvid": bvid, "aid": 7, "title": "Video", "pic": "",
                                "owner": {"mid": 1, "name": "Owner"},
                                "pages": [{"cid": 7, "page": 1, "part": "Part", "duration": 42}]
                            }
                        }))
                    }),
                );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut provider = BilibiliProvider::new().unwrap();
            provider.api_origin = format!("http://{}", listener.local_addr().unwrap());
            provider.requests = super::Arc::new(super::requests::Policy::new(None));
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

            let error = provider
                .fetch_dash(bvid, 99, false, RequestPriority::Foreground)
                .await
                .err()
                .expect("playurl failed");
            let error = CommandError::audio_source(error);
            assert_eq!(error.code, expected, "playurl, detail code {detail_code}");
            if expected == "source_expired" {
                assert!(!error.retryable);
                let parts_error = provider.video_parts(bvid).await.unwrap_err();
                assert_eq!(CommandError::audio_source(parts_error).code, expected);
            }

            provider.requests = super::Arc::new(super::requests::Policy::new(None));
            let pages = provider.video_pagelist(bvid).await;
            if detail_code == 0 {
                assert_eq!(pages.unwrap()[0].cid, 7);
            } else {
                let error = CommandError::audio_source(pages.unwrap_err());
                assert_eq!(error.code, expected, "pagelist, detail code {detail_code}");
            }
            server.abort();
        }
    }

    #[test]
    fn subscribed_seasons_filter_mixed_pages_without_stopping_pagination() {
        use super::CollectedFoldersData;
        use serde_json::{from_value, json};

        let page: CollectedFoldersData = from_value(json!({
            "has_more": true,
            "list": [
                {"type": 11, "id": 555, "fid": 1, "title":"外部收藏夹", "media_count":3},
                {"type":11,"id":0,"title":"无效"},
                {"type": 21, "id": 9465322, "fid": 0, "mid": 3747575452667567_i64,
                 "title": "合集", "cover": "//example.test/cover.jpg", "media_count": 0,
                 "upper": {"mid": 3747575452667567_i64, "name": "UP 主"}},
                {"type": 21, "id": 0, "mid": 12},
                {"type": 21, "id": 123}
            ]
        }))
        .unwrap();
        let page = page.into_season_page(1);
        assert_eq!(page.folders.len(), 1);
        assert_eq!(page.folders[0].id, 555);
        assert_eq!(page.folders[0].media_count, 3);
        assert_eq!(page.next_page, Some(2));
        assert_eq!(page.items.len(), 1);
        let item = &page.items[0];
        assert_eq!(item.reference, "season:3747575452667567:9465322");
        assert_eq!(item.title, "合集");
        assert_eq!(item.cover_url, "https://example.test/cover.jpg");
        assert_eq!(item.uploader_name, "UP 主");
        assert_eq!(item.video_count, Some(0));

        let page: CollectedFoldersData = from_value(json!({
            "has_more": true,
            "list": [{"type": 11, "id": 556}]
        }))
        .unwrap();
        let page = page.into_season_page(2);
        assert!(page.items.is_empty());
        assert_eq!(page.next_page, Some(3));

        let page: CollectedFoldersData = from_value(json!({
            "has_more": false,
            "list": null
        }))
        .unwrap();
        assert_eq!(page.into_season_page(3).next_page, None);
    }

    #[test]
    fn access_flags_distinguish_early_access_exclusive_and_paid() {
        use super::{AccessFlags, ChargeInfo, VideoAccess};
        use serde_json::{from_value, json};

        let charge: AccessFlags = from_value(json!({
            "is_upower_exclusive": true,
            "is_upower_play": false,
            "is_upower_preview": true,
            "rights": { "pay": 0, "arc_pay": 0, "ugc_pay": 0 }
        }))
        .unwrap();
        let early: ChargeInfo = from_value(json!({
            "show_info": { "high_level": { "title": "该视频为「充电包」充电抢先看视频" } }
        }))
        .unwrap();
        let exclusive: ChargeInfo = from_value(json!({
            "show_info": { "high_level": { "title": "该视频为「大开大合」专属视频" } }
        }))
        .unwrap();
        assert_eq!(
            charge.kind(Some(&early)),
            Some(VideoAccess::ChargeEarlyAccess)
        );
        assert_eq!(
            charge.kind(Some(&exclusive)),
            Some(VideoAccess::ChargeExclusive)
        );
        assert_eq!(
            charge.blocked_kind(None),
            Some(VideoAccess::ChargeExclusive)
        );
        let entitled = AccessFlags {
            is_upower_play: true,
            ..charge
        };
        assert_eq!(
            entitled.kind(Some(&early)),
            Some(VideoAccess::ChargeEarlyAccess)
        );
        assert_eq!(entitled.blocked_kind(Some(&early)), None);

        let paid: AccessFlags = from_value(json!({"rights":{"ugc_pay":1}})).unwrap();
        assert_eq!(paid.kind(None), Some(VideoAccess::Paid));
        let public: AccessFlags =
            from_value(json!({"rights":{"arc_pay":1,"free_watch":1}})).unwrap();
        assert_eq!(public.kind(None), None);
        let legacy: AccessFlags = from_value(json!({"rights":null})).unwrap();
        assert_eq!(legacy.kind(None), None);
        assert_eq!(AccessFlags::default().kind(None), None);
    }

    #[test]
    fn preview_durl_cannot_supply_audio_or_video() {
        use super::{PlayData, ProviderError};
        use serde_json::{from_value, json};

        for (timelength, part_seconds) in [(3365941, None), (654989, Some(3366))] {
            let response = json!({
                "timelength": timelength, "format":"hdmp4", "dash":null,
                "durl":[{"length":654989,"size":9000000,"url":"https://cdn.test/preview.mp4"}]
            });
            let guest: PlayData = from_value(response.clone()).unwrap();
            assert!(matches!(
                guest.into_dash("BVtest", 42, part_seconds, true),
                Err(ProviderError::NotAuthenticated)
            ));
            let signed_in: PlayData = from_value(response).unwrap();
            assert!(matches!(
                signed_in.into_dash("BVtest", 42, part_seconds, false),
                Err(ProviderError::PreviewOnly)
            ));
        }
        let response: PlayData = from_value(json!({
            "dash":{"audio":[{"baseUrl":"https://cdn.test/audio","codecs":"mp4a.40.2"}]}, "is_preview":1
        }))
        .unwrap();
        assert!(response.has_audio());
        assert!(matches!(
            response.into_dash("BVtest", 42, None, true),
            Err(ProviderError::PreviewOnly)
        ));
    }

    fn reported_mp4() -> serde_json::Value {
        serde_json::json!({
            "format":"hdmp4", "quality":64, "timelength":225419, "dash":null,
            "durl":[{
                "order":1,"length":225419,"size":9070502,
                "url":"https://cdn.test/3939226-1-48.mp4?token=example",
                "backup_url":["https://mirror.test/3939226-1-48.mp4?token=example",
                    "http://mirror.test/3939226-1-48.mp4","https://mirror.test/stream.flv?mp4=1"]
            }]
        })
    }

    #[tokio::test]
    async fn complete_durl_supplies_selected_startup_retry_and_video_sources() {
        use super::{BilibiliProvider, RequestPriority};
        use serde_json::json;
        let provider = BilibiliProvider::new().unwrap();
        let (bvid, cid) = ("BV1fs411U7ot", 3939226);
        for dash in [
            json!(null),
            json!({"audio":null,"video":null}),
            json!({
                "audio":[{"codecs":"ec-3","baseUrl":"https://cdn.test/dolby"}, {"codecs":"mp4a.40.2"}]
            }),
        ] {
            let mut response = reported_mp4();
            response["dash"] = dash;
            provider.seed_playurl(bvid, cid, response, 225).await;
            let selected = provider
                .playback_source_with_quality(bvid, cid, 30251)
                .await
                .unwrap();
            let (startup, upgrade) = provider
                .playback_startup_sources(bvid, cid, 30280)
                .await
                .unwrap();
            let compatible = provider.compatible_audio_source(bvid, cid).await.unwrap();
            assert!(upgrade.is_none());
            for source in [selected, startup, compatible] {
                assert_eq!(source.quality_id, 0);
                assert_eq!(source.mime_type, "video/mp4");
                assert!(source.codecs.is_empty());
                assert_eq!(source.bandwidth, 321_907);
                assert_eq!(
                    source.audio_url,
                    "https://cdn.test/3939226-1-48.mp4?token=example"
                );
                assert_eq!(
                    source.backup_urls,
                    ["https://mirror.test/3939226-1-48.mp4?token=example"]
                );
            }
            for (height, ios) in [(0, false), (480, true), (2160, false)] {
                let video = provider
                    .video_probe_for_platform(bvid, cid, height, ios)
                    .await
                    .unwrap();
                assert_eq!(
                    video.video_url,
                    "https://cdn.test/3939226-1-48.mp4?token=example"
                );
                assert_eq!(video.backup_urls.len(), 1);
                assert_eq!(video.mime_type, "video/mp4");
                assert!(video.codecs.is_empty());
            }
            let options = provider
                .media_options(bvid, cid, RequestPriority::Foreground)
                .await
                .unwrap();
            assert!(options.progressive_mp4);
            assert!(options.audio.is_empty());
            assert!(options.video.is_empty());
        }
    }

    #[test]
    fn rejects_unverified_durl_and_preserves_usable_dash_tracks() {
        use super::{PlayData, ProviderError};
        use serde_json::{from_value, json};
        let parse = |response, part_seconds| {
            from_value::<PlayData>(response)
                .unwrap()
                .into_dash("BVtest", 42, part_seconds, true)
        };
        for part_seconds in [None, Some(0), Some(100)] {
            assert!(matches!(
                parse(reported_mp4(), part_seconds),
                Err(ProviderError::NoAudio)
            ));
        }
        for (field, value) in [
            ("url", json!("https://cdn.test/sample.flv?name=sample.mp4")),
            ("url", json!("http://cdn.test/sample.mp4")),
            ("url", json!("not-a-url")),
            ("url", json!("https://user@cdn.test/sample.mp4")),
            ("order", json!(2)),
            ("length", json!(0)),
            ("size", json!(0)),
        ] {
            let mut response = reported_mp4();
            response["durl"][0][field] = value;
            assert!(matches!(
                parse(response, Some(225)),
                Err(ProviderError::NoAudio)
            ));
        }
        let mut response = reported_mp4();
        response["format"] = json!("flv");
        response["durl"] = json!([
            {"order":1,"url":"https://cdn.test/sample-1.flv","length":110000,"size":1000},
            {"order":2,"url":"https://cdn.test/sample-2.flv","length":115419,"size":1000}
        ]);
        assert!(matches!(
            parse(response.clone(), Some(225)),
            Err(ProviderError::NoAudio)
        ));
        response["format"] = json!("hdmp4");
        response["durl"][0] = reported_mp4()["durl"][0].clone();
        assert!(matches!(
            parse(response, Some(225)),
            Err(ProviderError::NoAudio)
        ));

        let mut response = reported_mp4();
        response["dash"] = json!({
            "audio":[{"baseUrl":"https://cdn.test/audio","id":30280,"codecs":"mp4a.40.2"}],
            "video":[{"baseUrl":"https://cdn.test/video","height":720,"codecs":"avc1.64001f"}]
        });
        let dash = parse(response.clone(), None).unwrap();
        assert!(dash.progressive_mp4.is_none());
        assert_eq!(dash.audio_sources(0, true).unwrap().0.quality_id, 30280);
        assert_eq!(
            dash.video_source(0, false, false).unwrap().video_url,
            "https://cdn.test/video"
        );

        response["dash"]["audio"] = json!(null);
        let dash = parse(response, Some(225)).unwrap();
        assert_eq!(
            dash.audio_sources(0, true).unwrap().0.mime_type,
            "video/mp4"
        );
        assert_eq!(
            dash.video_source(0, false, false).unwrap().video_url,
            "https://cdn.test/video"
        );
    }

    #[tokio::test]
    #[ignore = "manual read-only check against Bilibili and its CDN"]
    async fn live_reported_progressive_mp4() {
        use super::{BilibiliProvider, RequestPriority};
        let provider = BilibiliProvider::new().unwrap();
        let (bvid, cid) = ("BV1fs411U7ot", 3939226);
        let source = provider.playback_source(bvid, cid).await.unwrap();
        let video = provider.video_source(bvid, cid).await.unwrap();
        assert_eq!(source.mime_type, "video/mp4");
        assert_eq!(source.audio_url, video.video_url);
        assert!(!source.backup_urls.is_empty());
        assert!(
            provider
                .media_options(bvid, cid, RequestPriority::Foreground)
                .await
                .unwrap()
                .progressive_mp4
        );
        let proxy = crate::infrastructure::media_proxy::MediaProxy::start()
            .await
            .unwrap();
        let url = proxy
            .register_stream(source.audio_url, source.backup_urls, source.mime_type)
            .await;
        let response = reqwest::Client::new()
            .get(url)
            .header("range", "bytes=0-63")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.headers()["content-type"], "video/mp4");
        assert_eq!(&response.bytes().await.unwrap()[4..8], b"ftyp");
    }

    #[tokio::test]
    #[ignore = "requires access to Bilibili and current guest restrictions"]
    async fn live_charge_restrictions_on_reported_videos() {
        use super::{BilibiliProvider, ProviderError, VideoAccess};
        let provider = BilibiliProvider::new().unwrap();
        for (bvid, expected) in [
            ("BV1Thsr68Edj", VideoAccess::ChargeEarlyAccess),
            ("BV1FZNZ67EaP", VideoAccess::ChargeExclusive),
            ("BV1Ns9uBiEkj", VideoAccess::ChargeExclusive),
        ] {
            let detail = provider.video_parts(bvid).await.unwrap();
            assert_eq!(detail.access, Some(expected), "{bvid}");
            let cid = detail.parts[0].cid;
            assert!(
                matches!(provider.playback_source(bvid, cid).await, Err(ProviderError::AccessRestricted(kind)) if kind == expected),
                "{bvid}"
            );
        }
        let bvid = "BV1GJ411x7h7";
        let detail = provider.video_parts(bvid).await.unwrap();
        assert_eq!(detail.access, None);
        assert!(
            provider
                .playback_source(bvid, detail.parts[0].cid)
                .await
                .is_ok()
        );
    }

    #[test]
    fn platform_video_profiles_keep_native_codec_and_bandwidth_preferences() {
        let streams: Vec<super::DashStream> = serde_json::from_value(serde_json::json!([
            {"height":720,"bandwidth":900000,"codecs":"avc1.64001f","baseUrl":"https://cdn.test/avc720","mimeType":"video/mp4"},
            {"height":480,"bandwidth":500000,"codecs":"hvc1.1.6.L93.90","baseUrl":"https://cdn.test/hevc480","mimeType":"video/mp4"},
            {"height":360,"bandwidth":300000,"codecs":"avc1.64001e","baseUrl":"https://cdn.test/avc360","mimeType":"video/mp4"}
        ])).unwrap();
        let mac =
            super::BilibiliProvider::select_video_for_platform(&streams, 0, false, false).unwrap();
        let ios =
            super::BilibiliProvider::select_video_for_platform(&streams, 0, true, false).unwrap();
        assert_eq!(mac.video_url, "https://cdn.test/avc720");
        assert_eq!(ios.video_url, "https://cdn.test/hevc480");
        let car =
            super::BilibiliProvider::select_video_for_platform(&streams, 0, false, true).unwrap();
        assert_eq!(car.video_url, "https://cdn.test/avc360");
        let compatible_retry =
            super::BilibiliProvider::select_video_for_platform(&streams, 1080, false, true)
                .unwrap();
        assert_eq!(compatible_retry.video_url, car.video_url);
        assert!(crate::infrastructure::fragmented_mp4::prefer_segmented(
            1800,
            &mac.codecs
        ));
        assert!(crate::infrastructure::fragmented_mp4::prefer_segmented(
            1800,
            &ios.codecs
        ));
    }
    #[test]
    fn optional_loudness_metadata_preserves_dash_audio_and_is_bound_to_the_part() {
        for volume in [
            serde_json::Value::Null,
            serde_json::json!({"measured_i":-12,"measured_tp":0}),
            serde_json::json!({"measured_i":"broken"}),
            serde_json::json!("broken"),
        ] {
            let response = serde_json::json!({"volume":volume,"dash":{"audio":[{"id":30280,"baseUrl":"https://cdn.test/audio","bandwidth":192000}],"video":[]}});
            let dash = serde_json::from_value::<super::PlayData>(response)
                .unwrap()
                .into_dash("BVtest", 42, None, true)
                .unwrap();
            assert_eq!(dash.audio[0].id, 30280);
            assert_eq!(dash.audio[0].bandwidth, 192000);
            assert_eq!(
                dash.loudness.is_some(),
                volume["measured_i"].as_f64().is_some()
            );
            if let Some(d) = dash.loudness {
                assert!(d.valid_for("BVtest", 42));
                assert!(!d.valid_for("BVtest", 43));
                assert_eq!(d.gain_db(), -7.0);
            }
        }
    }

    #[test]
    fn dash_cache_never_outlives_a_signed_source_deadline() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let dash = |deadline| {
            serde_json::from_value::<super::DashData>(serde_json::json!({"audio":[{"baseUrl":format!("https://cdn.test/audio?deadline={deadline}")}]})).unwrap()
        };
        assert!(super::dash_cache_ttl(&dash(now + 45)) <= std::time::Duration::from_secs(15));
        assert_eq!(super::dash_cache_ttl(&dash(now + 600)), super::DASH_TTL);
        assert_eq!(
            super::dash_cache_ttl(&dash(now - 1)),
            std::time::Duration::ZERO
        );
        let mut response = reported_mp4();
        response["durl"][0]["url"] =
            serde_json::json!(format!("https://cdn.test/sample.mp4?deadline={}", now + 45));
        let mp4 = serde_json::from_value::<super::PlayData>(response)
            .unwrap()
            .into_dash("BVtest", 42, Some(225), true)
            .unwrap();
        assert!(super::dash_cache_ttl(&mp4) <= std::time::Duration::from_secs(15));
    }

    #[test]
    fn suggestions_use_plain_values_and_ignore_invalid_or_duplicate_items() {
        let value = serde_json::json!({"code":0,"result":{"tag":[
            {"name":"<em>歌曲</em>","value":"歌曲精选"}, {"value":"歌曲精选"},
            {"term":"演唱会"}, {"value":" "}, {"name":"HTML only"}
        ]}});
        assert_eq!(super::suggestion_words(&value), vec!["歌曲精选", "演唱会"]);
        assert!(super::suggestion_words(&serde_json::json!({"code":-1})).is_empty());
    }

    #[tokio::test]
    #[ignore = "requires live Bilibili network access"]
    async fn live_search_suggestions() {
        let provider = super::BilibiliProvider::new().unwrap();
        let words = provider.search_suggestions("周杰伦").await.unwrap();
        assert!(!words.is_empty());
        assert!(words.len() <= 8);
        assert!(words.iter().all(|v| !v.contains("<em")));
    }
    use super::{clean_html, parse_danmaku, parse_duration};

    #[test]
    fn parses_variable_length_duration() {
        assert_eq!(parse_duration("04:12"), 252);
        assert_eq!(parse_duration("1:02:03"), 3723);
    }

    #[tokio::test]
    async fn favorite_reads_share_one_request_gate_across_provider_instances() {
        use axum::{Json, Router, routing::get};
        let times = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = times.clone();
        let app = Router::new().route(
            "/favorites",
            get(move || {
                observed.lock().unwrap().push(std::time::Instant::now());
                async { Json(serde_json::json!({"code":0,"data":{"value":1}})) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url: super::Url = format!("http://{}/favorites", listener.local_addr().unwrap())
            .parse()
            .unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let a = super::BilibiliProvider::new().unwrap();
        let b = super::BilibiliProvider::new().unwrap();
        let (x, y) = tokio::join!(
            a.favorite_data::<serde_json::Value>(url.clone(), super::RequestPriority::Foreground),
            b.favorite_data::<serde_json::Value>(url, super::RequestPriority::Foreground)
        );
        assert!(x.is_ok() && y.is_ok());
        let times = times.lock().unwrap();
        assert_eq!(times.len(), 2);
        assert!(times[1].duration_since(times[0]) >= std::time::Duration::from_millis(450));
        server.abort();
    }

    #[test]
    fn read_retry_policy_excludes_rate_limits_authentication_and_missing_content() {
        for code in [-352, -412, -509, -799, -101, -400, -404, 0] {
            assert!(
                !super::ProviderError::Api {
                    code,
                    message: String::new()
                }
                .retryable_read()
            );
        }
    }

    #[test]
    fn favorite_pagination_requires_the_last_page_marker() {
        assert!(serde_json::from_value::<super::FavoritePage>(serde_json::json!({})).is_err());
        let empty = serde_json::from_value::<super::FavoritePage>(serde_json::json!({
            "medias": null,
            "has_more": false
        }))
        .unwrap();
        assert!(empty.medias.is_none() && !empty.has_more);
    }

    #[tokio::test]
    async fn mutation_accepts_null_acknowledgement_but_rejects_api_failure() {
        use super::{BilibiliProvider, Url};
        use axum::{Json, Router, routing::post};
        let app = Router::new()
            .route(
                "/ok",
                post(|| async { Json(serde_json::json!({"code":0,"data":null})) }),
            )
            .route(
                "/fail",
                post(|| async {
                    Json(serde_json::json!({"code":-101,"message":"not logged in","data":null}))
                }),
            );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = socket.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
        let provider = BilibiliProvider::new().unwrap();
        provider
            .set_session_cookie(Some("SESSDATA=test".into()))
            .await;
        let ok: Url = format!("http://{address}/ok").parse().unwrap();
        let fail: Url = format!("http://{address}/fail").parse().unwrap();
        assert!(
            provider
                .post_data::<serde_json::Value>(ok, &[])
                .await
                .unwrap()
                .is_null()
        );
        assert!(
            provider
                .post_data::<serde_json::Value>(fail, &[])
                .await
                .is_err()
        );
        server.abort();
    }

    #[tokio::test]
    async fn search_initializes_visitor_cookie_and_does_not_retry_412() {
        use super::{Arc, BilibiliProvider, COOKIE, HeaderMap, Url};
        use axum::{
            Router,
            body::Body,
            http::{Response, StatusCode},
            routing::get,
        };
        use reqwest::header::SET_COOKIE;
        use std::sync::atomic::{AtomicUsize, Ordering};
        for failures in [0usize, 1] {
            let homes = Arc::new(AtomicUsize::new(0));
            let searches = Arc::new(AtomicUsize::new(0));
            let home_count = homes.clone();
            let search_count = searches.clone();
            let router = Router::new()
                .route("/", get(move || {
                    let count = home_count.clone();
                    async move {
                        count.fetch_add(1, Ordering::SeqCst);
                        Response::builder().header(SET_COOKIE, "buvid3=visitor-session; Path=/")
                            .body(Body::from("website")).unwrap()
                    }
                }))
                .route("/search", get(move |headers: HeaderMap| {
                    let count = search_count.clone();
                    async move {
                        let cookie = headers.get(COOKIE).unwrap().to_str().unwrap();
                        assert!(cookie.contains("buvid3=visitor-session"));
                        assert!(cookie.contains("SESSDATA=saved-login"));
                        let call = count.fetch_add(1, Ordering::SeqCst);
                        if call < failures { return Response::builder().status(StatusCode::PRECONDITION_FAILED).body(Body::empty()).unwrap(); }
                        Response::builder().header("content-type", "application/json")
                            .body(Body::from(r#"{"code":0,"message":"ok","data":{"page":1,"pagesize":20,"numResults":1,"result":[]}}"#)).unwrap()
                    }
                }));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                axum::serve(listener, router).await.unwrap();
            });
            let mut provider = BilibiliProvider::new().unwrap();
            provider.requests = Arc::new(super::requests::Policy::new(None));
            provider
                .set_session_cookie(Some("SESSDATA=saved-login".into()))
                .await;
            let web: Url = format!("http://{address}/").parse().unwrap();
            let search: Url = format!("http://{address}/search").parse().unwrap();
            let result = provider.search_response(search.clone(), web.clone()).await;
            assert_eq!(searches.load(Ordering::SeqCst), 1);
            assert_eq!(homes.load(Ordering::SeqCst), 1);
            if failures == 0 {
                assert_eq!(result.unwrap().num_results, 1);
                // An initialized provider does not reload the website for each keyword.
                provider.search_response(search, web).await.unwrap();
                assert_eq!(searches.load(Ordering::SeqCst), 2);
            } else {
                assert!(matches!(result, Err(super::ProviderError::RateLimited(_))));
                assert!(matches!(
                    provider.search_response(search, web).await,
                    Err(super::ProviderError::RateLimited(_))
                ));
                assert_eq!(searches.load(Ordering::SeqCst), 1);
            }
            assert_eq!(homes.load(Ordering::SeqCst), 1);
            server.abort();
        }
    }

    #[tokio::test]
    async fn verification_envelope_is_checked_before_typed_result_and_scoped_to_account() {
        use axum::{Json, Router, routing::get};
        let router = Router::new().route(
            "/probe",
            get(|| async {
                Json(serde_json::json!({"code": 0, "data": {"v_voucher": "do-not-disclose"}}))
            }),
        );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/probe", socket.local_addr().unwrap())
            .parse::<super::Url>()
            .unwrap();
        let server = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
        let mut provider = super::BilibiliProvider::new().unwrap();
        provider.requests = super::Arc::new(super::requests::Policy::new(None));
        provider
            .set_session_cookie(Some("DedeUserID=42".into()))
            .await;
        let result = provider
            .get_data_with_priority::<Vec<String>>(url, super::RequestPriority::Foreground)
            .await;
        let error = crate::interface::error::CommandError::bilibili(result.unwrap_err());
        let serialized = serde_json::to_value(error).unwrap();
        assert_eq!(serialized["code"], "bili_verification_required");
        assert_eq!(serialized["upstreamCode"], 0);
        assert_eq!(serialized["httpStatus"], 200);
        assert!(!serialized.to_string().contains("do-not-disclose"));
        assert!(matches!(
            provider
                .requests
                .acquire(
                    super::requests::Stage::Catalog,
                    42,
                    super::RequestPriority::Background,
                    true
                )
                .await,
            Err(super::ProviderError::VerificationRequired(_))
        ));
        assert!(
            provider
                .requests
                .acquire(
                    super::requests::Stage::Catalog,
                    43,
                    super::RequestPriority::Background,
                    true
                )
                .await
                .is_ok()
        );
        server.abort();
    }

    #[test]
    fn search_data_deserializes_null_object_and_malformed_items_tolerantly() {
        use super::{FavoriteVideo, SearchData};
        use serde_json::{from_value, json};

        for raw_result in [json!(null), json!({}), json!("empty"), json!(42)] {
            let parsed: SearchData = from_value(json!({
                "result": raw_result,
                "numResults": null,
                "page": "2",
                "pagesize": null
            }))
            .unwrap();
            assert!(parsed.result.is_empty());
            assert_eq!(parsed.num_results, 0);
            assert_eq!(parsed.page, 2);
            assert_eq!(parsed.page_size, 0);
        }

        let mixed: SearchData = from_value(json!({
            "numResults": "12",
            "page": 1,
            "pagesize": "20",
            "result": [
                {
                    "bvid": "BV1GJ411x7h7",
                    "title": "Valid <em>One</em>",
                    "author": "UP",
                    "mid": "42",
                    "pic": "//i0.hdslb.com/a.jpg",
                    "duration": "03:45",
                    "play": "9876",
                    "review": "12",
                    "pubdate": "1700000000",
                    "description": null
                },
                null,
                "unexpected-string",
                123,
                {"bvid": 99999, "title": "Broken bvid type"},
                {"bvid": "BV1broken0001", "title": ["Broken title type"]},
                {
                    "bvid": "BV1v5wyzBESJ",
                    "title": "Valid Two",
                    "author": null,
                    "mid": null,
                    "pic": null,
                    "duration": 215,
                    "play": "--",
                    "review": null,
                    "pubdate": "invalid",
                    "description": "ok"
                }
            ]
        }))
        .unwrap();
        assert_eq!(mixed.num_results, 12);
        assert_eq!(mixed.page, 1);
        assert_eq!(mixed.page_size, 20);
        assert_eq!(mixed.result.len(), 2);
        assert_eq!(mixed.result[0].bvid, "BV1GJ411x7h7");
        assert_eq!(mixed.result[0].mid, 42);
        assert_eq!(mixed.result[0].play, 9876);
        assert_eq!(mixed.result[0].comment_count, Some(12));
        assert_eq!(mixed.result[0].pubdate, Some(1700000000));
        assert_eq!(mixed.result[1].bvid, "BV1v5wyzBESJ");
        assert_eq!(mixed.result[1].mid, 0);
        assert_eq!(mixed.result[1].play, 0);
        assert_eq!(mixed.result[1].duration, "215");
        assert_eq!(super::parse_duration(&mixed.result[1].duration), 215);
        assert_eq!(mixed.result[1].pubdate, None);

        // FavoriteVideo also tolerates explicit JSON nulls on deleted entries.
        let fav: FavoriteVideo = from_value(json!({
            "id": null,
            "bvid": null,
            "title": null,
            "cover": null,
            "duration": null,
            "attr": null
        }))
        .unwrap();
        assert_eq!(fav.aid, 0);
        assert!(fav.bvid.is_empty());
        assert_eq!(fav.attr, 0);
    }

    #[tokio::test]
    async fn response_json_classifies_html_challenges_as_verification_required() {
        use axum::{
            Router,
            body::Body,
            http::{Response, StatusCode},
            routing::get,
        };

        let router = Router::new()
            .route(
                "/html-200",
                get(|| async {
                    Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "text/html; charset=utf-8")
                        .body(Body::from(
                            "<!DOCTYPE html><html><body>安全验证</body></html>",
                        ))
                        .unwrap()
                }),
            )
            .route(
                "/html-200-no-ct",
                get(|| async {
                    Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "text/plain")
                        .body(Body::from("<html><script>geetest</script></html>"))
                        .unwrap()
                }),
            )
            .route(
                "/html-412",
                get(|| async {
                    Response::builder()
                        .status(StatusCode::PRECONDITION_FAILED)
                        .header("content-type", "text/html")
                        .body(Body::from("<html><body>访问被拦截</body></html>"))
                        .unwrap()
                }),
            )
            .route(
                "/corrupt-json",
                get(|| async {
                    Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "application/json")
                        .body(Body::from("{not-json"))
                        .unwrap()
                }),
            );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = socket.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });

        for (path, expected_status) in [
            ("/html-200", 200),
            ("/html-200-no-ct", 200),
            ("/html-412", 412),
        ] {
            let mut provider = super::BilibiliProvider::new().unwrap();
            provider.requests = super::Arc::new(super::requests::Policy::new(None));
            let url: super::Url = format!("http://{addr}{path}").parse().unwrap();
            let err = provider
                .get_data_with_priority::<serde_json::Value>(
                    url,
                    super::RequestPriority::Foreground,
                )
                .await
                .unwrap_err();
            assert!(
                matches!(
                    err,
                    super::ProviderError::VerificationRequired(restriction)
                        if restriction.http_status == Some(expected_status)
                ),
                "unexpected error for {path}: {err:?}"
            );
            let cmd = crate::interface::error::CommandError::bilibili(err);
            assert_eq!(cmd.code, "bili_verification_required");
            assert_eq!(cmd.http_status, Some(expected_status));
        }

        let mut provider = super::BilibiliProvider::new().unwrap();
        provider.requests = super::Arc::new(super::requests::Policy::new(None));
        let corrupt: super::Url = format!("http://{addr}/corrupt-json").parse().unwrap();
        let err = provider
            .get_data_with_priority::<serde_json::Value>(
                corrupt,
                super::RequestPriority::Foreground,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, super::ProviderError::UnexpectedResponse));

        server.abort();
    }

    #[tokio::test]
    async fn logout_and_account_switch_replace_cookie_jar_and_reset_search_session() {
        use super::{Arc, BilibiliProvider, COOKIE, HeaderMap, Url};
        use axum::{Router, body::Body, http::Response, routing::get};
        use reqwest::header::SET_COOKIE;
        use std::sync::{
            Mutex,
            atomic::{AtomicUsize, Ordering},
        };

        let homes = Arc::new(AtomicUsize::new(0));
        let observed_cookies = Arc::new(Mutex::new(Vec::<String>::new()));
        let home_counter = homes.clone();
        let seen_cookies = observed_cookies.clone();

        let router = Router::new()
            .route(
                "/",
                get(move || {
                    let count = home_counter.clone();
                    async move {
                        let visit = count.fetch_add(1, Ordering::SeqCst) + 1;
                        Response::builder()
                            .header(SET_COOKIE, format!("buvid3=visit-{visit}; Path=/"))
                            .header(SET_COOKIE, format!("b_nut=nut-{visit}; Path=/"))
                            .body(Body::from("ok"))
                            .unwrap()
                    }
                }),
            )
            .route(
                "/api",
                get(move |headers: HeaderMap| {
                    let log = seen_cookies.clone();
                    async move {
                        let cookie = headers
                            .get(COOKIE)
                            .and_then(|value| value.to_str().ok())
                            .unwrap_or("")
                            .to_owned();
                        log.lock().unwrap().push(cookie);
                        Response::builder()
                            .header("content-type", "application/json")
                            .body(Body::from(
                                r#"{"code":0,"data":{"page":1,"pagesize":20,"numResults":0,"result":[]}}"#,
                            ))
                            .unwrap()
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        let mut provider = BilibiliProvider::new().unwrap();
        provider.requests = Arc::new(super::requests::Policy::new(None));
        let web: Url = format!("http://{addr}/").parse().unwrap();
        let api: Url = format!("http://{addr}/api").parse().unwrap();

        // Account A establishes visitor cookies and session cookie.
        provider
            .set_session_cookie(Some("SESSDATA=acct-a; DedeUserID=101".into()))
            .await;
        provider
            .search_response(api.clone(), web.clone())
            .await
            .unwrap();
        assert_eq!(homes.load(Ordering::SeqCst), 1);

        // Failed commit must NOT disturb the existing jar or search_session.
        let failed = provider
            .commit_session_cookie(Some("SESSDATA=acct-bad".into()), || Err("db error"))
            .await;
        assert_eq!(failed, Err("db error"));
        provider
            .search_response(api.clone(), web.clone())
            .await
            .unwrap();
        assert_eq!(homes.load(Ordering::SeqCst), 1);

        // Switch to Account B: new Jar + Client, search_session reset, zero Account A cookies.
        provider
            .set_session_cookie(Some("SESSDATA=acct-b; DedeUserID=202".into()))
            .await;
        provider
            .search_response(api.clone(), web.clone())
            .await
            .unwrap();
        assert_eq!(homes.load(Ordering::SeqCst), 2);

        // Logout to guest: new Jar + Client, plain API read without handshake has zero leftover cookies.
        provider.set_session_cookie(None).await;
        let _: serde_json::Value = provider
            .get_data_with_priority(api.clone(), super::RequestPriority::Foreground)
            .await
            .unwrap();
        // Guest search re-initializes visitor session freshly.
        provider.search_response(api, web).await.unwrap();
        assert_eq!(homes.load(Ordering::SeqCst), 3);

        let cookies = observed_cookies.lock().unwrap().clone();
        assert_eq!(cookies.len(), 5);
        assert!(cookies[0].contains("SESSDATA=acct-a"));
        assert!(cookies[0].contains("buvid3=visit-1"));
        assert!(cookies[1].contains("SESSDATA=acct-a"));
        assert!(cookies[1].contains("buvid3=visit-1"));
        // Account B has ONLY visit-2 and acct-b.
        assert!(cookies[2].contains("SESSDATA=acct-b"));
        assert!(cookies[2].contains("buvid3=visit-2"));
        assert!(!cookies[2].contains("acct-a"));
        assert!(!cookies[2].contains("visit-1"));
        assert!(!cookies[2].contains("nut-1"));
        // Plain guest read after logout carries zero cookies from previous accounts.
        assert!(
            cookies[3].is_empty(),
            "leaked cookies after logout: {}",
            cookies[3]
        );
        // Guest search gets fresh visit-3 only.
        assert!(cookies[4].contains("buvid3=visit-3"));
        assert!(!cookies[4].contains("SESSDATA"));
        assert!(!cookies[4].contains("visit-1"));
        assert!(!cookies[4].contains("visit-2"));

        server.abort();
    }

    #[test]
    fn wbi_signed_query_strips_all_five_filter_characters_from_every_value() {
        let query = super::wbi::signed_query(
            std::collections::BTreeMap::from([
                ("keyword", "hello!world'test(1)*2)".into()),
                ("other", "a!'()*b c".into()),
            ]),
            1_700_000_000,
            "my-salt",
        );
        let expected_base = "keyword=helloworldtest12&other=ab%20c&wts=1700000000";
        let expected_hash = format!("{:x}", md5::compute(format!("{expected_base}my-salt")));
        assert_eq!(query, format!("{expected_base}&w_rid={expected_hash}"));
        assert!(!query.contains(['!', '\'', '(', ')', '*']));
    }

    #[tokio::test]
    async fn wbi_salt_caches_per_session_uses_account_stage_and_retries_on_failure() {
        use axum::{Json, Router, extract::Query, routing::get};
        use serde_json::json;
        use std::{
            collections::HashMap,
            sync::{
                Arc,
                atomic::{AtomicUsize, Ordering},
            },
        };

        let nav_calls = Arc::new(AtomicUsize::new(0));
        let wbi_search_calls = Arc::new(AtomicUsize::new(0));
        let nav_counter = nav_calls.clone();
        let search_counter = wbi_search_calls.clone();

        let img_a = "0123456789abcdef0123456789abcdef";
        let sub_a = "fedcba9876543210fedcba9876543210";
        let img_b = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let sub_b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

        let app = Router::new()
            .route(
                "/x/web-interface/nav",
                get(move || {
                    let count = nav_counter.clone();
                    async move {
                        let call = count.fetch_add(1, Ordering::SeqCst);
                        let (img, sub) = if call == 0 {
                            (img_a, sub_a)
                        } else {
                            (img_b, sub_b)
                        };
                        Json(json!({
                            "code": -101,
                            "data": {
                                "isLogin": false,
                                "wbi_img": {
                                    "img_url": format!("https://i0.hdslb.com/bfs/wbi/{img}.png"),
                                    "sub_url": format!("https://i0.hdslb.com/bfs/wbi/{sub}.png")
                                }
                            }
                        }))
                    }
                }),
            )
            .route(
                "/x/web-interface/wbi/search/type",
                get(move |Query(query): Query<HashMap<String, String>>| {
                    let count = search_counter.clone();
                    async move {
                        assert!(query.contains_key("w_rid"));
                        assert!(query.contains_key("wts"));
                        assert_eq!(query.get("search_type").map(String::as_str), Some("video"));
                        let call = count.fetch_add(1, Ordering::SeqCst);
                        if call == 1 {
                            // Simulate rotated WBI key rejecting the cached signature once.
                            return Json(json!({"code": -403, "message": "wbi signature expired"}));
                        }
                        Json(json!({
                            "code": 0,
                            "data": {
                                "page": 1,
                                "pagesize": 20,
                                "numResults": 1,
                                "result": [{
                                    "bvid": "BV1GJ411x7h7",
                                    "title": "WBI Song",
                                    "author": "UP",
                                    "mid": 1,
                                    "pic": "//i0.hdslb.com/x.jpg",
                                    "duration": "02:30",
                                    "play": 100
                                }]
                            }
                        }))
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut provider = super::BilibiliProvider::new().unwrap();
        provider.api_origin = format!("http://{}", listener.local_addr().unwrap());
        provider.requests = Arc::new(super::requests::Policy::new(None));
        *provider.search_session.lock().await =
            Some(provider.catalog_epoch.load(Ordering::Acquire));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        // 1. First search fetches /nav once and hits /x/web-interface/wbi/search/type.
        let page1 = provider.search("music!'()*", 1, 20).await.unwrap();
        assert_eq!(page1.items.len(), 1);
        assert_eq!(page1.items[0].bvid, "BV1GJ411x7h7");
        assert_eq!(nav_calls.load(Ordering::SeqCst), 1);
        assert_eq!(wbi_search_calls.load(Ordering::SeqCst), 1);

        // 2. Second search reuses cached salt, gets -403, invalidates + refetches /nav, and retries once.
        let page2 = provider.search("again", 1, 20).await.unwrap();
        assert_eq!(page2.items.len(), 1);
        assert_eq!(nav_calls.load(Ordering::SeqCst), 2);
        assert_eq!(wbi_search_calls.load(Ordering::SeqCst), 3);

        // 3. Third search reuses the refreshed cached salt without calling /nav again.
        let page3 = provider.search("cached", 1, 20).await.unwrap();
        assert_eq!(page3.items.len(), 1);
        assert_eq!(nav_calls.load(Ordering::SeqCst), 2);
        assert_eq!(wbi_search_calls.load(Ordering::SeqCst), 4);

        // 4. Account switch invalidates the WBI cache, and Stage::Search rate limit does NOT block wbi_salt (Stage::Account).
        provider
            .set_session_cookie(Some("SESSDATA=next; DedeUserID=99".into()))
            .await;
        let lease = provider
            .requests
            .acquire(
                super::requests::Stage::Search,
                99,
                super::RequestPriority::Foreground,
                true,
            )
            .await
            .unwrap();
        let _ = lease.restrict(
            false,
            Some(429),
            None,
            Some(std::time::Duration::from_secs(60)),
        );
        drop(lease);

        let (salt, from_cache) = provider.wbi_salt_cached(false).await.unwrap();
        assert!(!from_cache);
        assert_eq!(salt.len(), 32);
        assert_eq!(nav_calls.load(Ordering::SeqCst), 3);

        server.abort();
    }

    #[test]
    fn strips_search_highlight_markup() {
        assert_eq!(
            clean_html("城市<em class=\"keyword\">音乐</em>&amp;夜"),
            "城市音乐&夜"
        );
    }

    #[test]
    fn exact_video_search_recognizes_ids_and_only_bilibili_video_links() {
        use super::{bvid_from_url, normalize_bvid, video_link};

        assert_eq!(
            normalize_bvid("bv1EAHyeKEkG").as_deref(),
            Some("BV1EAHyeKEkG")
        );
        assert!(normalize_bvid("陶喆 BV1EAHyeKEkG").is_none());
        for input in [
            "https://www.bilibili.com/video/BV1EAHyeKEkG/?p=2#t=12",
            "m.bilibili.com/video/BV1EAHyeKEkG",
        ] {
            assert_eq!(
                bvid_from_url(&video_link(input).unwrap()).as_deref(),
                Some("BV1EAHyeKEkG")
            );
        }
        assert_eq!(
            video_link("https://b23.tv/ba99").unwrap().host_str(),
            Some("b23.tv")
        );
        for input in [
            "https://www.bilibili.com.example/video/BV1EAHyeKEkG",
            "https://www.bilibili.com/video/BV1EAHyeKEkG/comments",
            "https://www.bilibili.com/?bvid=BV1EAHyeKEkG",
            "https://www.bilibili.com@other.example/video/BV1EAHyeKEkG",
            "https://b23.tv:1234/ba99",
        ] {
            assert!(video_link(input).is_none(), "{input}");
        }
    }

    #[tokio::test]
    #[ignore = "requires live Bilibili network access"]
    async fn live_exact_video_search() {
        let provider = super::BilibiliProvider::new().unwrap();
        let expected = "BV1EAHyeKEkG";
        for query in [
            expected,
            "https://www.bilibili.com/video/BV1EAHyeKEkG/?p=1",
            "https://b23.tv/BV1EAHyeKEkG",
        ] {
            let result = provider.search(query, 1, 20).await.unwrap();
            assert_eq!(result.total, 1);
            assert_eq!(result.items.len(), 1);
            let item = &result.items[0];
            assert_eq!(item.bvid, expected);
            assert!(
                !item.title.is_empty()
                    && !item.uploader_name.is_empty()
                    && !item.cover_url.is_empty()
            );
            assert!(item.duration_seconds > 0);
        }
        let second = provider.search(expected, 2, 20).await.unwrap();
        assert!(second.items.is_empty());
    }

    #[test]
    fn parses_danmaku_timing_style_and_escaped_text() {
        let items = parse_danmaku(r#"<i><d p="1.25,1,25,16777215,0,0,x,1">你好&amp;世界</d></i>"#);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].time_seconds, 1.25);
        assert_eq!(items[0].font_size, 25);
        assert_eq!(items[0].text, "你好&世界");
    }

    #[tokio::test]
    #[ignore = "requires live Bilibili network access"]
    async fn live_provider_resolves_search_parts_and_audio() {
        let provider = super::BilibiliProvider::new().expect("provider client");
        let search = provider
            .search("音乐", 1, 5)
            .await
            .expect("search response");
        assert!(!search.items.is_empty());

        let detail = provider
            .video_parts("BV1GJ411x7h7")
            .await
            .expect("video detail");
        let first = detail.parts.first().expect("at least one video part");
        let source = provider
            .playback_source(&detail.bvid, first.cid)
            .await
            .expect("audio source");
        assert!(source.audio_url.starts_with("https://"));
        assert!(source.bandwidth > 0);
    }

    #[tokio::test]
    #[ignore = "requires live Bilibili network access"]
    async fn live_provider_resolves_video_and_danmaku() {
        let provider = super::BilibiliProvider::new().expect("provider client");
        let detail = provider
            .video_parts("BV1GJ411x7h7")
            .await
            .expect("video detail");
        let first = detail.parts.first().expect("at least one video part");
        let video = provider
            .video_source(&detail.bvid, first.cid)
            .await
            .expect("video source");
        assert!(video.video_url.starts_with("https://"));
        assert!(
            !provider
                .danmaku(first.cid)
                .await
                .expect("danmaku")
                .is_empty()
        );
    }

    #[tokio::test]
    #[ignore = "requires live Bilibili network access"]
    async fn live_provider_generates_login_qr() {
        let provider = super::BilibiliProvider::new().expect("provider client");
        let login = provider.qr_login_generate().await.expect("login QR");
        assert!(!login.key.is_empty());
        assert!(login.url.starts_with("https://"));
    }

    #[tokio::test]
    #[ignore = "requires live Bilibili network access"]
    async fn live_provider_reads_comments_and_replies() {
        let provider = super::BilibiliProvider::new().expect("provider client");
        let detail = provider
            .video_parts("BV1GJ411x7h7")
            .await
            .expect("video detail");
        let page = provider.comments(detail.aid, 0).await.expect("comments");
        assert!(!page.items.is_empty());
        let first = &page.items[0];
        if first.reply_count > 0 {
            assert!(
                !provider
                    .comment_replies(detail.aid, first.root_id, 1)
                    .await
                    .expect("replies")
                    .is_empty()
            );
        }
    }
}
