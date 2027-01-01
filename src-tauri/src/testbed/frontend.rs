// Visible testbed startup preflight.
//
// A visible `--prepare` window must load a real frontend. Development builds
// point Tauri at the Vite dev server (`devUrl`), while `custom-protocol`
// builds serve the embedded `frontendDist` assets. Check the source chosen by
// this build before Tauri creates the main window so a missing frontend fails
// fast with an actionable message instead of showing an error page.
use super::contract::EXIT_FRONTEND;
use std::{
    io::{self, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    time::Duration,
};

const PREFLIGHT_TIMEOUT: Duration = Duration::from_millis(2_000);
const DEV_URL_FIX: &str = "start the host dev server with `pnpm run dev` so the URL responds, or build a testbed binary with the frontend embedded: run `pnpm run build`, then `cargo build --locked --manifest-path src-tauri/Cargo.toml --features plugin-testbed-embedded`";
const EMBEDDED_FIX: &str = "run `pnpm run build` and rebuild with `--features plugin-testbed-embedded` so the frontend is embedded from frontendDist";

#[derive(Debug)]
pub(crate) enum Failure {
    DevUnreachable { url: String, reason: String },
    MissingDevUrl,
    MissingAssets,
}

impl Failure {
    pub(crate) fn exit_code(&self) -> i32 {
        EXIT_FRONTEND
    }

    pub(crate) fn message(&self) -> String {
        match self {
            Self::DevUnreachable { url, reason } => format!(
                "visible testbed frontend unavailable: dev server {url} is not reachable ({reason}); {DEV_URL_FIX}"
            ),
            Self::MissingDevUrl => format!(
                "visible testbed frontend unavailable: this dev build has no devUrl configured; {DEV_URL_FIX}"
            ),
            Self::MissingAssets => format!(
                "visible testbed frontend unavailable: this build has no embedded frontend assets (index.html is missing); {EMBEDDED_FIX}"
            ),
        }
    }
}

/// Check the frontend source that this build serves to the visible window.
///
/// Development builds only load `devUrl`, so that URL must answer with an
/// HTTP response. `custom-protocol` builds only serve embedded assets, so the
/// embedded index must be present. The two failures stay distinct so the
/// message can tell the user which side is missing.
pub(crate) fn preflight(
    dev: bool,
    dev_url: Option<&str>,
    embedded_index: bool,
) -> Result<(), Failure> {
    preflight_with(dev, dev_url, embedded_index, |url| {
        probe_dev_url(url, PREFLIGHT_TIMEOUT)
    })
}

fn preflight_with(
    dev: bool,
    dev_url: Option<&str>,
    embedded_index: bool,
    probe: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), Failure> {
    if dev {
        let Some(url) = dev_url else {
            return Err(Failure::MissingDevUrl);
        };
        return match probe(url) {
            Ok(()) => Ok(()),
            Err(reason) => Err(Failure::DevUnreachable {
                url: url.to_owned(),
                reason,
            }),
        };
    }
    if embedded_index {
        Ok(())
    } else {
        Err(Failure::MissingAssets)
    }
}

fn probe_dev_url(url: &str, timeout: Duration) -> Result<(), String> {
    let parsed = url::Url::parse(url).map_err(|error| format!("invalid devUrl: {error}"))?;
    if parsed.scheme() != "http" {
        return Err(format!("unsupported devUrl scheme {}", parsed.scheme()));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "devUrl has no host".to_owned())?;
    let port = parsed.port_or_known_default().unwrap_or(80);
    let addresses: Vec<_> = (host, port)
        .to_socket_addrs()
        .map_err(|error| format!("cannot resolve {host}: {error}"))?
        .collect();
    if addresses.is_empty() {
        return Err(format!("cannot resolve {host}"));
    }
    let mut last_error = None;
    let mut connected = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, timeout) {
            Ok(stream) => {
                connected = Some(stream);
                break;
            }
            Err(error) => last_error = Some(error),
        }
    }
    let mut stream = match connected {
        Some(stream) => stream,
        None => {
            let error = last_error.expect("resolved addresses were tried");
            return Err(describe_connect_error(&error));
        }
    };
    stream
        .set_read_timeout(Some(timeout))
        .and_then(|()| stream.set_write_timeout(Some(timeout)))
        .map_err(|error| format!("cannot configure dev server probe: {error}"))?;
    let host_header = match parsed.host() {
        Some(url::Host::Ipv6(address)) => format!("[{address}]"),
        _ => host.to_owned(),
    };
    let request =
        format!("GET / HTTP/1.1\r\nHost: {host_header}:{port}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("cannot send dev server probe: {error}"))?;
    let mut response = Vec::with_capacity(64);
    while !response.contains(&b'\n') && response.len() < 512 {
        let mut chunk = [0u8; 64];
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => response.extend_from_slice(&chunk[..read]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if is_timeout(&error) => {
                return Err(format!(
                    "no HTTP response within {} ms",
                    timeout.as_millis()
                ));
            }
            Err(error) => return Err(format!("cannot read dev server response: {error}")),
        }
    }
    if response.is_empty() {
        return Err("dev server closed the connection without an HTTP response".to_owned());
    }
    let line = response
        .split(|&byte| byte == b'\n')
        .next()
        .unwrap_or(response.as_slice());
    let line = if let Some(stripped) = line.strip_suffix(b"\r") {
        stripped
    } else {
        line
    };
    if !line.starts_with(b"HTTP/") {
        return Err("dev server returned a non-HTTP response".to_owned());
    }
    let status = std::str::from_utf8(line)
        .ok()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "dev server returned a malformed HTTP response".to_owned())?;
    if (200..400).contains(&status) {
        Ok(())
    } else {
        Err(format!("dev server returned HTTP {status}"))
    }
}

