// Only consume public playlist metadata. Ignore playback actions, previews and recommendations.
use super::{Client, CommandError, ExternalPlaylist, Song, Url, limited_body};
use serde::Deserialize;

pub(super) fn identity(url: &Url) -> Option<String> {
    let mut parts = url.path_segments()?.filter(|s| !s.is_empty());
    let region = parts.next()?;
    if region.len() != 2
        || !region.bytes().all(|b| b.is_ascii_alphabetic())
        || parts.next()? != "playlist"
    {
        return None;
    }
    let id = parts.next_back()?;
    if parts.count() > 1
        || !id.starts_with("pl.")
        || !(4..=128).contains(&id.len())
        || !id[3..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return None;
    }
    Some(format!("{region}/{id}"))
}

fn unavailable() -> CommandError {
    CommandError::provider(
        "无法完整读取 Apple Music 歌单，请确认歌单已公开或改用 XML、TXT 文件导入",
    )
}

pub(super) async fn read(client: &Client, key: &str) -> Result<ExternalPlaylist, CommandError> {
    let (region, id) = key.split_once('/').ok_or_else(unavailable)?;
    let mut url = Url::parse(&format!("https://music.apple.com/{region}/playlist/{id}"))
        .map_err(|_| unavailable())?;
    for _ in 0..4 {
        let response = client
            .get(url.clone())
            .send()
            .await
            .map_err(|_| unavailable())?;
        if response.status().is_redirection() {
            let redirect = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(unavailable)?;
            url = url.join(redirect).map_err(|_| unavailable())?;
            super::check_url(&url)?;
            if url.scheme() != "https"
                || url.host_str() != Some("music.apple.com")
                || identity(&url).as_deref() != Some(key)
            {
                return Err(unavailable());
            }
            continue;
        }
        if !response.status().is_success() {
            return Err(unavailable());
        }
        let body = limited_body(response).await?;
        return parse(std::str::from_utf8(&body).map_err(|_| unavailable())?, id);
    }
    Err(unavailable())
}

#[derive(Deserialize)]
struct Payload {
    data: Vec<Page>,
}
#[derive(Deserialize)]
struct Page {
    data: Content,
}
#[derive(Deserialize)]
struct Content {
    sections: Vec<Section>,
}
#[derive(Deserialize)]
struct Section {
    #[serde(default)]
    items: Vec<Item>,
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Item {
    id: String,
    title: Option<String>,
    artist_name: Option<String>,
    duration: Option<f64>,
    track_count: Option<usize>,
    subtitle_links: Option<Vec<Link>>,
    tertiary_links: Option<Vec<Link>>,
    content_descriptor: Option<Descriptor>,
}
#[derive(Deserialize)]
struct Descriptor {
    kind: String,
    identifiers: Option<Identifiers>,
}
#[derive(Deserialize)]
struct Identifiers {
    #[serde(rename = "storeAdamID")]
    store_id: Option<String>,
}
#[derive(Deserialize)]
struct Link {
    title: Option<String>,
}

fn parse(html: &str, id: &str) -> Result<ExternalPlaylist, CommandError> {
    let data = html
        .split("<script")
        .find_map(|part| {
            let (attrs, body) = part.split_once('>')?;
            if !attrs.contains("id=\"serialized-server-data\"") {
                return None;
            }
            body.split_once("</script>").map(|(json, _)| json)
        })
        .ok_or_else(unavailable)?;
    let payload: Payload = serde_json::from_str(data).map_err(|_| unavailable())?;
    let header = format!("playlist-detail-header - {id}");
    let prefix = format!("track-lockup - {id} - ");
    let mut name = None;
    let mut reported = None;
    let mut songs = Vec::new();
    let mut received = 0;
    for item in payload
        .data
        .into_iter()
        .flat_map(|page| page.data.sections)
        .flat_map(|s| s.items)
    {
        if item.id == header {
            name = item.title;
            reported = item.track_count;
            continue;
        }
        if !item.id.starts_with(&prefix) {
            continue;
        }
        received += 1;
        let Some(descriptor) = item.content_descriptor else {
            continue;
        };
        if descriptor.kind != "song" {
            continue;
        }
        let Some(key) = descriptor
            .identifiers
            .and_then(|i| i.store_id)
            .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        else {
            continue;
        };
        let Some(title) = item.title.filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        let mut artists: Vec<_> = item
            .subtitle_links
            .unwrap_or_default()
            .into_iter()
            .filter_map(|l| l.title)
            .filter(|s| !s.trim().is_empty())
            .collect();
        if artists.is_empty() {
            artists.extend(item.artist_name);
        }
        songs.push(
            Song {
                source_id: format!("apple:{key}"),
                title,
                artists,
                aliases: vec![],
                duration_seconds: item.duration.map(|ms| ms / 1000.),
                album: item
                    .tertiary_links
                    .and_then(|links| links.into_iter().next()?.title),
                cover_url: None,
            }
            .normalized_for_import(),
        );
    }
    if songs.is_empty() || Some(received) != reported {
        return Err(unavailable());
    }
    Ok(ExternalPlaylist {
        name: name.unwrap_or_else(|| "Apple Music".into()),
        source: "apple".into(),
        reported_count: received,
        unavailable_count: received - songs.len(),
        songs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_page_checks_count_and_skips_unrelated_content() {
        let html = r#"<script type="application/json" id="serialized-server-data">{"data":[{"data":{"sections":[{"items":[{"id":"playlist-detail-header - pl.test","title":"列表","trackCount":1},{"id":"track-lockup - pl.test - 42","contentDescriptor":{"kind":"song","identifiers":{"storeAdamID":"42"}},"title":"曲名","duration":123000,"subtitleLinks":[{"title":"甲"},{"title":"乙"}]},{"id":"track-lockup - pl.other - 1"}]}]}}]}</script>"#;
        let list = parse(html, "pl.test").unwrap();
        assert_eq!(list.songs[0].artists, ["甲", "乙"]);
        assert_eq!(list.songs[0].duration_seconds, Some(123.));
        assert!(parse(&html.replace("Count\":1", "Count\":2"), "pl.test").is_err());
        assert!(parse(html, "pl.other").is_err());
    }

    #[test]
    #[ignore = "local capture of a public metadata page"]
    fn captured_apple_page() {
        let html = std::fs::read_to_string(std::env::var("APPLE_PLAYLIST_HTML").unwrap()).unwrap();
        let list = parse(&html, "pl.f54198ad42404535be13eabf3835fb22").unwrap();
        assert_eq!(list.songs.len(), list.reported_count);
        assert!(list.songs.iter().all(|s| !s.artists.is_empty()));
        eprintln!("{} tracks", list.songs.len());
    }
}
