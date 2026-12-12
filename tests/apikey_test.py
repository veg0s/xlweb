#!/usr/bin/env python3
"""Verify qBittorrent 5.2-style API key auth plus legacy SID/Basic auth.

Usage: python3 tests/apikey_test.py --base http://127.0.0.1:18080 \
           --username admin --password adminadmin
"""
import argparse
import base64
import json
import sys
import urllib.parse
import urllib.request

failures = 0


def request(base, path, method="GET", data=None, headers=None, cookie=None):
    url = base + path
    body = None
    hdrs = dict(headers or {})
    if data is not None:
        if isinstance(data, dict):
            body = urllib.parse.urlencode(data).encode()
            hdrs.setdefault("Content-Type", "application/x-www-form-urlencoded")
        else:
            body = data
    if cookie:
        hdrs["Cookie"] = cookie
    req = urllib.request.Request(url, data=body, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read().decode("utf-8", "replace"), r.headers
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace"), e.headers


def check(name, ok, detail=""):
    global failures
    if ok:
        print("PASS  %s" % name)
    else:
        failures += 1
        print("FAIL  %s  %s" % (name, detail))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:18080")
    ap.add_argument("--username", default="admin")
    ap.add_argument("--password", default="adminadmin")
    args = ap.parse_args()
    base = args.base.rstrip("/")

    code, body, headers = request(base, "/api/v2/app/version")
    check("unauthenticated version rejected", code == 403, "code=%s" % code)

    code, body, headers = request(
        base, "/api/v2/auth/login", "POST",
        {"username": args.username, "password": args.password},
    )
    check("password login", code == 200 and body.strip() == "Ok.", "code=%s body=%s" % (code, body))
    cookie = (headers.get("Set-Cookie") or "").split(";")[0]
    check("SID cookie issued", cookie.startswith("SID="), cookie)

    code, body, _ = request(base, "/api/v2/app/version", cookie=cookie)
    check("app version", code == 200 and body.strip() == "v5.2.0", "code=%s body=%s" % (code, body))
    code, body, _ = request(base, "/api/v2/app/webapiVersion", cookie=cookie)
    check("webapi version", code == 200 and body.strip() == "2.14.1", "code=%s body=%s" % (code, body))

    code, body, _ = request(base, "/api/v2/app/preferences", cookie=cookie)
    prefs = json.loads(body) if code == 200 else {}
    key1 = prefs.get("web_ui_api_key", "")
    check("preferences exposes api key", code == 200 and key1.startswith("qbt_") and len(key1) == 32,
          "code=%s key=%r" % (code, key1))

    bearer1 = {"Authorization": "Bearer " + key1}
    code, body, _ = request(base, "/api/v2/torrents/info", headers=bearer1)
    check("Bearer key accesses torrents/info", code == 200 and body.strip().startswith("["),
          "code=%s body=%s" % (code, body[:80]))

    basic = base64.b64encode(("%s:%s" % (args.username, args.password)).encode()).decode()
    code, _, _ = request(base, "/api/v2/app/version", headers={"Authorization": "Basic " + basic})
    check("Basic auth accepted", code == 200, "code=%s" % code)
    code, _, _ = request(base, "/api/v2/app/version", headers={"Authorization": "Basic " + base64.b64encode(b"admin:wrong").decode()})
    check("Basic auth rejects wrong password", code == 403, "code=%s" % code)

    code, body, _ = request(base, "/api/v2/app/rotateAPIKey", "POST", b"", cookie=cookie)
    data = json.loads(body) if code == 200 else {}
    key2 = data.get("apiKey", "")
    check("rotateAPIKey returns qbt_ key", code == 200 and key2.startswith("qbt_") and len(key2) == 32,
          "code=%s key=%r" % (code, key2))
    check("rotated key differs", key2 and key2 != key1)

    code, _, _ = request(base, "/api/v2/torrents/info", headers={"Authorization": "Bearer " + key1})
    check("old key rejected after rotate", code == 403, "code=%s" % code)
    code, _, _ = request(base, "/api/v2/torrents/info", headers={"Authorization": "Bearer " + key2})
    check("new key accepted after rotate", code == 200, "code=%s" % code)

    code, body, _ = request(base, "/api/v2/app/preferences", headers={"Authorization": "Bearer " + key2})
    prefs2 = json.loads(body) if code == 200 else {}
    check("preferences readable with key", prefs2.get("web_ui_api_key") == key2,
          "code=%s key=%r" % (code, prefs2.get("web_ui_api_key")))

    code, _, _ = request(base, "/api/v2/auth/login", "POST",
                         {"username": args.username, "password": args.password},
                         headers={"Authorization": "Bearer " + key2})
    check("login still needs credentials", code == 200, "code=%s" % code)

    code, body, _ = request(base, "/api/v2/app/deleteAPIKey", "POST", b"", cookie=cookie)
    check("deleteAPIKey", code == 200, "code=%s body=%s" % (code, body))
    code, _, _ = request(base, "/api/v2/torrents/info", headers={"Authorization": "Bearer " + key2})
    check("deleted key rejected", code == 403, "code=%s" % code)

    # Leave a usable key behind for manual Sonarr/WebUI testing.
    code, body, _ = request(base, "/api/v2/app/rotateAPIKey", "POST", b"", cookie=cookie)
    key3 = json.loads(body).get("apiKey", "") if code == 200 else ""
    check("re-issue key for manual use", code == 200 and key3.startswith("qbt_"), "code=%s" % code)
    if key3:
        print("ACTIVE_API_KEY=%s" % key3)

    print("\n%d failure(s)" % failures)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
