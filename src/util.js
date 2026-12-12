'use strict';

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

function ensureDir(dir) {
  if (!dir) return;
  var parts = path.resolve(dir).split(path.sep);
  var cur = path.isAbsolute(dir) ? path.parse(dir).root : '';
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i];
    if (!p) continue;
    cur = cur ? path.join(cur, p) : p;
    if (!fs.existsSync(cur)) {
      try { fs.mkdirSync(cur); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
  }
}

function atomicWriteJson(file, obj) {
  ensureDir(path.dirname(file));
  var tmp = file + '.tmp.' + process.pid + '.' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(file); } catch (e2) { /* ignore */ }
    fs.renameSync(tmp, file);
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function sha1hex(s) {
  return crypto.createHash('sha1').update(s, 'utf8').digest('hex');
}

function randomHex(n) {
  return crypto.randomBytes(n).toString('hex');
}

var BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(str) {
  var bits = 0;
  var value = 0;
  var out = [];
  var s = String(str).toUpperCase().replace(/=+$/, '');
  for (var i = 0; i < s.length; i++) {
    var idx = BASE32.indexOf(s.charAt(i));
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function parseMagnetHash(magnet) {
  if (!magnet || typeof magnet !== 'string') return null;
  var m = /urn:btih:([a-z0-9]+)/i.exec(magnet);
  if (!m) return null;
  var raw = m[1];
  if (/^[0-9a-f]{40}$/i.test(raw)) return raw.toLowerCase();
  if (/^[a-z2-7]{32}$/i.test(raw)) {
    var buf = base32Decode(raw);
    if (!buf || buf.length !== 20) return null;
    return buf.toString('hex');
  }
  return null;
}

function isMagnet(url) {
  return typeof url === 'string' && /^magnet:\?/i.test(url.trim());
}

function isWithin(root, child) {
  if (!root || !child) return false;
  var r = path.resolve(root);
  var c = path.resolve(child);
  if (process.platform === 'win32') {
    r = r.toLowerCase();
    c = c.toLowerCase();
  }
  return c === r || c.indexOf(r + path.sep) === 0;
}

function safeName(name) {
  var s = String(name || '').replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_').trim();
  s = s.replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!s) s = 'task';
  if (s.length > 80) s = s.slice(0, 80);
  return s;
}

function humanError(err) {
  if (!err) return 'unknown error';
  if (err instanceof Error) return err.message;
  if (typeof err === 'object') {
    if (err.message) return String(err.message);
    try { return JSON.stringify(err); } catch (e) { return String(err); }
  }
  return String(err);
}

function delay(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function lastSeen(epochSec) {
  if (!epochSec) return 0;
  return Math.max(0, Math.floor(Date.now() / 1000) - epochSec);
}

function contentTypeBoundary(ct) {
  if (!ct) return null;
  var m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
  if (!m) return null;
  return m[1] || m[2];
}

function magnetTrackers(magnet) {
  var out = [];
  var re = /[?&]tr=([^&]+)/g;
  var m;
  while ((m = re.exec(String(magnet || '')))) {
    var v = m[1].replace(/\+/g, ' ');
    try { v = decodeURIComponent(v); } catch (e) { /* keep raw */ }
    if (v && out.indexOf(v) < 0) out.push(v);
  }
  return out;
}

module.exports = {
  ensureDir: ensureDir,
  atomicWriteJson: atomicWriteJson,
  readJson: readJson,
  sha1hex: sha1hex,
  randomHex: randomHex,
  base32Decode: base32Decode,
  parseMagnetHash: parseMagnetHash,
  isMagnet: isMagnet,
  isWithin: isWithin,
  safeName: safeName,
  magnetTrackers: magnetTrackers,
  humanError: humanError,
  delay: delay,
  lastSeen: lastSeen,
  contentTypeBoundary: contentTypeBoundary
};
