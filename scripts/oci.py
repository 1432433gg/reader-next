"""Verify native OCI layouts and assemble a deterministic two-platform index."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
from release import PRODUCT, VERSION, EDITIONS, tag, require

MANIFEST = "application/vnd.oci.image.manifest.v1+json"
INDEX = "application/vnd.oci.image.index.v1+json"
ARCHES = ("amd64", "arm64")


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def verify(data, descriptor):
    require(len(data) == descriptor["size"] and digest(data) == descriptor["digest"], "bad blob")


def descriptor(record, edition, arch, sha):
    manifest, config = [base64.b64decode(record[k], validate=True) for k in ("manifest", "config")]
    child = json.loads(manifest)
    require(child["mediaType"] == MANIFEST and child["schemaVersion"] == 2 and child["layers"], "not an image")
    verify(config, child["config"])
    image = json.loads(config)
    require((image["os"], image["architecture"]) == ("linux", arch), "platform mismatch")
    labels = image["config"]["Labels"]
    for key, value in {"title": PRODUCT, "version": VERSION, "revision": sha}.items():
        require(labels["org.opencontainers.image." + key] == value, "wrong " + key)
    if edition != "reader":
        require(labels["io.webview-next.edition"] == edition, "edition mismatch")
        require("WEBVIEW_EDITION=" + edition in image["config"]["Env"], "wrong browser environment")
    return {"mediaType": MANIFEST, "size": len(manifest), "digest": digest(manifest),
            "platform": {"os": "linux", "architecture": arch}}


def capture(layout, output, edition, arch, sha):
    def blob(ref):
        require(re.fullmatch(r"sha256:[a-f0-9]{64}", ref["digest"]), "bad digest")
        return layout / "blobs/sha256" / ref["digest"][7:]

    root, = json.loads((layout / "index.json").read_bytes())["manifests"]
    require(root["mediaType"] == MANIFEST, "unexpected image or attestation count")
    manifest = blob(root).read_bytes()
    verify(manifest, root)
    child = json.loads(manifest)
    config = blob(child["config"]).read_bytes()
    for layer in child["layers"]:
        path = blob(layer)
        with path.open("rb") as stream:
            require(path.stat().st_size == layer["size"] and
                    "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest() == layer["digest"], "bad layer")
    record = {"manifest": base64.b64encode(manifest).decode(), "config": base64.b64encode(config).decode()}
    result = descriptor(record, edition, arch, sha)
    output.mkdir(exist_ok=True, parents=True)
    (output / (arch + ".json")).write_text(json.dumps(record))
    print(result["digest"])


def assemble(folder, edition, sha):
    require(sorted(p.name for p in folder.iterdir()) == ["amd64.json", "arm64.json"], "unexpected digest inputs")
    children = [descriptor(json.loads((folder / (a + ".json")).read_bytes()), edition, a, sha) for a in ARCHES]
    require(len({c["digest"] for c in children}) == 2, "duplicate digest")
    return json.dumps({"schemaVersion": 2, "mediaType": INDEX, "manifests": children},
                      separators=(",", ":")).encode()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("edition", choices=EDITIONS)
    parser.add_argument("sha")
    parser.add_argument("folder", type=Path)
    parser.add_argument("--capture", type=Path)
    parser.add_argument("--arch", choices=ARCHES)
    args = parser.parse_args()
    require(re.fullmatch("[0-9a-f]{40}", args.sha), "invalid revision")
    if args.capture:
        require(args.arch, "architecture required")
        capture(args.capture, args.folder, args.edition, args.arch, args.sha)
    else:
        data = assemble(args.folder, args.edition, args.sha)
        args.folder.with_suffix(".index.json").write_bytes(data)
        print("INDEX", PRODUCT, tag(args.edition), args.sha, digest(data), data.decode())
