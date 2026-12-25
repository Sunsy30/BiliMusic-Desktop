#[cfg(test)]
use std::path::Path;
use std::path::PathBuf;

/// Every writable location owned by one testbed profile. All of these live
/// under the profile root so resetting the profile removes the complete state.
#[derive(Clone, Debug)]
pub struct ProfilePaths {
    #[allow(dead_code)]
    pub root: PathBuf,
    pub data: PathBuf,
    pub config: PathBuf,
    pub cache: PathBuf,
    pub logs: PathBuf,
    pub temp: PathBuf,
    pub webview: PathBuf,
    pub secrets: PathBuf,
    pub run: PathBuf,
}

impl ProfilePaths {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let data = root.join("data");
        Self {
            config: data.join("config"),
            cache: root.join("cache"),
            logs: root.join("logs"),
            temp: root.join("temp"),
            webview: root.join("webview"),
            secrets: root.join("secrets"),
            run: root.join("run"),
            data,
            root,
        }
    }

    #[cfg(test)]
    pub fn private_directories(&self) -> [&Path; 8] {
        [
            &self.data,
            &self.config,
            &self.cache,
            &self.logs,
            &self.temp,
            &self.webview,
            &self.secrets,
            &self.run,
        ]
    }
}
