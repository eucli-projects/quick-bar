//! Build script for the `native-selection` crate.
//!
//! Compiles the vendored selection-hook v2.1.2 Windows sources (N-API removed)
//! and links the Windows system libraries they require. Non-Windows targets
//! compile no C++ at all; `src/ffi.rs` provides a compile-time stub there.

use std::path::{Path, PathBuf};

fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "windows" {
        return;
    }

    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let csrc = manifest_dir.join("csrc");

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .std("c++17")
        .include(&csrc)
        .define("UNICODE", None)
        .define("_UNICODE", None)
        .define("NOMINMAX", None)
        .define("WIN32_LEAN_AND_MEAN", None)
        .warnings(false);

    // MSVC-specific flags. The cc crate already selects the C++ compiler, but
    // exception handling and source encoding must be explicit for `/utf-8`
    // sources containing Chinese comments.
    if build.get_compiler().is_like_msvc() {
        build.flag("/EHsc").flag("/utf-8");
    }

    let sources: &[&str] = &[
        "csrc/core/engine.cc",
        "csrc/lib/clipboard.cc",
        "csrc/lib/keyboard.cc",
        "csrc/lib/string_pool.cc",
        "csrc/lib/utils.cc",
        "csrc/native_dispatcher.cc",
        "csrc/native_worker.cc",
        "csrc/native_host.cc",
        "csrc/sync_selection_service.cc",
        "csrc/qb_selection_ffi.cc",
    ];
    for source in sources {
        build.file(manifest_dir.join(source));
    }
    build.compile("native-selection-csrc");

    for source in sources {
        println!("cargo:rerun-if-changed={source}");
    }
    emit_rerun_for_tree(&csrc);

    for lib in [
        "ole32",
        "oleaut32",
        "oleacc",
        "user32",
        "gdi32",
        "shell32",
        "wtsapi32",
        "psapi",
        "uiautomationcore",
    ] {
        println!("cargo:rustc-link-lib={lib}");
    }
}

/// Emit `rerun-if-changed` for every header and source below `csrc`.
fn emit_rerun_for_tree(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            emit_rerun_for_tree(&path);
        } else {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }
}
