fn javascript_modules() {
    // Harmony builds use a symlink overlay. Resolve it before locating the
    // workspace and its pinned esbuild installation.
    let source = std::path::Path::new("src")
        .canonicalize()
        .expect("workspace source");
    let root = source.parent().unwrap().parent().unwrap();
    // The standard UI realm provides the version pinned by the host lockfile.
    let preact = root.join("node_modules/preact/dist/preact.mjs");
    println!("cargo:rerun-if-changed={}", preact.display());
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::copy(preact, out.join("preact.mjs")).expect("Missing Preact runtime. Run npm ci.");
    // Windows canonicalization adds a verbatim prefix that Node 22 cannot
    // resolve as a main module. Pass a path relative to the workspace cwd.
    let builder = "scripts/build-queue-ranker.mjs";
    println!("cargo:rerun-if-changed={}", root.join(builder).display());
    let output = out.join("queue-ranker.js");
    let status = std::process::Command::new("node")
        .arg(builder)
        .arg(output)
        .current_dir(root)
        .status()
        .expect("Node.js is required for the queue matcher");
    assert!(
        status.success(),
        "Failed to build the queue matcher. Run npm ci in the workspace."
    );
}
fn main() {
    mac_output();
    javascript_modules();
    // The scaled decoder must fit the existing APK size gate. Both Android
    // editions require API 26. Use the API 23 packed relocation format, not
    // RELR (API 28+), and leave all other target/link types untouched.
    if std::env::var("CARGO_CFG_TARGET_OS").is_ok_and(|os| os == "android") {
        println!("cargo:rustc-link-arg-cdylib=-Wl,--pack-dyn-relocs=android");
    }
    println!("cargo:rerun-if-env-changed=BILIMUSIC_BUILD_NUMBER");
    println!("cargo:rerun-if-env-changed=TAURI_BILIMUSIC_BUILD_NUMBER");
    let build = std::env::var("TAURI_BILIMUSIC_BUILD_NUMBER")
        .or_else(|_| std::env::var("BILIMUSIC_BUILD_NUMBER"))
        .unwrap_or_else(|_| "1".into());
    let number: u32 = build.parse().expect("Invalid BILIMUSIC_BUILD_NUMBER");
    assert!(
        (1..=50).contains(&number) && number.to_string() == build,
        "BILIMUSIC_BUILD_NUMBER must be 1–50"
    );
    println!("cargo:rustc-env=BILIMUSIC_BUILD_NUMBER={number}");
    // The app binary gets its side-by-side manifest from Tauri's resource library, but `cargo
    // test` links a bare test executable that still imports TaskDialogIndirect from comctl32 v6.
    // Without a manifest Windows binds comctl32 v5, which lacks that export, and every test dies
    // before main. Embedding a second manifest into the app binary is a duplicate resource, so
    // the test runner opts in through the environment instead of cargo's target scoping (which
    // cannot reach a lib test target).
    println!("cargo:rerun-if-env-changed=BILIMUSIC_WINDOWS_TEST_MANIFEST");
    if std::env::var_os("BILIMUSIC_WINDOWS_TEST_MANIFEST").is_some()
        && std::env::var("CARGO_CFG_TARGET_OS").is_ok_and(|os| os == "windows")
    {
        let manifest = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap())
            .join("tests-windows.manifest");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    }
    let recognition = tauri_build::InlinedPlugin::new().commands(&[
        "recognition_cache_get",
        "recognition_cache_put",
        "recognition_user_artists",
        "recognition_uploader_affinities",
        "music_lexicon_recognize",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().plugin("song-recognition", recognition))
        .expect("failed to build Tauri app");
}

fn mac_output() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let out = std::env::var("OUT_DIR").unwrap();
    let arch = if std::env::var("CARGO_CFG_TARGET_ARCH").unwrap() == "aarch64" {
        "arm64"
    } else {
        "x86_64"
    };
    let target = std::env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_else(|_| "11.0".into());
    let sources = [
        "macos/Output.swift",
        "macos/Policy.swift",
        "../native/ios-player/ios/Sources/ShuffleDeck.swift",
        "../native/ios-player/ios/Sources/QueueOrder.swift",
        "../native/ios-player/ios/Sources/ResumePolicy.swift",
        "../native/ios-player/ios/Sources/OutputGain.swift",
    ];
    println!("cargo:rerun-if-changed=macos/Meter.h");
    println!("cargo:rerun-if-changed=macos/Meter.m");
    let obj = format!("{out}/Meter.o");
    assert!(
        std::process::Command::new("xcrun")
            .args([
                "--sdk",
                "macosx",
                "clang",
                "-O2",
                "-fobjc-arc",
                "-target",
                &format!("{arch}-apple-macosx{target}"),
                "-c",
                "macos/Meter.m",
                "-o",
                &obj
            ])
            .status()
            .unwrap()
            .success()
    );
    println!("cargo:rustc-link-lib=framework=MediaToolbox");
    for file in sources {
        println!("cargo:rerun-if-changed={file}");
    }
    let status = std::process::Command::new("xcrun")
        .args([
            "--sdk",
            "macosx",
            "swiftc",
            "-swift-version",
            "5",
            "-O",
            "-target",
            &format!("{arch}-apple-macosx{target}"),
            "-parse-as-library",
            "-import-objc-header",
            "macos/Meter.h",
            "-emit-library",
            "-static",
            "-module-name",
            "DesktopOutput",
        ])
        .args(sources)
        .arg(obj)
        .args(["-o", &format!("{out}/libDesktopOutput.a")])
        .status()
        .expect("macOS Swift compiler");
    assert!(status.success());
    println!("cargo:rustc-link-search=native={out}");
    let swift = std::process::Command::new("xcrun")
        .args(["--find", "swiftc"])
        .output()
        .expect("swiftc location");
    let toolchain = std::path::PathBuf::from(String::from_utf8(swift.stdout).unwrap().trim());
    println!(
        "cargo:rustc-link-search=native={}",
        toolchain
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("lib/swift/macosx")
            .display()
    );
    println!("cargo:rustc-link-search=native=/usr/lib/swift");
    println!("cargo:rustc-link-lib=static=DesktopOutput");
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
}
