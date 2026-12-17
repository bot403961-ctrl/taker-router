#!/usr/bin/env python3
"""Push files to bot403961-ctrl/taker-router via GitHub contents API."""
import base64, json, sys, urllib.request, urllib.error
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request
REPO = "bot403961-ctrl/taker-router"
def call(method, path, body=None):
    req = urllib.request.Request("https://api.github.com" + path, method=method,
        data=json.dumps(body).encode() if body else None)
    req.add_header("Accept", "application/vnd.github+json")
    req.add_header("X-GitHub-Api-Version", "2022-11-28")
    req.add_header("User-Agent", "muse-custom-github/1.0")
    if body: req.add_header("Content-Type", "application/json")
    add_surrogate_to_request(req, "custom.github", allowed_hosts=["api.github.com"])
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")
def put(local, remote, message):
    content = open(local, "rb").read()
    st, cur = call("GET", f"/repos/{REPO}/contents/{remote}")
    body = {"message": message, "content": base64.b64encode(content).decode()}
    if st == 200 and cur.get("sha"): body["sha"] = cur["sha"]
    st, res = call("PUT", f"/repos/{REPO}/contents/{remote}", body)
    sha = (res.get("commit") or {}).get("sha", "")
    print(remote, st, sha[:12])
    return sha
if __name__ == "__main__":
    msg = sys.argv[1]
    for pair in sys.argv[2:]:
        local, remote = pair.split(":", 1)
        put(local, remote, msg)
