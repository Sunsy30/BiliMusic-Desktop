use super::*;

const WBI_SALT_TTL: Duration = Duration::from_secs(30 * 60);

#[derive(Clone)]
pub(super) struct CachedWbiSalt {
    epoch: u64,
    salt: String,
    logged_in: bool,
    fetched_at: Instant,
}

pub(super) fn is_retryable_failure(error: &ProviderError) -> bool {
    matches!(
        error,
        ProviderError::Api {
            code: -403 | -400,
            ..
        }
    )
}

// WBI hashes the sorted RFC 3986 query after stripping Bilibili's five filter characters `[!'()*]`.
pub(super) fn signed_query(
    mut fields: std::collections::BTreeMap<&str, String>,
    timestamp: u64,
    salt: &str,
) -> String {
    fn encode(value: &str) -> String {
        let mut result = String::with_capacity(value.len());
        for byte in value.bytes() {
            if b"!'()*".contains(&byte) {
                continue;
            }
            if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
                result.push(byte as char);
            } else {
                result.push_str(&format!("%{byte:02X}"));
            }
        }
        result
    }
    fields.insert("wts", timestamp.to_string());
    let query = fields
        .iter()
        .map(|(key, value)| format!("{key}={}", encode(value)))
        .collect::<Vec<_>>()
        .join("&");
    let hash = format!("{:x}", md5::compute(format!("{query}{salt}")));
    format!("{query}&w_rid={hash}")
}

impl BilibiliProvider {
    pub(super) async fn wbi_salt_cached(
        &self,
        require_login: bool,
    ) -> Result<(String, bool), ProviderError> {
        self.load_wbi_salt(require_login, false).await
    }

    pub(super) async fn wbi_salt_fresh(
        &self,
        require_login: bool,
    ) -> Result<String, ProviderError> {
        self.load_wbi_salt(require_login, true)
            .await
            .map(|(salt, _)| salt)
    }

    pub(super) async fn invalidate_wbi_salt(&self, epoch: u64) {
        let mut cached = self.wbi_salt.write().await;
        if cached.as_ref().is_some_and(|entry| entry.epoch == epoch) {
            *cached = None;
        }
    }

    async fn read_cached_wbi_salt(
        &self,
        epoch: u64,
        require_login: bool,
    ) -> Option<Result<String, ProviderError>> {
        let cached = self.wbi_salt.read().await;
        let entry = cached
            .as_ref()
            .filter(|entry| entry.epoch == epoch && entry.fetched_at.elapsed() < WBI_SALT_TTL)?;
        if require_login && !entry.logged_in {
            return Some(Err(ProviderError::NotAuthenticated));
        }
        Some(Ok(entry.salt.clone()))
    }

    async fn load_wbi_salt(
        &self,
        require_login: bool,
        force_refresh: bool,
    ) -> Result<(String, bool), ProviderError> {
        let epoch = self.catalog_epoch.load(Ordering::Acquire);
        if !force_refresh
            && let Some(result) = self.read_cached_wbi_salt(epoch, require_login).await
        {
            return result.map(|salt| (salt, true));
        }
        let _flight = self.wbi_fetch.lock().await;
        let epoch = self.catalog_epoch.load(Ordering::Acquire);
        if !force_refresh
            && let Some(result) = self.read_cached_wbi_salt(epoch, require_login).await
        {
            return result.map(|salt| (salt, true));
        }
        if require_login && self.session_cookie.read().await.is_none() {
            return Err(ProviderError::NotAuthenticated);
        }
        let nav = self
            .read_json(
                self.api_url("/x/web-interface/nav"),
                requests::Stage::Account,
                RequestPriority::Foreground,
                None,
                |lease, status, headers, envelope| {
                    let code = envelope["code"]
                        .as_i64()
                        .ok_or(ProviderError::UnexpectedResponse)?;
                    let data = &envelope["data"];
                    // The ordinary visitor response contains signing metadata even when not logged in.
                    let code = if !require_login && code == -101 && data["wbi_img"].is_object() {
                        0
                    } else {
                        code
                    };
                    inspect_code(
                        lease,
                        status,
                        headers,
                        code,
                        Some(data),
                        envelope["message"].as_str().unwrap_or_default().into(),
                    )?;
                    Ok(data.clone())
                },
            )
            .await?;
        self.check_request_epoch(epoch)?;
        let is_login = nav["isLogin"].as_bool() == Some(true);
        if require_login && !is_login {
            return Err(ProviderError::NotAuthenticated);
        }
        let keys = ["img_url", "sub_url"]
            .map(|k| {
                nav["wbi_img"][k]
                    .as_str()
                    .unwrap_or("")
                    .rsplit('/')
                    .next()
                    .unwrap_or("")
                    .split('.')
                    .next()
                    .unwrap_or("")
                    .to_owned()
            })
            .join("");
        const MIX: [usize; 64] = [
            46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42,
            19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60,
            51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
        ];
        if keys.len() != 64 || !keys.is_ascii() {
            return Err(ProviderError::Api {
                code: -1,
                message: "无法获取 B 站请求签名，请重试".into(),
            });
        }
        let salt: String = MIX
            .iter()
            .take(32)
            .map(|i| keys.as_bytes()[*i] as char)
            .collect();
        let mut cached = self.wbi_salt.write().await;
        self.check_request_epoch(epoch)?;
        *cached = Some(CachedWbiSalt {
            epoch,
            salt: salt.clone(),
            logged_in: is_login,
            fetched_at: Instant::now(),
        });
        Ok((salt, false))
    }
}
