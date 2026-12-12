#!/usr/bin/env python3
"""MVP WebUI deployment checks (run on the Linux host that serves xl-qb)."""

import http.cookiejar
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ.get("XL_QB_URL", "http://127.0.0.1:18080").rstrip("/")
USER = os.environ.get("XL_QB_USERNAME", "admin")
PASSWORD = os.environ.get("XL_QB_PASSWORD", "adminadmin")

failures = []


def check(name, fn):
    try:
        fn()
        print("[PASS] " + name)
    except Exception as exc:  # noqa: BLE001 - report the raw failure
        failures.append(name)
        print("[FAIL] %s: %s" % (name, exc))


def get(opener, path):
    return opener.open(BASE + path, timeout=15)


def body(resp):
    return resp.read().decode("utf-8", "replace")


def test_index():
    resp = get(urllib.request.build_opener(), "/")
    text = body(resp)
    assert resp.status == 200, resp.status
    assert 'id="login-form"' in text, "login form missing"
    assert 'src="/app.js"' in text, "app.js missing"
    assert 'id="batchbar"' in text, "batch toolbar missing"
    assert 'id="select-all"' in text, "select-all checkbox missing"


def test_assets():
    opener = urllib.request.build_opener()
    js = body(get(opener, "/app.js"))
    css = body(get(opener, "/style.css"))
    assert "torrents/info" in js, "app.js does not load torrents"
    assert "batchAction" in js, "app.js lacks batch action handler"
    assert "row-select" in js, "app.js lacks row selection"
    assert ".topbar" in css, "style.css incomplete"
    assert ".batchbar" in css, "style.css lacks batch toolbar"
    assert "min-width: 980px" in css, "narrow-screen table scroll missing"
    assert "table-layout: fixed" in css, "fixed column proportions missing"
    assert ".actions-cell" in css, "action button row missing"
    assert "actions-cell" in js, "app.js lacks action wrapper"


def test_api_requires_auth():
    opener = urllib.request.build_opener()
    try:
        get(opener, "/api/v2/app/version")
    except urllib.error.HTTPError as exc:
        assert exc.code == 403, exc.code
        return
    raise AssertionError("API did not require authentication")


def test_login_and_preferences():
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    data = urllib.parse.urlencode({"username": USER, "password": PASSWORD}).encode()
    resp = opener.open(BASE + "/api/v2/auth/login", data=data, timeout=15)
    text = body(resp).strip()
    assert text == "Ok.", text
    assert any(c.name == "SID" for c in jar), "no SID cookie"
    prefs = body(get(opener, "/api/v2/app/preferences"))
    assert "web_ui_api_key" in prefs, "preferences lacks web_ui_api_key"
    version = body(get(opener, "/api/v2/app/version")).strip()
    assert version == "v5.2.0", version
    print("       version=%s, SID cookie ok" % version)


def main():
    check("GET / serves login page", test_index)
    check("static app.js/style.css served", test_assets)
    check("API still requires auth", test_api_requires_auth)
    check("login + preferences + version", test_login_and_preferences)
    print("")
    if failures:
        print("FAILED: %d check(s): %s" % (len(failures), ", ".join(failures)))
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
