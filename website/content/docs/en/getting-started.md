---
title: Getting started
description: Install Morphz, configure a model path, and receive the first real response.
section: start
order: 10
status: current
updated: 2026-12-07
---

Morphz ships as a prebuilt native binary with the Dashboard embedded. The first-run path covers installation, model configuration, and a live response check.

## Prerequisites

- macOS 11 or newer on Apple Silicon or Intel, ARM64 or x86_64 Linux with glibc 2.35 or newer, or x86_64 Windows;
- Access to at least one model service;
- Read and write access to the working directory.

Sandboxed local command execution on Linux requires the administrator-installed Morphz sandbox service (backed by Bubblewrap and AppArmor policy; see `linux-sandbox/INSTALL.md` inside the verified release archive). Bubblewrap alone is not sufficient. The Morphz binary itself installs into the user directory without requiring root access.

## Install with one command

macOS and Linux:

```bash
curl -fsSL https://morphz.dev/install.sh | sh -s -- setup
```

Windows PowerShell:

```powershell
irm https://morphz.dev/install.ps1 | iex
morphz setup
```

The installer shows its detection, download, verification, installation, and PATH configuration stages. It downloads the matching archive from GitHub Releases, verifies its SHA-256 checksum, and installs into the user directory without requiring root access. The `setup` argument starts Setup directly from the installer; new terminals can invoke `morphz` directly.

Updates are explicit and reuse the same verified GitHub Release assets:

```bash
morphz update status
morphz update
```

A successful update retains the previous main binary; use `morphz update rollback` when needed.

## Complete Setup

Setup opens the Dashboard wizard by default. On an interactive SSH or headless Linux session it selects the terminal wizard automatically:

```bash
morphz setup
```

Use the full-screen terminal wizard on SSH hosts or systems without a browser:

```bash
morphz setup --tui
```

To print the Dashboard URL without opening a browser:

```bash
morphz setup --no-open
```

A successful Setup persists a complete model service, auth account, and model route. An OAuth account becomes selectable after its login flow completes successfully.

## Verify the model path

Run the structural diagnostics first:

```bash
morphz doctor
```

Then open Model Services in the Dashboard and test the account. Authentication confirms that credentials are stored; the account test also verifies the selected account, physical model, and live request path, and reports elapsed time or errors.

## Start the first conversation or serve HTTP

Launch the interactive terminal interface (TUI):

```bash
morphz
```

Or provide a prompt directly:

```bash
morphz inspect this project and explain what you can access
```

To open the embedded Web Dashboard or run the HTTP / WebSocket service (default bind `http://127.0.0.1:18804`):

```bash
morphz dashboard
# or start the HTTP / WebSocket server
morphz serve
```

Once the TUI or Dashboard displays a model response, the model path is verified and Morphz is ready for work. If a Session shows only user messages, keep the current Session and trace its model request path with [Operations and troubleshooting](/en/docs/operations).

## Build from source

From the repository root, use the Rust toolchain pinned by `rust-toolchain.toml`:

```bash
cargo build --release
```

The resulting binary is `target/release/morphz`. Source builds support development, review, and independent reproduction; ordinary users can use the one-command installer above.

## Next steps

- Read [HTTP / WebSocket and SDK integration](/en/docs/api-and-sdk) to connect existing services via the HTTP/WS contract, TypeScript / Rust SDKs, or Host Tool manifests;
- Read [Core concepts](/en/docs/core-concepts) to distinguish Contexts from Sessions;
- Read [Sessions and concurrent work](/en/docs/sessions-and-concurrency) to understand independent workstreams over shared cognition;
- Read [Cognitive Applications, Harnesses, and Yao](/en/docs/cognitive-applications) to bind domain practice to an Objective;
- Read [Model services, accounts, and routes](/en/docs/providers-and-models) to understand the model selector;
- Read [Remote OAuth](/en/docs/remote-oauth) before deploying on a remote host.
