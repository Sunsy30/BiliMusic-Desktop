// RUSTSEC-2026-0724. Exercise the wire decoder without a running session bus.
use zbus::{
    message::{Flags, Header},
    zvariant::{LE, Value, serialized::Context, to_bytes},
};

#[test]
fn future_fields_and_flags_preserve_known_values() {
    let fields = vec![(42u8, Value::from("extension")), (5u8, Value::from(123u32))];
    for flags in [1u8, 0x81] {
        let wire = ((b'l', 2u8, flags, 1u8, 0u32, 1u32), &fields);
        let bytes = to_bytes(Context::new_dbus(LE, 0), &wire).unwrap();
        let (header, used): (Header<'_>, _) = bytes.deserialize().unwrap();
        assert_eq!(used, bytes.len());
        assert_eq!(header.reply_serial().unwrap().get(), 123);
        assert_eq!(header.primary().flags(), Flags::NoReplyExpected);
    }
}

#[test]
fn known_fields_are_still_type_checked() {
    let fields = vec![(5u8, Value::from("not a serial"))];
    let wire = ((b'l', 2u8, 0u8, 1u8, 0u32, 1u32), fields);
    let bytes = to_bytes(Context::new_dbus(LE, 0), &wire).unwrap();
    assert!(bytes.deserialize::<Header<'_>>().is_err());
}
