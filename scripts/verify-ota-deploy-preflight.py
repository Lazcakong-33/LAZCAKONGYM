#!/usr/bin/env python3
"""Read-only checks. No uploads, deploys, secret value output, or writes."""
import argparse
import hashlib
import re
import subprocess
import sys
import tarfile
import zipfile

PIN = "12cfccb5e41accd3819cc39c99e7adde561da743b4b53949f85f0b5d9686452e"

def check_archive(path):
    def valid(name):
        parts = name.lower().split("/")
        if name.startswith("/") or "\\" in name or ".." in parts or re.match(r"^[a-z]:", name.lower()):
            return False
        return not any(
            p in {".ota-keys", "node_modules", ".git"}
            or (p.startswith(".env") and p != ".env.example")
            or p.endswith((".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"))
            or "credential" in p or re.search(r"service.account", p)
            for p in parts
        )
    if zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as z:
            return bool(z.infolist()) and all(valid(x.filename) and not ((x.external_attr >> 16) & 0o170000 == 0o120000) for x in z.infolist())
    with tarfile.open(path, "r:*") as t:
        count = 0
        for entry in t:
            count += 1
            if not (entry.isfile() or entry.isdir()) or not valid(entry.name):
                return False
        return count > 0

def check_key(raw):
    raw = raw.replace(b"\\n", b"\n").strip()
    if not re.fullmatch(rb"-----BEGIN PUBLIC KEY-----\s+[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----", raw):
        return False
    p = subprocess.run(["openssl", "pkey", "-pubin", "-outform", "DER"], input=raw + b"\n", stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=False)
    return p.returncode == 0 and hashlib.sha256(p.stdout).hexdigest() == PIN

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--archive", metavar="PATH", help="Inspect the exact deployment input, without extracting entries")
    g.add_argument("--live-public-key", action="store_true", help="Read only the public PEM from the revision serving all live traffic on stdin")
    args = ap.parse_args()
    try:
        ok = check_archive(args.archive) if args.archive else check_key(sys.stdin.buffer.read(4097))
    except (OSError, ValueError, EOFError, tarfile.TarError, zipfile.BadZipFile, subprocess.TimeoutExpired):
        ok = False
    if args.archive:
        print("ARCHIVE_PATH_CHECK_OK" if ok else "DEPLOY_ARCHIVE_UNSAFE_OR_UNREADABLE")
    else:
        print("LIVE_OTA_PUBLIC_KEY_MATCH" if ok else "LIVE_OTA_PUBLIC_KEY_MISSING_OR_MISMATCH")
    return 0 if ok else 1

if __name__ == "__main__":
    sys.exit(main())