fn describe_connect_error(error: &io::Error) -> String {
    match error.kind() {
        io::ErrorKind::ConnectionRefused => "connection refused".to_owned(),
        io::ErrorKind::TimedOut => "connection timed out".to_owned(),
        _ => format!("connection failed: {error}"),
    }
}

fn is_timeout(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn dev_build_rejects_unreachable_dev_server_with_actionable_message() {
        let mut probed = None;
        let result = preflight_with(true, Some("http://localhost:1420"), false, |url| {
            probed = Some(url.to_owned());
            Err("connection refused".to_owned())
        });
        assert_eq!(probed.as_deref(), Some("http://localhost:1420"));
        let failure = result.expect_err("dev server failure expected");
        assert_eq!(failure.exit_code(), EXIT_FRONTEND);
        let message = failure.message();
        assert!(
            message
                .contains("dev server http://localhost:1420 is not reachable (connection refused)"),
            "{message}"
        );
        assert!(message.contains("pnpm run dev"), "{message}");
        assert!(message.contains("plugin-testbed-embedded"), "{message}");
        assert!(
            !message.contains("no embedded frontend assets"),
            "{message}"
        );
    }

    #[test]
    fn dev_build_accepts_reachable_dev_server() {
        let result = preflight_with(true, Some("http://localhost:1420"), false, |url| {
            assert_eq!(url, "http://localhost:1420");
            Ok(())
        });
        assert!(result.is_ok());
    }

    #[test]
    fn dev_build_without_dev_url_reports_missing_dev_url() {
        let failure = preflight_with(true, None, false, |_| panic!("probe must not run"))
            .expect_err("missing devUrl expected");
        assert_eq!(failure.exit_code(), EXIT_FRONTEND);
        let message = failure.message();
        assert!(message.contains("no devUrl configured"), "{message}");
        assert!(message.contains("pnpm run dev"), "{message}");
        assert!(
            !message.contains("no embedded frontend assets"),
            "{message}"
        );
    }

    #[test]
    fn preflight_entry_handles_both_modes_without_network() {
        assert!(preflight(false, Some("http://localhost:1420"), true).is_ok());
        assert!(matches!(
            preflight(false, Some("http://localhost:1420"), false),
            Err(Failure::MissingAssets)
        ));
        assert!(matches!(
            preflight(true, None, false),
            Err(Failure::MissingDevUrl)
        ));
    }

    #[test]
    fn embedded_build_accepts_embedded_assets_without_probing_dev_server() {
        let result = preflight_with(false, Some("http://localhost:1420"), true, |_| {
            panic!("embedded builds must not probe devUrl")
        });
        assert!(result.is_ok());
    }

    #[test]
    fn embedded_build_without_assets_reports_missing_assets() {
        let failure = preflight_with(false, Some("http://localhost:1420"), false, |_| {
            panic!("embedded builds must not probe devUrl")
        })
        .expect_err("missing assets expected");
        assert_eq!(failure.exit_code(), EXIT_FRONTEND);
        let message = failure.message();
        assert!(
            message.contains("no embedded frontend assets (index.html is missing)"),
            "{message}"
        );
        assert!(message.contains("pnpm run build"), "{message}");
        assert!(message.contains("plugin-testbed-embedded"), "{message}");
        assert!(!message.contains("not reachable"), "{message}");
    }

    #[test]
    fn probe_accepts_http_response_from_local_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 256];
            let _ = stream.read(&mut request);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .unwrap();
        });
        probe_dev_url(&format!("http://127.0.0.1:{port}/"), Duration::from_secs(2)).unwrap();
        server.join().unwrap();
    }

    #[test]
    fn probe_reports_connection_failure_when_nothing_listens() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let error = probe_dev_url(
            &format!("http://127.0.0.1:{port}/"),
            Duration::from_millis(500),
        )
        .expect_err("closed port must fail");
        // Windows can surface either an active refusal or the connect timeout
        // for a closed loopback port; both are unreachable dev servers.
        assert!(
            error.contains("connection refused") || error.contains("connection timed out"),
            "{error}"
        );
    }

    #[test]
    fn connect_errors_map_to_distinct_reasons() {
        let refused = io::Error::from(io::ErrorKind::ConnectionRefused);
        assert_eq!(describe_connect_error(&refused), "connection refused");
        let timed_out = io::Error::from(io::ErrorKind::TimedOut);
        assert_eq!(describe_connect_error(&timed_out), "connection timed out");
        let other = io::Error::from(io::ErrorKind::NotFound);
        assert!(describe_connect_error(&other).starts_with("connection failed: "));
    }

    #[test]
    fn probe_reports_timeout_when_server_never_responds() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (release, released) = std::sync::mpsc::channel();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let _ = released.recv_timeout(Duration::from_secs(10));
            drop(stream);
        });
        let error = probe_dev_url(
            &format!("http://127.0.0.1:{port}/"),
            Duration::from_millis(80),
        )
        .expect_err("silent server must fail");
        let _ = release.send(());
        assert!(error.contains("no HTTP response within 80 ms"), "{error}");
        server.join().unwrap();
    }

    #[test]
    fn probe_rejects_error_http_statuses() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 256];
            let _ = stream.read(&mut request);
            stream
                .write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .unwrap();
        });
        let error = probe_dev_url(&format!("http://127.0.0.1:{port}/"), Duration::from_secs(2))
            .expect_err("error status must fail");
        assert!(error.contains("HTTP 404"), "{error}");
        server.join().unwrap();
    }

    #[test]
    fn probe_rejects_non_http_responses_and_invalid_urls() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 256];
            let _ = stream.read(&mut request);
            stream.write_all(b"SSH-2.0-OpenSSH\r\n").unwrap();
        });
        let error = probe_dev_url(&format!("http://127.0.0.1:{port}/"), Duration::from_secs(2))
            .expect_err("non-HTTP response must fail");
        assert!(error.contains("non-HTTP response"), "{error}");
        server.join().unwrap();
        let scheme = probe_dev_url("ftp://localhost:1420", Duration::from_millis(100)).unwrap_err();
        assert!(scheme.contains("unsupported devUrl scheme"), "{scheme}");
        let invalid = probe_dev_url("not a url", Duration::from_millis(100)).unwrap_err();
        assert!(invalid.contains("invalid devUrl"), "{invalid}");
    }
}
