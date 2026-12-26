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
}
pub(super) const API_VERSION: u32 = 2;
pub(super) const FRAME_LIMIT: usize = 8 * 1024 * 1024;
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
    },
    Cancel {
        id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        invocation: Option<u64>,
    },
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
}
