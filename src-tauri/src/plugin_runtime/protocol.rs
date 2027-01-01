use super::PluginFailure;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::io::{self, Read, Write};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub(super) const UI_LIMIT: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StandardInvocation {
    pub page: String,
    pub entry: Option<String>,
    pub source: Option<String>,
    pub message: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
}
pub(super) const API_VERSION: u32 = 2;
// Shared 8 MiB single-frame limit for the runtime transport and the testbed
// control plane, including server-initiated resolvePackage headers and binary
// frames. It also bounds a single eval result payload: v0 delivers the result
// as one frame without chunking or streaming. Inbound limits are enforced by
// the transport; outbound control replies are checked before send so
// oversized responses fail with an error envelope instead of a closed
// connection. Supporting larger payloads requires extending the transport
// protocol (chunking, streaming, or batched handle reads), not raising this
// single-frame cap.
pub(crate) const FRAME_LIMIT: usize = 8 * 1024 * 1024;
pub(super) const SOURCE_LIMIT: usize =
    crate::infrastructure::plugins::limits_generated::ENTRY_SOURCE_BYTES;
const _: () = assert!(SOURCE_LIMIT < FRAME_LIMIT);

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum HostFrame {
    Start {
        protocol: u32,
        source: String,
        activation: Value,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        preparing: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        logging: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        inspect_hooks: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        eval: bool,
    },
    Invoke {
        id: u64,
        method: String,
        args: Value,
        #[serde(default, skip_serializing_if = "is_zero")]
        native_codec: u8,
    },
    Complete {
        id: u64,
        outcome: Result<Value, PluginFailure>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        invocation: Option<u64>,
    },
    Cancel {
        id: u64,
        reason: CancelReason,
    },
}

fn is_zero(value: &u8) -> bool {
    *value == 0
}

fn is_zero_u64(value: &u64) -> bool {
    *value == 0
}

/// Severity of one plugin console entry in a worker log batch.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum LogLevel {
    /// Diagnostic detail.
    Debug,
    /// Informational output.
    Info,
    /// Recoverable warning.
    Warn,
    /// Error output.
    Error,
}

/// One rendered console call produced by the bounded worker serializer.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct LogEntry {
    /// Console severity level.
    pub level: LogLevel,
    /// Worker wall-clock timestamp in Unix milliseconds.
    pub at: u64,
    /// Bounded rendered arguments; `undefined` arguments are omitted.
    pub args: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CancelReason {
    Cancelled,
    Timeout,
}

impl CancelReason {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::Timeout => "timeout",
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum WorkerFrame {
    Ready {
        protocol: u32,
        outcome: Result<Value, PluginFailure>,
    },
    Return {
        id: u64,
        outcome: Result<Value, PluginFailure>,
    },
    Call {
        id: u64,
        method: String,
        args: Vec<Value>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        programmatic: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        invocation: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        page: Option<String>,
        #[serde(
            default,
            rename = "pageGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        page_generation: Option<u64>,
    },
    Cancel {
        id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        invocation: Option<u64>,
    },
    LogBatch {
        entries: Vec<LogEntry>,
        #[serde(default, skip_serializing_if = "is_zero_u64")]
        dropped: u64,
    },
    StandardEvent {
        event: StandardEvent,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum StandardEvent {
    Dirty { page: String, generation: u64 },
    FramePending { pages: Vec<StandardPageRef> },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct StandardPageRef {
    pub page: String,
    pub generation: u64,
}

fn frame_length(header: [u8; 4]) -> io::Result<usize> {
    let length = u32::from_be_bytes(header) as usize;
    if (1..=FRAME_LIMIT).contains(&length) {
        Ok(length)
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid frame length",
        ))
    }
}

fn payload(value: &impl Serialize) -> io::Result<Vec<u8>> {
    let bytes = serde_json::to_vec(value).map_err(io::Error::other)?;
    if bytes.len() > FRAME_LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame too large",
        ));
    }
    Ok(bytes)
}

