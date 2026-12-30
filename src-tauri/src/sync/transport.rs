//! Provider routing and shared HTTP resources; provider formats live in their own modules.
use super::Config;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::time::Duration;
#[derive(Serialize, Deserialize)]
pub struct Secret {
    pub username: String,
    pub password: String,
}
pub fn client() -> Result<Client, String> {
    #[cfg(not(test))]
    {
        static HTTP: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
        if let Some(client) = HTTP.get() {
            return Ok(client.clone());
        }
        let built = Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "无法初始化同步连接".to_string())?;
        return Ok(HTTP.get_or_init(|| built).clone());
    }
    #[cfg(test)]
    {
        static HTTP: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
        static HTTP_DIRECT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
        let direct = std::env::var("SYNC_TEST_DIRECT").as_deref() == Ok("1");
        let slot = if direct { &HTTP_DIRECT } else { &HTTP };
        if let Some(client) = slot.get() {
            return Ok(client.clone());
        }
        let builder = Client::builder().no_proxy();
        let builder = if direct {
            builder.resolve("bilimusic.cn", "127.0.0.1:18443".parse().unwrap())
        } else {
            builder
        };
        let built = builder
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "无法初始化同步连接".to_string())?;
        Ok(slot.get_or_init(|| built).clone())
    }
}
pub fn validate_nutstore(c: &Config) -> Result<(), String> {
    let u = url::Url::parse(&c.url).map_err(|_| "WebDAV地址无效")?;
    if u.scheme() != "https"
        || !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
        || u.host_str() != Some("dav.jianguoyun.com")
    {
        return Err("请使用坚果云 HTTPS WebDAV 地址".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_client_is_reused_and_connects_directly_to_loopback() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = axum::Router::new().fallback(|| async { "ok" });
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let first = client().unwrap();
        let second = client().unwrap();
        let resp = first.get(format!("http://{addr}/")).send().await.unwrap();
        assert_eq!(resp.text().await.unwrap(), "ok");
        let resp2 = second.get(format!("http://{addr}/")).send().await.unwrap();
        assert_eq!(resp2.text().await.unwrap(), "ok");
        server.abort();
    }
}
