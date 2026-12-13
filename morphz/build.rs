use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

const COMMIT_OVERRIDE: &str = "MORPHZ_BUILD_GIT_COMMIT";
mod remote_store_codegen;

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/computer_use/mac_peer.h");
        println!("cargo:rerun-if-changed=src/computer_use/mac_peer.m");
        cc::Build::new()
            .file("src/computer_use/mac_peer.m")
            .flag("-fobjc-arc")
            .compile("morphz_computer_peer");
        println!("cargo:rustc-link-lib=framework=Security");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }
    if env::var_os("CARGO_FEATURE_REMOTE_STORE").is_some() {
        remote_store_codegen::generate();
    }
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed={COMMIT_OVERRIDE}");

    let commit = env::var(COMMIT_OVERRIDE)
        .ok()
        .and_then(normalize_commit)
        .unwrap_or_else(|| {
            if env::var("PROFILE").as_deref() == Ok("release") {
                register_git_inputs();
                git_output(&["rev-parse", "--short=12", "HEAD"])
                    .and_then(normalize_commit)
                    .unwrap_or_else(|| "unknown".to_string())
            } else {
                "dev".to_string()
            }
        });

    println!("cargo:rustc-env=MORPHZ_GIT_COMMIT={commit}");
}

fn normalize_commit(value: String) -> Option<String> {
    let value = value.trim();
    if value.is_empty()
        || !value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || ".-_".contains(character))
    {
        return None;
    }
    Some(value.to_string())
}

fn git_output(args: &[&str]) -> Option<String> {
    let output = Command::new("git").args(args).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn register_git_inputs() {
    let Some(head_path) = git_output(&["rev-parse", "--git-path", "HEAD"]) else {
        return;
    };
    register_path(&head_path);

    let Some(reference) = git_output(&["symbolic-ref", "--quiet", "HEAD"]) else {
        return;
    };
    if let Some(reference_path) = git_output(&["rev-parse", "--git-path", &reference]) {
        register_path(&reference_path);
    }
}

fn register_path(path: &str) {
    let path = Path::new(path);
    let absolute = if path.is_absolute() {
        PathBuf::from(path)
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    println!("cargo:rerun-if-changed={}", absolute.display());
}