pub(super) fn read<R: Read, T: DeserializeOwned>(input: &mut R) -> io::Result<Option<T>> {
    let mut header = [0; 4];
    if input.read(&mut header[..1])? == 0 {
        return Ok(None);
    }
    input.read_exact(&mut header[1..])?;
    let mut data = vec![0; frame_length(header)?];
    input.read_exact(&mut data)?;
    serde_json::from_slice(&data)
        .map(Some)
        .map_err(io::Error::other)
}

pub(super) fn write<W: Write>(output: &mut W, value: &impl Serialize) -> io::Result<()> {
    let data = payload(value)?;
    output.write_all(&(data.len() as u32).to_be_bytes())?;
    output.write_all(&data)?;
    output.flush()
}

pub(super) async fn read_async<R: AsyncRead + Unpin, T: DeserializeOwned>(
    input: &mut R,
) -> io::Result<Option<T>> {
    let mut header = [0; 4];
    if input.read(&mut header[..1]).await? == 0 {
        return Ok(None);
    }
    input.read_exact(&mut header[1..]).await?;
    let mut data = vec![0; frame_length(header)?];
    input.read_exact(&mut data).await?;
    serde_json::from_slice(&data)
        .map(Some)
        .map_err(io::Error::other)
}

pub(super) async fn write_async<W: AsyncWrite + Unpin>(
    output: &mut W,
    value: &impl Serialize,
) -> io::Result<()> {
    let data = payload(value)?;
    output.write_all(&(data.len() as u32).to_be_bytes()).await?;
    output.write_all(&data).await?;
    output.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn framing_round_trips_calls_and_rejects_excess_length_before_reading_payload() {
        let mut bytes = Vec::new();
        let frame = WorkerFrame::Call {
            id: 4,
            method: "chapters.readCurrent".into(),
            args: vec![],
            programmatic: false,
            invocation: None,
            page: None,
            page_generation: None,
        };
        write(&mut bytes, &frame).unwrap();
        let mut stream = bytes.as_slice();
        assert!(matches!(
            read(&mut stream).unwrap(),
            Some(WorkerFrame::Call { id: 4, .. })
        ));
        assert!(read::<_, WorkerFrame>(&mut stream).unwrap().is_none());
        let mut excess = ((FRAME_LIMIT + 1) as u32)
            .to_be_bytes()
            .as_slice()
            .to_owned();
        excess.extend_from_slice(b"never read");
        let mut stream = excess.as_slice();
        assert!(read::<_, WorkerFrame>(&mut stream).is_err());
        assert_eq!(stream, b"never read");
    }

    #[test]
    fn cancel_frame_round_trips_both_reasons_and_rejects_invalid_reason() {
        for (reason, expected) in [
            (CancelReason::Cancelled, "cancelled"),
            (CancelReason::Timeout, "timeout"),
        ] {
            let mut bytes = Vec::new();
            write(&mut bytes, &HostFrame::Cancel { id: 7, reason }).unwrap();
            let json = std::str::from_utf8(&bytes[4..]).unwrap();
            assert!(json.contains(&format!("\"reason\":\"{expected}\"")));
            let mut stream = bytes.as_slice();
            assert!(matches!(
                read::<_, HostFrame>(&mut stream).unwrap(),
                Some(HostFrame::Cancel { id: 7, reason: actual }) if actual == reason
            ));
        }
        let invalid = br#"{"type":"cancel","id":7,"reason":"expired"}"#;
        let mut framed = Vec::new();
        framed.extend_from_slice(&(invalid.len() as u32).to_be_bytes());
        framed.extend_from_slice(invalid);
        let mut stream = framed.as_slice();
        assert!(read::<_, HostFrame>(&mut stream).is_err());
    }

    #[test]
    fn invoke_native_codec_mask_is_private_optional_and_legacy_compatible() {
        let legacy: HostFrame =
            serde_json::from_str(r#"{"type":"invoke","id":3,"method":"command","args":null}"#)
                .unwrap();
        assert!(matches!(
            legacy,
            HostFrame::Invoke {
                id: 3,
                native_codec: 0,
                ..
            }
        ));

        let disabled = HostFrame::Invoke {
            id: 4,
            method: "command".into(),
            args: Value::Null,
            native_codec: 0,
        };
        let encoded = serde_json::to_string(&disabled).unwrap();
        assert!(!encoded.contains("native_codec"), "{encoded}");

        let enabled = HostFrame::Invoke {
            id: 5,
            method: "command".into(),
            args: Value::Null,
            native_codec: 3,
        };
        let encoded = serde_json::to_string(&enabled).unwrap();
        assert!(encoded.contains(r#""native_codec":3"#), "{encoded}");
        let decoded: HostFrame = serde_json::from_str(&encoded).unwrap();
        assert!(matches!(
            decoded,
            HostFrame::Invoke {
                id: 5,
                native_codec: 3,
                ..
            }
        ));
        assert_eq!(API_VERSION, 2);
    }

    #[test]
    fn log_batch_round_trips_and_validates_levels() {
        let mut bytes = Vec::new();
        let frame = WorkerFrame::LogBatch {
            entries: vec![LogEntry {
                level: LogLevel::Warn,
                at: 1_700_000_000_123,
                args: vec!["hello".into(), "{count: 2}".into()],
            }],
            dropped: 3,
        };
        write(&mut bytes, &frame).unwrap();
        let json = std::str::from_utf8(&bytes[4..]).unwrap();
        assert!(json.contains(r#""type":"logBatch""#), "{json}");
        assert!(json.contains(r#""level":"warn""#), "{json}");
        let mut stream = bytes.as_slice();
        assert!(matches!(
            read::<_, WorkerFrame>(&mut stream).unwrap(),
            Some(WorkerFrame::LogBatch { entries, dropped: 3 })
                if entries.len() == 1
                    && entries[0].level == LogLevel::Warn
                    && entries[0].args == vec!["hello".to_string(), "{count: 2}".to_string()]
        ));
        assert!(read::<_, WorkerFrame>(&mut stream).unwrap().is_none());

        let zero = serde_json::to_string(&WorkerFrame::LogBatch {
            entries: vec![],
            dropped: 0,
        })
        .unwrap();
        assert!(!zero.contains("dropped"), "{zero}");

        let invalid = serde_json::from_str::<WorkerFrame>(
            r#"{"type":"logBatch","entries":[{"level":"trace","at":1,"args":[]}]}"#,
        );
        assert!(invalid.is_err());
    }

    #[test]
    fn start_logging_flags_are_private_and_legacy_compatible() {
        let legacy: HostFrame =
            serde_json::from_str(r#"{"type":"start","protocol":2,"source":"x","activation":{}}"#)
                .unwrap();
        assert!(matches!(
            legacy,
            HostFrame::Start {
                logging: false,
                inspect_hooks: false,
                eval: false,
                ..
            }
        ));
        let enabled = serde_json::to_string(&HostFrame::Start {
            protocol: API_VERSION,
            source: "x".into(),
            activation: Value::Null,
            preparing: false,
            logging: true,
            inspect_hooks: true,
            eval: true,
        })
        .unwrap();
        assert!(enabled.contains(r#""logging":true"#), "{enabled}");
        assert!(enabled.contains(r#""inspect_hooks":true"#), "{enabled}");
        assert!(enabled.contains(r#""eval":true"#), "{enabled}");
        let disabled = serde_json::to_string(&HostFrame::Start {
            protocol: API_VERSION,
            source: "x".into(),
            activation: Value::Null,
            preparing: false,
            logging: false,
            inspect_hooks: false,
            eval: false,
        })
        .unwrap();
        assert!(!disabled.contains("logging"), "{disabled}");
        assert!(!disabled.contains("inspect_hooks"), "{disabled}");
        assert!(!disabled.contains("eval"), "{disabled}");
    }
}
