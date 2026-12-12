#!/usr/bin/env python3
"""Concurrency + save-path picker checks for xl-qb.

The Thunder kernel refuses two tasks that use the same save-path string
(XL_CreateBTTask returns 9128), but accepts equivalent strings such as
"/dir", "/dir/." and "/dir/./.". xl-qb therefore passes a unique path alias to
the kernel while keeping the user-facing save_path flat. This test adds three
tiny synthetic torrents into one directory and verifies they are all accepted,
share the same save_path, and that the directory-picker endpoints work.

Usage:
  python3 tests/concurrency_test.py --base http://127.0.0.1:8080
"""

import argparse
import hashlib
import http.cookiejar
import json
import sys
import time
import urllib.parse
import urllib.request
import uuid

FAILS = []


def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (("  " + str(detail)) if detail else ""))
    if not ok:
        FAILS.append(name)


def bencode(value):
    if isinstance(value, int):
        return b"i" + str(value).encode() + b"e"
    if isinstance(value, bytes):
        return str(len(value)).encode() + b":" + value
    if isinstance(value, str):
        return bencode(value.encode())
    if isinstance(value, list):
        return b"l" + b"".join(bencode(v) for v in value) + b"e"
    if isinstance(value, dict):
        return b"d" + b"".join(bencode(k) + bencode(v) for k, v in sorted(value.items())) + b"e"
    raise TypeError(type(value))


def make_torrent(name):
    info = {
        "name": name,
        "piece length": 16384,
        "pieces": hashlib.sha1(name.encode()).digest(),
        "length": 16384,
    }
    return bencode({"announce": "http://127.0.0.1:9/announce", "info": info})


def multipart(fields, files):
    boundary = "----xlqb" + uuid.uuid4().hex
    body = b""
    for key, value in fields.items():
        body += ("--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n"
                 % (boundary, key, value)).encode()
    for key, filename, data in files:
        body += ("--%s\r\nContent-Disposition: form-data; name=\"%s\"; filename=\"%s\"\r\n"
                 "Content-Type: application/x-bittorrent\r\n\r\n" % (boundary, key, filename)).encode()
        body += data + b"\r\n"
    body += ("--%s--\r\n" % boundary).encode()
    return body, "multipart/form-data; boundary=" + boundary


class Client:
    def __init__(self, base):
        self.base = base.rstrip("/")
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def login(self, user, password):
        data = urllib.parse.urlencode({"username": user, "password": password}).encode()
        return self.opener.open(self.base + "/api/v2/auth/login", data=data).read().decode().strip()

    def get(self, path):
        return self.opener.open(self.base + path)

    def get_json(self, path):
        return json.load(self.get(path))

    def post_form(self, path, fields):
        data = urllib.parse.urlencode(fields).encode()
        return self.opener.open(self.base + path, data=data).read().decode().strip()

    def add(self, name, savepath=None):
        data = make_torrent(name)
        fields = {}
        if savepath:
            fields["savepath"] = savepath
        body, ctype = multipart(fields, [("torrents", name + ".torrent", data)])
        req = urllib.request.Request(self.base + "/api/v2/torrents/add", data=body,
                                     headers={"Content-Type": ctype})
        return self.opener.open(req).read().decode().strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8080")
    ap.add_argument("--username", default="admin")
    ap.add_argument("--password", default="adminadmin")
    args = ap.parse_args()

    c = Client(args.base)
    check("login", c.login(args.username, args.password) == "Ok.")

    tag = uuid.uuid4().hex[:8]
    names = ["xlqb-conc-a-" + tag, "xlqb-conc-b-" + tag, "xlqb-conc-c-" + tag]
    hashes = []
    try:
        for name in names:
            body = c.add(name)
            check("add " + name, body == "Ok.", body)
        time.sleep(4)
        infos = c.get_json("/api/v2/torrents/info")
        mine = [t for t in infos if t["name"] in names]
        check("three tasks registered", len(mine) == 3, [t["name"] for t in mine])
        if len(mine) == 3:
            paths = [t["save_path"] for t in mine]
            check("same flat save path", len(set(paths)) == 1, paths)
            check("all accepted by kernel", all(t["state"] != "queuedDL" for t in mine),
                  [(t["name"], t["state"]) for t in mine])
            hashes = [t["hash"] for t in mine]
    finally:
        if hashes:
            c.post_form("/api/v2/torrents/delete", {"hashes": "|".join(hashes), "deleteFiles": "true"})

    root = c.get_json("/api/v2/app/listDirectory")
    check("directory listing", "path" in root and "dirs" in root, root.get("path"))
    sub = "xlqb-dir-" + tag
    created = c.post_form("/api/v2/app/makeDirectory", {"path": root["path"] + "/" + sub})
    check("make directory", created == "Ok.", created)
    after = c.get_json("/api/v2/app/listDirectory?path=" + urllib.parse.quote(root["path"]))
    check("new directory visible", any(d["name"] == sub for d in after["dirs"]))
    forbidden = "Ok."
    try:
        forbidden = c.post_form("/api/v2/app/makeDirectory", {"path": "/etc/xlqb-should-fail"})
    except urllib.error.HTTPError as e:
        forbidden = e.read().decode()
    check("path whitelist enforced", forbidden != "Ok.", forbidden)

    print("\n%d failure(s)" % len(FAILS))
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())



