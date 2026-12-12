#!/usr/bin/env python3
"""End-to-end integration test for xl-qb (qBittorrent Web API v2 compatible)."""

import argparse
import http.cookiejar
import json
import sys
import time
import urllib.parse
import urllib.request

UBUNTU_URL = "https://releases.ubuntu.com/26.04/ubuntu-26.04.1-desktop-amd64.iso.torrent"
UBUNTU_HASH = "5b1e0d988fc7a0c9e99bd852071681a59974b39f"
UBUNTU_MAGNET = (
    "magnet:?xt=urn:btih:" + UBUNTU_HASH +
    "&dn=ubuntu-26.04.1-desktop-amd64.iso"
    "&tr=https%3A%2F%2Ftorrent.ubuntu.com%2Fannounce"
)


class Client:
    def __init__(self, base, user, password):
        self.base = base.rstrip("/")
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.jar))
        self.user = user
        self.password = password
        self.sid = None

    def request(self, method, path, data=None, params=None, raw=False):
        url = self.base + path
        if params:
            url += "?" + urllib.parse.urlencode(params)
        body = None
        headers = {}
        if data is not None:
            body = urllib.parse.urlencode(data).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        with self.opener.open(req, timeout=60) as resp:
            payload = resp.read()
            if raw:
                return resp.status, payload
            return resp.status, payload.decode("utf-8", "replace")

    def get(self, path, params=None):
        return self.request("GET", path, params=params)

    def post(self, path, data=None):
        return self.request("POST", path, data=data or {})

    def login(self):
        text = self.post("/api/v2/auth/login",
                         {"username": self.user, "password": self.password})[1]
        if text.strip() != "Ok.":
            raise RuntimeError("login failed: %r" % text)
        for c in self.jar:
            if c.name == "SID":
                self.sid = c.value
        if not self.sid:
            raise RuntimeError("no SID cookie")

    def torrents(self, hashes=None):
        params = {"hashes": hashes} if hashes else None
        code, text = self.get("/api/v2/torrents/info", params)
        if code != 200:
            raise RuntimeError("torrents/info HTTP %s: %s" % (code, text))
        return json.loads(text)


def now():
    return time.strftime("%H:%M:%S")


def log(msg):
    print("[%s] %s" % (now(), msg), flush=True)


