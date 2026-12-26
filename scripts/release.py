"""Validate one reviewed release. All network operations here are read-only."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tomllib
from urllib.error import HTTPError
from urllib.request import Request, urlopen

PRODUCT = "reader-next"
VERSION = "1.3.0"
EDITIONS = ("reader",)
REPO = "1432433gg/" + PRODUCT
IMAGE = "ghcr.io/" + REPO
NOTES = Path("releases/v" + VERSION + ".md")


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def validate(version, sha, checksum):
    require(version == VERSION, "wrong version")
    require(re.fullmatch("[0-9a-f]{40}", sha) and git("rev-parse", "HEAD") == sha, "wrong commit")
    require(not git("status", "--porcelain", "--untracked-files=all"), "dirty checkout")
    require(hashlib.sha256(subprocess.check_output(["git", "show", "HEAD:" + NOTES.as_posix()])).hexdigest() == checksum, "unreviewed release notes")
    path = Path("frontend" if PRODUCT == "reader-next" else ".")
    pkg = json.loads((path / "package.json").read_text())
    lock = json.loads((path / "package-lock.json").read_text())
    versions = [pkg["version"], lock["version"], lock["packages"][""]["version"]]
    if PRODUCT == "reader-next":
        cargo = tomllib.loads(Path("Cargo.toml").read_text())
        root, = [p for p in tomllib.loads(Path("Cargo.lock").read_text())["package"]
                 if p["name"] == PRODUCT and "source" not in p]
        versions.extend([cargo["package"]["version"], root["version"]])
    require(all(v == version for v in versions), "metadata mismatch")
    require(re.findall(r'org.opencontainers.image.version="([^"]+)"', Path("Dockerfile").read_text()) == [version],
            "OCI version mismatch")
    require(Path("CHANGELOG.md").read_text(encoding="utf-8").splitlines()[2] == "## " + version,
            "missing changelog")
    print("validated", REPO, "v" + version, sha, NOTES, checksum)


def tag(edition):
    require(edition in EDITIONS, "unknown edition")
    return VERSION if edition == "reader" else VERSION + "-" + edition


def lookup(reference):
    # A private or inaccessible repository must never look like an available tag.
    token_url = f"https://ghcr.io/token?service=ghcr.io&scope=repository:{REPO}:pull"
    with urlopen(token_url, timeout=20) as reply:
        token = json.load(reply)["token"]
    request = Request(f"https://ghcr.io/v2/{REPO}/manifests/{reference}", headers={
        "Authorization": "Bearer " + token,
        "Accept": "application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json",
    })
    try:
        with urlopen(request, timeout=20) as reply:
            digest = reply.headers.get("Docker-Content-Digest", "")
            require(reply.status == 200 and re.fullmatch("sha256:[a-f0-9]{64}", digest), "invalid registry response")
            require(digest == "sha256:" + hashlib.sha256(reply.read()).hexdigest(), "registry digest mismatch")
            return digest
    except HTTPError as error:
        if error.code != 404:
            raise
        errors = json.load(error)["errors"]
        require(len(errors) == 1 and errors[0]["code"] == "MANIFEST_UNKNOWN", "inconclusive lookup")
        return None


def available(edition):
    reference = tag(edition)
    require(lookup(reference) is None, "occupied destination " + IMAGE + ":" + reference)
    print("available", IMAGE + ":" + reference)


def gate(edition, sha):
    ref = "refs/tags/v" + VERSION
    require(os.environ["GITHUB_REPOSITORY"] == REPO and os.environ["GITHUB_REF"] == ref
            and os.environ["GITHUB_SHA"] == sha, "unapproved release ref")
    # This procedure uses lightweight tags at the approved object.
    remote = git("ls-remote", "https://github.com/" + REPO + ".git", "refs/heads/main", ref)
    require(set(remote.splitlines()) == {sha + "\trefs/heads/main", sha + "\t" + ref}, "remote ref mismatch")
    # One owner-approved correction of the withdrawn unsigned release.
    # Reject a changed target, an unapproved revision or a manual overwrite.
    replacement = os.environ.get("REPLACE_WITHDRAWN_SHA")
    if replacement:
        require(replacement == sha and os.environ.get("GITHUB_ACTOR") == "1432433gg"
                and os.environ.get("GITHUB_EVENT_NAME") == "push", "unapproved replacement")
        withdrawn = {
            "reader": "sha256:fa6af2ad0bccea5b0c238b89defd268750c1bb22c9904a93477646b04608b9da",
        }
        require(lookup(tag(edition)) == withdrawn[edition], "withdrawn digest mismatch")
        print("verified withdrawn index", tag(edition), withdrawn[edition])
    else:
        available(edition)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("version")
    parser.add_argument("commit")
    parser.add_argument("notes_sha256")
    parser.add_argument("--gate", choices=EDITIONS)
    args = parser.parse_args()
    validate(args.version, args.commit, args.notes_sha256)
    if args.gate:
        gate(args.gate, args.commit)
