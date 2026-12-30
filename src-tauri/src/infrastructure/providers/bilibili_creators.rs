use super::*;
use serde_json::{Value, json};

use super::wbi::signed_query;

fn creator_video_query(
    mid: i64,
    keyword: &str,
    page: u32,
    order: Option<&str>,
    timestamp: u64,
    salt: &str,
) -> String {
    let order = match order {
        Some("click") => "click",
        _ => "pubdate",
    };
    let mut fields = std::collections::BTreeMap::from([
        ("mid", mid.to_string()),
        ("order", order.into()),
        ("pn", page.to_string()),
        ("ps", "30".into()),
    ]);
    let keyword: String = keyword
        .trim()
        .chars()
        .filter(|ch| !"!'()*".contains(*ch))
        .collect();
    if !keyword.is_empty() {
        fields.insert("keyword", keyword);
    }
    signed_query(fields, timestamp, salt)
}

impl BilibiliProvider {
    pub async fn creator_catalog(
        &self,
        action: &str,
        keyword: &str,
        mid: i64,
        page: u32,
        order: Option<&str>,
    ) -> Result<Value, ProviderError> {
        let page = page.max(1);
        let mut url = match action {
            "following" => self.api_url("/x/relation/followings"),
            "search" => self.api_url("/x/web-interface/search/type"),
            "profile" => self.api_url("/x/web-interface/card"),
            "videos" => self.api_url("/x/space/wbi/arc/search"),
            "seasons" => self.api_url("/x/polymer/web-space/seasons_series_list"),
            _ => {
                return Err(ProviderError::Api {
                    code: -1,
                    message: "无效的 UP 主操作".into(),
                });
            }
        };
        if action != "search" && action != "following" && mid <= 0 {
            return Err(ProviderError::Api {
                code: -1,
                message: "无效的 UP 主编号".into(),
            });
        }
        match action {
            "following" => {
                let nav: Value = self.get_data(self.api_url("/x/web-interface/nav")).await?;
                let uid =
                    nav["mid"]
                        .as_i64()
                        .filter(|n| *n > 0)
                        .ok_or_else(|| ProviderError::Api {
                            code: -101,
                            message: "请先登录 B站账号再导入关注".into(),
                        })?;
                url.query_pairs_mut()
                    .append_pair("vmid", &uid.to_string())
                    .append_pair("pn", &page.to_string())
                    .append_pair("ps", "50");
            }
            "search" => {
                url.query_pairs_mut()
                    .append_pair("search_type", "bili_user")
                    .append_pair("keyword", keyword)
                    .append_pair("page", &page.to_string())
                    .append_pair("pagesize", "20");
            }
            "profile" => {
                url.query_pairs_mut().append_pair("mid", &mid.to_string());
            }
            "seasons" => {
                url.query_pairs_mut()
                    .append_pair("mid", &mid.to_string())
                    .append_pair("page_num", &page.to_string())
                    .append_pair("page_size", "20");
            }
            _ => {
                let epoch = self.catalog_epoch.load(Ordering::Acquire);
                let web_origin = Url::parse(WEB_ORIGIN).unwrap();
                let build_url = |salt: &str| {
                    let timestamp = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_secs();
                    let mut signed = self.api_url("/x/space/wbi/arc/search");
                    signed.set_query(Some(&creator_video_query(
                        mid, keyword, page, order, timestamp, salt,
                    )));
                    signed
                };
                let (salt, from_cache) = self.wbi_salt_cached(false).await?;
                self.check_request_epoch(epoch)?;
                let signed = build_url(&salt);
                let stage = requests::Stage::for_url(&signed);
                let data: Value = match self
                    .get_data_for(
                        signed,
                        stage,
                        RequestPriority::Foreground,
                        Some(web_origin.clone()),
                    )
                    .await
                {
                    Ok(data) => data,
                    Err(error) if from_cache && wbi::is_retryable_failure(&error) => {
                        self.invalidate_wbi_salt(epoch).await;
                        let fresh = self.wbi_salt_fresh(false).await?;
                        self.check_request_epoch(epoch)?;
                        let retry_url = build_url(&fresh);
                        match self
                            .get_data_for(
                                retry_url,
                                stage,
                                RequestPriority::Foreground,
                                Some(web_origin),
                            )
                            .await
                        {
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
                return Ok(json!({"data":data,"page":page}));
            }
        }
        let stage = requests::Stage::for_url(&url);
        let data: Value = self
            .get_data_for(
                url,
                stage,
                RequestPriority::Foreground,
                Some(Url::parse(WEB_ORIGIN).unwrap()),
            )
            .await?;
        Ok(json!({"data":data,"page":page}))
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn creator_video_search_signs_unicode_spaces_and_scope_in_sorted_order() {
        let query = super::creator_video_query(
            42,
            "  星 + piano!'()*  ",
            2,
            Some("pubdate"),
            1700000000,
            "salt",
        );
        assert_eq!(
            query,
            "keyword=%E6%98%9F%20%2B%20piano&mid=42&order=pubdate&pn=2&ps=30&wts=1700000000&w_rid=287e4393232ce6133b99b3817eeaae15"
        );
        let empty = super::creator_video_query(42, "", 1, None, 1700000000, "salt");
        assert!(empty.starts_with("mid=42&order=pubdate&pn=1&ps=30&wts=1700000000&w_rid="));
    }

    #[test]
    fn creator_video_search_signs_click_and_defaults_for_unknown_order() {
        let query =
            super::creator_video_query(42, "星 + piano", 2, Some("click"), 1700000000, "salt");
        assert_eq!(
            query,
            "keyword=%E6%98%9F%20%2B%20piano&mid=42&order=click&pn=2&ps=30&wts=1700000000&w_rid=4289e2f41729a4e957299462d1786382"
        );
        let query = |order| super::creator_video_query(42, "", 1, order, 1700000000, "salt");
        assert_eq!(query(Some("click&pn=99")), query(None));
    }

    use super::*;
    #[tokio::test]
    #[ignore = "uses live Bilibili endpoints"]
    async fn creator_catalog_smoke() {
        let provider = BilibiliProvider::new().unwrap();
        let found = provider
            .creator_catalog("search", "小Lin说", 0, 1, None)
            .await
            .unwrap();
        assert!(
            found["data"]["result"]
                .as_array()
                .is_some_and(|rows| !rows.is_empty())
        );
        let mid = found["data"]["result"][0]["mid"].as_i64().unwrap();
        let videos = provider
            .creator_catalog("videos", "", mid, 1, Some("click"))
            .await
            .unwrap();
        assert!(videos["data"]["list"]["vlist"].is_array());
        let seasons = provider
            .creator_catalog("seasons", "", mid, 1, None)
            .await
            .unwrap();
        assert!(seasons["data"]["items_lists"].is_object());
    }
}