def wait_for(fn, timeout, interval=2.0, what="condition"):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            value = fn()
            if value:
                return value
        except Exception as exc:  # noqa: BLE001
            last = exc
        time.sleep(interval)
    raise RuntimeError("timeout waiting for %s (last error: %s)" % (what, last))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8080")
    ap.add_argument("--user", default="admin")
    ap.add_argument("--password", default="adminadmin")
    ap.add_argument("--torrent-url", default=UBUNTU_URL)
    ap.add_argument("--torrent-hash", default=UBUNTU_HASH)
    ap.add_argument("--magnet", default=UBUNTU_MAGNET)
    ap.add_argument("--timeout", type=int, default=180)
    ap.add_argument("--skip-magnet", action="store_true")
    ap.add_argument("--savepath", default=None)
    args = ap.parse_args()

    c = Client(args.base, args.user, args.password)
    failures = []
    created = []

    def check(name, fn):
        try:
            fn()
            log("PASS %s" % name)
        except Exception as exc:  # noqa: BLE001
            log("FAIL %s: %s" % (name, exc))
            failures.append((name, str(exc)))

    check("login", c.login)
    check("app/version", lambda: (_ for _ in ()).throw(AssertionError("empty"))
          if not c.get("/api/v2/app/version")[1].startswith("v") else None)
    check("app/webapiVersion", lambda: (_ for _ in ()).throw(AssertionError("empty"))
          if not c.get("/api/v2/app/webapiVersion")[1].startswith("2.") else None)
    check("transfer/info", lambda: json.loads(c.get("/api/v2/transfer/info")[1]))

    def add_torrent():
        data = {"urls": args.torrent_url, "paused": "false"}
        if args.savepath:
            data["savepath"] = args.savepath
        code, text = c.post("/api/v2/torrents/add", data)
        assert text.strip() == "Ok.", "add returned %r" % text
        created.append(args.torrent_hash)

    check("torrents/add (url)", add_torrent)

    def torrent_grows():
        t = wait_for(lambda: next((x for x in c.torrents(args.torrent_hash)), None),
                     args.timeout, what="torrent visible")
        assert t["state"] in ("downloading", "metaDL", "stalledDL", "queuedDL"), t["state"]
        start = t["progress"]
        log("state=%s progress=%.4f size=%s" % (t["state"], t["progress"], t["size"]))

        def grown():
            cur = next(x for x in c.torrents(args.torrent_hash) if x["hash"] == args.torrent_hash)
            log("progress=%.4f dlspeed=%s state=%s" %
                (cur["progress"], cur["dlspeed"], cur["state"]))
            return cur if cur["progress"] > start + 0.0005 else None
        return wait_for(grown, args.timeout, what="progress growth")

    check("torrent downloads", torrent_grows)

    def pause():
        assert c.post("/api/v2/torrents/pause", {"hashes": args.torrent_hash})[1].strip() == "Ok."
        t = wait_for(lambda: next((x for x in c.torrents(args.torrent_hash)
                                   if x["state"].startswith("paused")), None),
                     30, what="paused state")
        log("paused state=%s" % t["state"])
    check("torrents/pause", pause)

    def resume():
        before = next(x for x in c.torrents(args.torrent_hash))["progress"]
        assert c.post("/api/v2/torrents/resume", {"hashes": args.torrent_hash})[1].strip() == "Ok."

        def grown():
            cur = next(x for x in c.torrents(args.torrent_hash) if x["hash"] == args.torrent_hash)
            log("resume progress=%.4f dlspeed=%s state=%s" %
                (cur["progress"], cur["dlspeed"], cur["state"]))
            return cur if cur["progress"] > before else None
        wait_for(grown, args.timeout, what="resume progress")
    check("torrents/resume (recreate)", resume)

    check("torrents/files", lambda: json.loads(c.get("/api/v2/torrents/files",
                                                     {"hash": args.torrent_hash})[1]))
    check("torrents/properties", lambda: json.loads(c.get("/api/v2/torrents/properties",
                                                          {"hash": args.torrent_hash})[1]))
    check("sync/maindata", lambda: json.loads(c.get("/api/v2/sync/maindata")[1]))

    def delete():
        assert c.post("/api/v2/torrents/delete",
                      {"hashes": args.torrent_hash, "deleteFiles": "false"})[1].strip() == "Ok."
        wait_for(lambda: not c.torrents(args.torrent_hash), 30, what="torrent removal")
    check("torrents/delete", delete)

    if not args.skip_magnet:
        def add_magnet():
            code, text = c.post("/api/v2/torrents/add", {"urls": args.magnet, "paused": "false"})
            assert text.strip() == "Ok.", "magnet add returned %r" % text
            created.append(args.torrent_hash)

        check("torrents/add (magnet)", add_magnet)

        def magnet_meta():
            def meta_ok():
                t = next((x for x in c.torrents(args.torrent_hash)), None)
                if not t:
                    return None
                log("magnet state=%s progress=%.5f size=%s" %
                    (t["state"], t["progress"], t["size"]))
                if t["state"] == "downloading" and t["size"] > 0 and t["progress"] > 0:
                    return t
                if t["state"] == "metaDL":
                    return None
                return None
            wait_for(meta_ok, args.timeout, what="magnet metadata + download")
        check("magnet metadata + download", magnet_meta)

        def delete_magnet():
            assert c.post("/api/v2/torrents/delete",
                          {"hashes": args.torrent_hash, "deleteFiles": "false"})[1].strip() == "Ok."
            wait_for(lambda: not c.torrents(args.torrent_hash), 30, what="magnet removal")
        check("magnet delete", delete_magnet)


    log("==== result: %d failure(s) ====" % len(failures))
    for name, err in failures:
        log(" - %s: %s" % (name, err))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
