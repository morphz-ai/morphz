#!/usr/bin/env python3
"""Build and sign the provider-neutral Morphz Edge release manifest."""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import stat
import subprocess
import tarfile
import zipfile
from datetime import datetime, timezone


def raw_entrypoint(archive, members, entrypoint):
    match = None
    for member, name, regular in members:
        if name.removeprefix("./") != entrypoint:
            continue
        if match is not None or not regular:
            raise argparse.ArgumentTypeError("bundle must contain exactly one raw Edge entrypoint")
        match = member
    if match is None:
        raise argparse.ArgumentTypeError("bundle must contain exactly one raw Edge entrypoint")
    open_entry = archive.open if isinstance(archive, zipfile.ZipFile) else archive.extractfile
    with open_entry(match) as handle:
        size = 0
        digest = hashlib.sha256()
        while chunk := handle.read(64 * 1024):
            size += len(chunk)
            if size > 256 * 1024 * 1024:
                raise argparse.ArgumentTypeError("Edge entrypoint exceeds the update size budget")
            digest.update(chunk)
    return {"binary_sha256": digest.hexdigest(), "binary_size_bytes": size}


def artifact(value: str) -> dict[str, object]:
    try:
        platform, architecture, path_text, url = value.split("=", 3)
    except ValueError as error:
        raise argparse.ArgumentTypeError(
            "artifact must be PLATFORM=ARCHITECTURE=PATH=HTTPS_URL"
        ) from error
    path = pathlib.Path(path_text)
    if not path.is_file():
        raise argparse.ArgumentTypeError(f"artifact does not exist: {path}")
    if not url.startswith("https://"):
        raise argparse.ArgumentTypeError("artifact URL must use HTTPS")
    with path.open("rb") as handle:
        digest = hashlib.sha256()
        archive_size = 0
        while chunk := handle.read(64 * 1024):
            digest.update(chunk)
            archive_size += len(chunk)
    item: dict[str, object] = {
        "platform": platform,
        "architecture": architecture,
        "url": url,
        "sha256": digest.hexdigest(),
        "size_bytes": archive_size,
    }
    if platform == "windows":
        if path.suffix.lower() != ".zip":
            raise argparse.ArgumentTypeError(
                "Windows artifacts must be ZIP bundles containing morphz-edge.exe and its sandbox helpers"
            )
        item["archive_format"] = "zip"
        item["entrypoint"] = "morphz-edge.exe"
        with zipfile.ZipFile(path) as archive:
            item.update(raw_entrypoint(
                archive,
                ((member, member.filename,
                  not member.is_dir() and stat.S_IFMT(member.external_attr >> 16)
                  in (0, stat.S_IFREG)) for member in archive.infolist()),
                item["entrypoint"],
            ))
    else:
        if not path.name.endswith(".tar.gz"):
            raise argparse.ArgumentTypeError(
                "macOS and Linux artifacts must be tar.gz bundles containing morphz-edge and its license records"
            )
        item["archive_format"] = "tar.gz"
        item["entrypoint"] = "morphz-edge"
        with tarfile.open(path, "r:gz") as archive:
            item.update(raw_entrypoint(
                archive,
                ((member, member.name, member.isfile()) for member in archive),
                item["entrypoint"],
            ))
    return item


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", required=True)
    parser.add_argument("--channel", choices=("stable", "prerelease"), default="stable")
    parser.add_argument("--signing-key", required=True, type=pathlib.Path)
    parser.add_argument("--output", required=True, type=pathlib.Path)
    parser.add_argument("--artifact", action="append", required=True)
    args = parser.parse_args()
    # Release automation validates the full version with locked node-semver.
    # This signer additionally refuses placing a SemVer prerelease into the
    # stable manifest, including versions carrying build metadata.
    is_prerelease = "-" in args.version.split("+", 1)[0]
    if is_prerelease and args.channel != "prerelease":
        parser.error("prerelease versions require --channel prerelease")
    if args.channel == "prerelease":
        if not is_prerelease:
            parser.error("the prerelease channel requires a prerelease version")
        if "prereleases" not in args.output.resolve().parts:
            parser.error("prerelease manifests must be written under a prereleases directory")
    try:
        artifacts = [artifact(value) for value in args.artifact]
    except (argparse.ArgumentTypeError, OSError, EOFError, tarfile.TarError, zipfile.BadZipFile) as error:
        parser.error(f"invalid Edge release artifact: {error}")
    if not args.signing_key.is_file():
        parser.error("the release signing key does not exist")
    try:
        key_info = subprocess.run(
            ["openssl", "ec", "-in", str(args.signing_key), "-text", "-noout"],
            check=True,
            capture_output=True,
            text=True,
        )
    except subprocess.CalledProcessError:
        parser.error("the release signing key must be an EC private key")
    if "ASN1 OID: prime256v1" not in (key_info.stdout + key_info.stderr):
        parser.error("the release signing key must use P-256 (prime256v1)")
    identities = {(item["platform"], item["architecture"]) for item in artifacts}
    if len(identities) != len(artifacts):
        parser.error("each platform/architecture may appear only once")
    manifest = {
        "schema_version": 1,
        "version": args.version,
        "channel": args.channel,
        "published_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "artifacts": sorted(
            artifacts,
            key=lambda item: (item["platform"], item["architecture"]),
        ),
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    subprocess.run(
        [
            "openssl",
            "dgst",
            "-sha256",
            "-sign",
            str(args.signing_key),
            "-out",
            str(args.output) + ".sig",
            str(args.output),
        ],
        check=True,
    )


if __name__ == "__main__":
    main()
