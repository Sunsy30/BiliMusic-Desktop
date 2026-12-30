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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_derives_every_directory_from_the_profile_root() {
        let root = PathBuf::from("profiles").join("testbed");
        let paths = ProfilePaths::new(root.clone());
        assert_eq!(paths.root, root);
        assert_eq!(paths.data, root.join("data"));
        assert_eq!(paths.config, paths.data.join("config"));
        assert_eq!(paths.cache, root.join("cache"));
        assert_eq!(paths.logs, root.join("logs"));
        assert_eq!(paths.temp, root.join("temp"));
        assert_eq!(paths.webview, root.join("webview"));
        assert_eq!(paths.secrets, root.join("secrets"));
        assert_eq!(paths.run, root.join("run"));
        for directory in paths.private_directories() {
            assert!(directory.starts_with(&paths.root), "{directory:?}");
            assert_ne!(directory, paths.root);
        }
    }

    #[test]
    fn private_directories_cover_the_complete_isolated_state() {
        let paths = ProfilePaths::new("profile");
        assert_eq!(
            paths.private_directories(),
            [
                &paths.data,
                &paths.config,
                &paths.cache,
                &paths.logs,
                &paths.temp,
                &paths.webview,
                &paths.secrets,
                &paths.run,
            ]
        );
        let mut unique: Vec<_> = paths.private_directories().to_vec();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), 8);
    }
}
