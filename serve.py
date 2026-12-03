#!/usr/bin/env python3
"""Local dev server for the p5 + Strudel sketch.

Serves the folder like `python3 -m http.server`, and adds
`POST /api/profiles` so the page can save new profiles under profiles/.

Usage:
    python3 serve.py
    PORT=8001 python3 serve.py
"""

import json
import os
import re
import socket
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PROFILES_DIR = ROOT / "profiles"
INDEX_FILE = PROFILES_DIR / "index.json"
MAX_BODY = 2 * 1024 * 1024  # 2 MB is plenty for a pattern + settings


def profile_slug(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return slug or "profile"


def read_index() -> dict:
    try:
        data = json.loads(INDEX_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        data = {"profiles": []}

    if isinstance(data, list):
        data = {"profiles": data}
    if not isinstance(data, dict):
        data = {"profiles": []}

    profiles = data.get("profiles")
    if not isinstance(profiles, list):
        profiles = []
    data["profiles"] = [
        entry
        for entry in profiles
        if isinstance(entry, dict) and isinstance(entry.get("file"), str)
    ]
    return data


def write_index(data: dict) -> None:
    PROFILES_DIR.mkdir(exist_ok=True)
    INDEX_FILE.write_text(
        json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )


def same_name(a: str, b: str) -> bool:
    return a.strip().casefold() == b.strip().casefold()


def safe_profile_file(filename: str) -> bool:
    return (
        isinstance(filename, str)
        and filename.endswith(".json")
        and filename != "index.json"
        and Path(filename).name == filename
        and not filename.startswith(".")
    )


def delete_profile_file(filename: str) -> None:
    if safe_profile_file(filename):
        try:
            (PROFILES_DIR / filename).unlink()
        except OSError:
            pass


def remove_profiles_named(name: str, keep_file: str | None = None) -> None:
    """Delete every profile with the same name, optionally keeping one file."""
    key = name.strip().casefold()
    if not key:
        return

    data = read_index()
    kept = []
    for entry in data["profiles"]:
        entry_file = entry.get("file")
        if entry_file != keep_file and same_name(
            str(entry.get("name") or ""), name
        ):
            delete_profile_file(entry_file)
        else:
            kept.append(entry)
    data["profiles"] = kept
    write_index(data)

    # Also catch same-name profiles that were never added to the manifest.
    known = {entry.get("file") for entry in kept}
    for path in PROFILES_DIR.glob("*.json"):
        if path.name == "index.json" or path.name == keep_file or path.name in known:
            continue
        try:
            profile = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(profile, dict) and same_name(
            str(profile.get("name") or ""), name
        ):
            try:
                path.unlink()
            except OSError:
                pass


def upsert_index(filename: str, name: str) -> None:
    data = read_index()
    data["profiles"] = [
        entry for entry in data["profiles"] if entry.get("file") != filename
    ]
    data["profiles"].append({"file": filename, "name": name})
    write_index(data)


def write_profile(filename: str, name: str, code: str, settings: dict) -> None:
    profile = {"name": name, "code": code, "settings": settings}
    (PROFILES_DIR / filename).write_text(
        json.dumps(profile, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_POST(self):
        if self.path.split("?", 1)[0] != "/api/profiles":
            self.send_error(404)
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.send_error(400, "Invalid Content-Length")
            return

        if length <= 0 or length > MAX_BODY:
            self.send_error(400, "Invalid body size")
            return

        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.send_error(400, "Invalid JSON")
            return

        if not isinstance(payload, dict):
            self.send_error(400, "Invalid profile")
            return

        code = payload.get("code")
        settings = payload.get("settings", {})
        name = str(payload.get("name") or "").strip() or "Untitled"
        if not isinstance(code, str) or not isinstance(settings, dict):
            self.send_error(400, "Invalid profile shape")
            return

        PROFILES_DIR.mkdir(exist_ok=True)
        overwrite_file = payload.get("file")

        if overwrite_file is not None:
            # Update an existing profile in place, keeping its identity.
            if not safe_profile_file(overwrite_file):
                self.send_error(400, "Invalid profile file")
                return
            if not (PROFILES_DIR / overwrite_file).is_file():
                self.send_error(404, "Profile file not found")
                return

            entry = next(
                (
                    item
                    for item in read_index()["profiles"]
                    if item.get("file") == overwrite_file
                ),
                None,
            )
            name = (
                str(entry.get("name") or "").strip()
                if entry
                else str(payload.get("name") or "").strip()
            ) or Path(overwrite_file).stem

            # Keep exactly one profile per name.
            remove_profiles_named(name, keep_file=overwrite_file)
            write_profile(overwrite_file, name, code, settings)
            upsert_index(overwrite_file, name)

            body = json.dumps(
                {"file": overwrite_file, "name": name, "overwritten": True}
            ).encode("utf-8")
        else:
            # New profile: replace any existing profile with the same name
            # instead of creating `name-2.json` duplicates.
            remove_profiles_named(name)
            slug = profile_slug(name)
            filename = f"{slug}.json"
            counter = 2
            while (PROFILES_DIR / filename).exists():
                filename = f"{slug}-{counter}.json"
                counter += 1

            write_profile(filename, name, code, settings)
            upsert_index(filename, name)

            body = json.dumps({"file": filename, "name": name}).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class DualStackServer(ThreadingHTTPServer):
    """Accept both IPv4 and IPv6 so `localhost` always reaches us."""

    address_family = socket.AF_INET6

    def server_bind(self):
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        super().server_bind()


def main() -> None:
    try:
        port = int(os.environ.get("PORT", "8000"))
    except ValueError:
        raise SystemExit("PORT must be a number")

    try:
        server = DualStackServer(("::", port), Handler)
    except OSError as exc:
        print(f"Could not listen on port {port}: {exc}")
        print(
            "Another server is probably using it "
            f"(for example `python3 -m http.server {port}`)."
        )
        print(f"Stop it, or use another port: PORT={port + 1} python3 serve.py")
        raise SystemExit(1)

    print(f"Serving http://localhost:{port} (Ctrl+C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
