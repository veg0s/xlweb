'use strict';

var fs = require('fs');
var os = require('os');
var path = require('path');
var util = require('./util');

function systemDisplayName() {
  try {
    var text = fs.readFileSync('/etc/os-release', 'utf8');
    var m = text.match(/^PRETTY_NAME="?([^"\n]*)"?$/m);
    if (m && m[1]) return m[1];
  } catch (e) { /* ignore */ }
  try {
    var child = require('child_process');
    var name = child.execSync('lsb_release -ds 2>/dev/null', { encoding: 'utf8' }).trim().replace(/^"|"$/g, '');
    if (name) return name;
  } catch (e) { /* ignore */ }
  return 'Linux ' + os.release();
}

function systemArch() {
  var arch = os.arch();
  return ({ x64: 'x86_64', arm64: 'aarch64', ia32: 'i686', arm: 'armv7l' })[arch] || arch;
}

var DEFAULTS = {
  host: '127.0.0.1',
  port: 8080,
  username: 'admin',
  password: 'adminadmin',
  apiKey: '',
  dataDir: '/var/lib/xl-qb',
  downloadDir: '/data/downloads',
  savePathRoots: [],
  kernelHome: '/opt/xunlei/files',
  webuiDir: '',
  sdkVersion: '1.0.0.5',
  appKey: 'bGludXhfdGh1bmRlcgClFwE=',
  appName: 'linux_thunder',
  systemInfo: '',
  magnetTimeoutMs: 120000,
  pollIntervalMs: 1000,
  sessionTtlMs: 86400000,
  maxUploadBytes: 20971520,
  allowUnauthenticated: false
};

function load(configPath) {
  var file = configPath || process.env.XL_QB_CONFIG ||
    path.join(__dirname, '..', 'config.json');
  var raw = {};
  if (fs.existsSync(file)) {
    raw = util.readJson(file, {});
  }
  var cfg = Object.assign({}, DEFAULTS, raw);
  if (process.env.XL_QB_HOST) cfg.host = process.env.XL_QB_HOST;
  if (process.env.XL_QB_PORT) cfg.port = parseInt(process.env.XL_QB_PORT, 10) || cfg.port;
  if (process.env.XL_QB_DATA_DIR) cfg.dataDir = process.env.XL_QB_DATA_DIR;
  if (process.env.XL_QB_DOWNLOAD_DIR) cfg.downloadDir = process.env.XL_QB_DOWNLOAD_DIR;
  if (process.env.XL_QB_KERNEL_HOME) cfg.kernelHome = process.env.XL_QB_KERNEL_HOME;
  if (process.env.XL_QB_API_KEY) cfg.apiKey = process.env.XL_QB_API_KEY;

  cfg.configPath = file;
  cfg.dataDir = path.resolve(cfg.dataDir);
  cfg.downloadDir = path.resolve(cfg.downloadDir);
  cfg.savePathRoots = (cfg.savePathRoots || []).slice();
  if (cfg.savePathRoots.indexOf(cfg.downloadDir) < 0) cfg.savePathRoots.push(cfg.downloadDir);
  cfg.savePathRoots = cfg.savePathRoots.map(function (p) { return path.resolve(p); });
  if (!cfg.systemInfo) {
    cfg.systemInfo = systemDisplayName() + '-' + systemArch();
  }
  cfg.metaDir = path.join(cfg.dataDir, 'meta');
  cfg.torrentDir = path.join(cfg.dataDir, 'torrents');
  cfg.stateFile = path.join(cfg.dataDir, 'state.json');
  cfg.peerIdFile = path.join(cfg.dataDir, 'peerid');
  cfg.apiKeyFile = path.join(cfg.dataDir, 'api-key');

  util.ensureDir(cfg.dataDir);
  util.ensureDir(cfg.metaDir);
  util.ensureDir(cfg.torrentDir);
  util.ensureDir(cfg.downloadDir);

  return cfg;
}

module.exports = { load: load, DEFAULTS: DEFAULTS };
