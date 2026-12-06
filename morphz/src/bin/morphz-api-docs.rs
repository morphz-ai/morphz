use std::path::PathBuf;
use std::process::ExitCode;

fn workspace_docs_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("morphz crate resides inside workspace root")
        .join("docs")
}

fn check_file(path: &PathBuf, expected: &str) -> Result<bool, std::io::Error> {
    match std::fs::read_to_string(path) {
        Ok(actual) => Ok(actual == expected),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

fn main() -> ExitCode {
    let mut check_only = false;
    let mut explorer_out: Option<PathBuf> = None;
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        let s = arg.to_string_lossy();
        match s.as_ref() {
            "--check" => check_only = true,
            "--explorer-out" => {
                let Some(path) = args.next() else {
                    eprintln!("--explorer-out requires a file path");
                    return ExitCode::from(2);
                };
                explorer_out = Some(PathBuf::from(path));
            }
            other => {
                eprintln!("Unknown argument: {other}");
                eprintln!("Usage: morphz-api-docs [--check] [--explorer-out <path>]");
                return ExitCode::from(2);
            }
        }
    }

    let docs = workspace_docs_dir();
    let json_path = docs.join("openapi.json");
    let yaml_path = docs.join("openapi.yaml");
    let html_path = docs.join("api-explorer.html");

    let expected_json = morphz::api_spec::render_openapi_json();
    let expected_yaml = morphz::api_spec::render_openapi_yaml();
    let expected_html = morphz::api_spec::render_api_explorer_html();

    if check_only {
        let mut ok = true;
        for (label, path, expected) in [
            ("docs/openapi.json", &json_path, &expected_json),
            ("docs/openapi.yaml", &yaml_path, &expected_yaml),
            ("docs/api-explorer.html", &html_path, &expected_html),
        ] {
            match check_file(path, expected) {
                Ok(true) => {}
                Ok(false) => {
                    eprintln!("DRIFT DETECTED: {label} is out of date with Rust API definitions");
                    ok = false;
                }
                Err(err) => {
                    eprintln!("Failed reading {label}: {err}");
                    return ExitCode::from(1);
                }
            }
        }
        if !ok {
            eprintln!("Run `cargo run --release -p morphz --bin morphz-api-docs` to regenerate.");
            return ExitCode::from(1);
        }
        println!(
            "API docs check passed (openapi.json, openapi.yaml, api-explorer.html up to date)."
        );
        return ExitCode::SUCCESS;
    }

    if let Err(err) = std::fs::create_dir_all(&docs) {
        eprintln!("Failed creating {}: {err}", docs.display());
        return ExitCode::from(1);
    }
    for (path, content) in [
        (&json_path, &expected_json),
        (&yaml_path, &expected_yaml),
        (&html_path, &expected_html),
    ] {
        if let Err(err) = std::fs::write(path, content) {
            eprintln!("Failed writing {}: {err}", path.display());
            return ExitCode::from(1);
        }
    }
    if let Some(extra_html) = &explorer_out {
        if let Some(parent) = extra_html.parent() {
            if let Err(err) = std::fs::create_dir_all(parent) {
                eprintln!("Failed creating {}: {err}", parent.display());
                return ExitCode::from(1);
            }
        }
        if let Err(err) = std::fs::write(extra_html, &expected_html) {
            eprintln!("Failed writing {}: {err}", extra_html.display());
            return ExitCode::from(1);
        }
    }
    println!(
        "Generated {}, {}, {}",
        json_path.display(),
        yaml_path.display(),
        html_path.display()
    );
    ExitCode::SUCCESS
}
