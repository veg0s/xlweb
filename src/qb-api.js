'use strict';

var urlmod = require('url');
var querystring = require('querystring');
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var util = require('./util');
var multipart = require('./multipart');
var log = require('./logger');

var VERSION = 'v5.2.0';
var WEBAPI_VERSION = '2.14.1';

function Api(cfg, tm, kernel) {
  this.cfg = cfg;
  this.tm = tm;
  this.kernel = kernel;
  this.sessions = {};
  this.apiKey = this.loadApiKey();
}

Api.prototype.generateApiKey = function () {
  var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  var out = [];
  while (out.length < 28) {
    var bytes = crypto.randomBytes(64);
    for (var i = 0; i < bytes.length && out.length < 28; i++) {
      if (bytes[i] < 248) out.push(alphabet.charAt(bytes[i] % 62));
    }
  }
  return 'qbt_' + out.join('');
};

Api.prototype.loadApiKey = function () {
  var file = this.cfg.apiKeyFile;
  if (fs.existsSync(file)) {
    var saved = fs.readFileSync(file, 'utf8').trim();
    if (saved) return saved;
    if (!this.cfg.apiKey) return '';
  }
  var key = this.cfg.apiKey || this.generateApiKey();
  try {
    fs.writeFileSync(file, key + '\n', { mode: 384 });
  } catch (e) {
    log.warn('cannot persist WebUI API key', util.humanError(e));
  }
  log.info('WebUI API key initialized', this.cfg.apiKey ? '(from config)' : '(generated)');
  if (!this.cfg.apiKey) log.info('WebUI API key: ' + key);
  return key;
};

Api.prototype.saveApiKey = function (key) {
  try {
    fs.writeFileSync(this.cfg.apiKeyFile, key ? key + '\n' : '', { mode: 384 });
  } catch (e) {
    log.warn('cannot persist WebUI API key', util.humanError(e));
  }
  this.apiKey = key;
};

Api.prototype.handle = function (req, res) {
  var self = this;
  var parsed = urlmod.parse(req.url, true);
  var pathname = parsed.pathname;
  var query = parsed.query || {};

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Referer, Origin, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    return res.end();
  }

  if (pathname === '/api/v2/auth/login' && req.method === 'POST') {
    return this.readForm(req, function (err, fields) {
      if (err) return self.fail(res, 400, err.message);
      self.login(req, res, fields);
    });
  }
  if (pathname === '/api/v2/auth/logout') {
    this.logout(req, res);
    return;
  }
  if (pathname === '/healthz') {
    return this.json(res, 200, { ok: !!this.kernel.ready, tasks: Object.keys(this.tm.state.tasks).length });
  }
  var authKind = this.authed(req);
  if (this.cfg.allowUnauthenticated !== true && !authKind) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden');
  }

  if (pathname === '/api/v2/app/rotateAPIKey' && req.method === 'POST') {
    if (!authKind) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden');
    }
    var newKey = this.generateApiKey();
    this.saveApiKey(newKey);
    log.info('WebUI API key rotated');
    return this.json(res, 200, { apiKey: newKey });
  }
  if (pathname === '/api/v2/app/deleteAPIKey' && req.method === 'POST') {
    if (!authKind) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden');
    }
    this.saveApiKey('');
    log.info('WebUI API key deleted');
    return this.text(res, 'Ok.');
  }

  try {
    if (pathname === '/api/v2/app/version' && req.method === 'GET') return this.text(res, VERSION);
    if (pathname === '/api/v2/app/webapiVersion' && req.method === 'GET') return this.text(res, WEBAPI_VERSION);
    if (pathname === '/api/v2/app/buildInfo' && req.method === 'GET') {
      return this.json(res, 200, { qt: '5.9.5', libtorrent: '1.2.19', boost: '1.65.1', openssl: '1.1.1', bitness: 64 });
    }
    if (pathname === '/api/v2/app/defaultSavePath' && req.method === 'GET') return this.text(res, this.cfg.downloadDir);
    if (pathname === '/api/v2/app/listDirectory' && req.method === 'GET') {
      return this.listDirectory(res, query.path);
    }
    if (pathname === '/api/v2/app/makeDirectory' && req.method === 'POST') {
      return this.readForm(req, function (err, fields) {
        if (err) return self.fail(res, 400, err.message);
        try {
          var dir = self.allowedDir(fields.path);
          fs.mkdirSync(dir, { recursive: true });
          self.text(res, 'Ok.');
        } catch (e) { self.fail(res, 400, e.message); }
      });
    }
    if (pathname === '/api/v2/app/preferences' && req.method === 'GET') return this.json(res, 200, this.preferences());
    if (pathname === '/api/v2/app/setPreferences' && req.method === 'POST') {
      return this.readForm(req, function (err) {
        if (err) return self.fail(res, 400, err.message);
        self.text(res, 'Ok.');
      });
    }
    if (pathname === '/api/v2/transfer/info' && req.method === 'GET') return this.json(res, 200, this.tm.transferInfo());
    if (pathname === '/api/v2/transfer/speedLimitsMode' && req.method === 'GET') return this.json(res, 200, 0);
    if (pathname === '/api/v2/transfer/toggleSpeedLimitsMode' && req.method === 'POST') return this.text(res, 'Ok.');
    if (pathname === '/api/v2/transfer/setDownloadLimit' && req.method === 'POST') {
      return this.readForm(req, function (err, fields) {
        if (err) return self.fail(res, 400, err.message);
        self.tm.setSpeedLimit(Math.round((parseInt(fields.limit, 10) || 0) / 1024), self.tm.state.limits.up);
        self.text(res, 'Ok.');
      });
    }
    if (pathname === '/api/v2/transfer/setUploadLimit' && req.method === 'POST') {
      return this.readForm(req, function (err, fields) {
        if (err) return self.fail(res, 400, err.message);
        self.tm.setSpeedLimit(self.tm.state.limits.dl, Math.round((parseInt(fields.limit, 10) || 0) / 1024));
        self.text(res, 'Ok.');
      });
    }
    if (pathname === '/api/v2/torrents/info' && req.method === 'GET') {
      return this.json(res, 200, this.tm.list({
        filter: query.filter, category: query.category, tag: query.tag,
        sort: query.sort, limit: query.limit, offset: query.offset, hashes: query.hashes
      }));
    }
    if (pathname === '/api/v2/torrents/files' && req.method === 'GET') {
      return this.json(res, 200, this.tm.files(query.hash));
    }
    if (pathname === '/api/v2/torrents/properties' && req.method === 'GET') {
      return this.json(res, 200, this.tm.properties(query.hash));
    }
    if (pathname === '/api/v2/torrents/trackers' && req.method === 'GET') {
      var t = this.tm.getTask(query.hash);
      var trackers = (t.trackers || []).map(function (u, i) {
        return { url: u, status: 2, tier: i, num_peers: -1, msg: '' };
      });
      return this.json(res, 200, trackers);
    }
    if (pathname === '/api/v2/torrents/categories' && req.method === 'GET') return this.json(res, 200, this.tm.categories());
    if (pathname === '/api/v2/sync/maindata' && req.method === 'GET') {
      return this.json(res, 200, this.tm.syncMaindata(query.rid));
    }
    if (pathname === '/api/v2/log/main' && req.method === 'GET') return this.json(res, 200, []);
    if (pathname === '/api/v2/app/networkInterfaceList' && req.method === 'GET') return this.json(res, 200, []);

    if (pathname === '/api/v2/torrents/add' && req.method === 'POST') return this.addTorrents(req, res);
    if (pathname === '/api/v2/torrents/delete' && req.method === 'POST') return this.hashAction(req, res, 'delete');
    if (pathname === '/api/v2/torrents/pause' && req.method === 'POST') return this.hashAction(req, res, 'pause');
    if (pathname === '/api/v2/torrents/resume' && req.method === 'POST') return this.hashAction(req, res, 'resume');
    if (pathname === '/api/v2/torrents/toggle' && req.method === 'POST') return this.hashAction(req, res, 'toggle');
    if (pathname === '/api/v2/torrents/recheck' && req.method === 'POST') return this.hashAction(req, res, 'recheck');
    if (pathname === '/api/v2/torrents/setCategory' && req.method === 'POST') {
      return this.readForm(req, function (err, fields) {
        if (err) return self.fail(res, 400, err.message);
        self.tm.setCategory(fields.hashes, fields.category);
        self.text(res, 'Ok.');
      });
    }
    if (pathname === '/api/v2/torrents/createCategory' && req.method === 'POST') {
      return this.readForm(req, function (err, fields) {
        if (err) return self.fail(res, 400, err.message);
        self.tm.createCategory(fields.category, fields.savePath);
        self.text(res, 'Ok.');
      });
    }
    if (pathname === '/api/v2/torrents/editCategory' && req.method === 'POST') {
      return this.readForm(req, function (err, fields) {
        if (err) return self.fail(res, 400, err.message);
        self.tm.editCategory(fields.category, fields.savePath);
        self.text(res, 'Ok.');
      });
    }
    if (pathname === '/api/v2/torrents/removeCategories' && req.method === 'POST') {
      return this.readForm(req, function (err, fields) {
        if (err) return self.fail(res, 400, err.message);
        self.tm.removeCategories(fields.categories);
        self.text(res, 'Ok.');
      });
    }
    if (pathname === '/api/v2/torrents/setForceStart' && req.method === 'POST') return this.text(res, 'Ok.');
    if (pathname === '/api/v2/torrents/filePrio' && req.method === 'POST') return this.text(res, 'Ok.');
    if (pathname === '/api/v2/torrents/setDownloadLimit' && req.method === 'POST') return this.text(res, 'Ok.');
    if (pathname === '/api/v2/torrents/setUploadLimit' && req.method === 'POST') return this.text(res, 'Ok.');

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  } catch (e) {
    log.warn('api error', pathname, util.humanError(e));
    this.fail(res, e.statusCode || 500, util.humanError(e));
  }
};

Api.prototype.preferences = function () {
  return {
    save_path: this.cfg.downloadDir,
    save_path_roots: this.cfg.savePathRoots,
    temp_path: this.cfg.dataDir + '/temp',
    temp_path_enabled: false,
    listen_port: 6881,
    max_connec: 500,
    max_connec_per_torrent: 100,
    max_uploads: 50,
    max_uploads_per_torrent: 10,
    dl_limit: (this.tm.state.limits.dl || 0) * 1024,
    up_limit: (this.tm.state.limits.up || 0) * 1024,
    alt_dl_limit: 0,
    alt_up_limit: 0,
    dht: true,
    pex: true,
    lsd: true,
    encryption: 0,
    anonymous_mode: false,
    queueing_enabled: false,
    max_active_downloads: 5,
    max_active_torrents: 10,
    max_active_uploads: 5,
    scheduler_enabled: false,
    start_paused: false,
    auto_tmm_enabled: false,
    torrent_changed_tmm_enabled: false,
    save_resume_data_interval: 60,
    alternative_webui_enabled: false,
    web_ui_api_key: this.apiKey,
    web_ui_address: this.cfg.host,
    web_ui_port: this.cfg.port,
    web_ui_username: this.cfg.username,
    web_ui_domain_list: '*',
    web_ui_upnp: false,
    use_https: false,
    bypass_local_auth: false,
    web_ui_session_timeout: Math.floor(this.cfg.sessionTtlMs / 1000),
    web_ui_max_auth_fail_count: 5,
    web_ui_ban_duration: 3600,
    web_ui_clickjacking_protection_enabled: true,
    web_ui_csrf_protection_enabled: true,
    web_ui_secure_cookie_enabled: false,
    web_ui_host_header_validation_enabled: false,
    web_ui_use_custom_http_headers_enabled: false,
    web_ui_reverse_proxy_enabled: false,
    locale: 'zh'
  };
};

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  var ab = Buffer.from(a);
  var bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

Api.prototype.authed = function (req) {
  var header = req.headers.authorization || '';

  var bearer = /^Bearer\s+(.+)$/i.exec(header);
  if (bearer) {
    if (this.apiKey && safeEqual(bearer[1].trim(), this.apiKey)) return 'key';
    return null;
  }

  var basic = /^Basic\s+(.+)$/i.exec(header);
  if (basic) {
    var decoded;
    try { decoded = Buffer.from(basic[1].trim(), 'base64').toString('utf8'); } catch (e) { decoded = ''; }
    var idx = decoded.indexOf(':');
    if (idx >= 0) {
      var user = decoded.slice(0, idx);
      var pass = decoded.slice(idx + 1);
      if (safeEqual(user, String(this.cfg.username)) && safeEqual(pass, String(this.cfg.password))) return 'basic';
    }
    return null;
  }

  var cookie = req.headers.cookie || '';
  var m = /(?:^|;\s*)SID=([^;]+)/.exec(cookie);
  if (!m) return null;
  var sess = this.sessions[m[1]];
  if (!sess) return null;
  if (sess.expires < Date.now()) {
    delete this.sessions[m[1]];
    return null;
  }
  sess.expires = Date.now() + this.cfg.sessionTtlMs;
  return 'cookie';
};

Api.prototype.login = function (req, res, fields) {
  var username = fields.username || '';
  var password = fields.password || '';
  if (String(username) !== String(this.cfg.username) || String(password) !== String(this.cfg.password)) {
    log.warn('login failed', { username: username, ip: req.socket.remoteAddress });
    return this.text(res, 'Fails.');
  }
  var sid = crypto.randomBytes(16).toString('hex');
  this.sessions[sid] = { expires: Date.now() + this.cfg.sessionTtlMs };
  var cookie = 'SID=' + sid + '; HttpOnly; Path=/; Max-Age=' + Math.floor(this.cfg.sessionTtlMs / 1000);
  res.setHeader('Set-Cookie', cookie);
  log.info('login ok', { ip: req.socket.remoteAddress });
  this.text(res, 'Ok.');
};

Api.prototype.logout = function (req, res) {
  var cookie = req.headers.cookie || '';
  var m = /(?:^|;\s*)SID=([^;]+)/.exec(cookie);
  if (m) delete this.sessions[m[1]];
  this.text(res, 'Ok.');
};

Api.prototype.hashAction = function (req, res, action) {
  var self = this;
  this.readForm(req, function (err, fields) {
    if (err) return self.fail(res, 400, err.message);
    var hashes = fields.hashes || 'all';
    try {
      if (action === 'pause') {
        self.tm.pause(hashes).then(function () { self.text(res, 'Ok.'); }, function (e) { self.fail(res, 500, e.message); });
      } else if (action === 'resume') {
        self.tm.resume(hashes).then(function () { self.text(res, 'Ok.'); }, function (e) { self.fail(res, 500, e.message); });
      } else if (action === 'delete') {
        var del = fields.deleteFiles === 'true' || fields.deleteFiles === '1';
        self.tm.remove(hashes, del).then(function () { self.text(res, 'Ok.'); }, function (e) { self.fail(res, 500, e.message); });
      } else if (action === 'recheck') {
        self.tm.resume(hashes).then(function () { self.text(res, 'Ok.'); }, function (e) { self.fail(res, 500, e.message); });
      } else if (action === 'toggle') {
        var tasks = self.tm.resolveHashes(hashes);
        var paused = tasks.every(function (t) { return t.paused; });
        var fn = paused ? self.tm.resume(hashes) : self.tm.pause(hashes);
        fn.then(function () { self.text(res, 'Ok.'); }, function (e) { self.fail(res, 500, e.message); });
      }
    } catch (e) {
      self.fail(res, 500, e.message);
    }
  });
};

Api.prototype.addTorrents = function (req, res) {
  var self = this;
  this.readBody(req, function (err, body, contentType) {
    if (err) return self.fail(res, 400, err.message);
    var fields = {};
    var files = [];
    try {
      if (/multipart\/form-data/i.test(contentType)) {
        var boundary = util.contentTypeBoundary(contentType);
        var parsed = multipart.parse(body, boundary);
        fields = parsed.fields;
        files = parsed.files.filter(function (f) { return f.field === 'torrents'; });
      } else {
        fields = querystring.parse(body.toString('utf8'));
      }
    } catch (e) {
      return self.fail(res, 400, 'bad request body');
    }
    var savePath = fields.savepath || self.cfg.downloadDir;
    var category = fields.category || '';
    var paused = fields.paused === 'true' || fields.paused === '1';
    var tags = fields.tags ? String(fields.tags).split(',').filter(Boolean) : [];
    var opts = { savePath: savePath, category: category, paused: paused, tags: tags };
    var chain = Promise.resolve();
    var added = 0;
    files.forEach(function (f) {
      chain = chain.then(function () {
        return self.tm.addTorrent(f.data, f.filename, opts).then(function () { added++; }, function (e) {
          log.warn('add torrent failed', f.filename, util.humanError(e));
        });
      });
    });
    var urls = fields.urls ? String(fields.urls).split(/\r?\n/).filter(function (s) { return s.trim(); }) : [];
    urls.forEach(function (u) {
      chain = chain.then(function () {
        return self.tm.addUrl(u.trim(), opts).then(function () { added++; }, function (e) {
          log.warn('add url failed', u, util.humanError(e));
        });
      });
    });
    chain.then(function () {
      if (!files.length && !urls.length) return self.text(res, 'Fails.');
      self.text(res, added > 0 ? 'Ok.' : 'Fails.');
    });
  });
};

Api.prototype.readBody = function (req, cb) {
  var chunks = [];
  var total = 0;
  var done = false;
  var limit = this.cfg.maxUploadBytes + 1024 * 1024;
  req.on('data', function (c) {
    if (done) return;
    total += c.length;
    if (total > limit) {
      done = true;
      cb(new Error('request body too large'));
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', function () {
    if (done) return;
    done = true;
    cb(null, Buffer.concat(chunks), req.headers['content-type'] || '');
  });
  req.on('error', function (e) {
    if (done) return;
    done = true;
    cb(e);
  });
};

Api.prototype.readForm = function (req, cb) {
  var self = this;
  this.readBody(req, function (err, body, contentType) {
    if (err) return cb(err);
    try {
      if (/multipart\/form-data/i.test(contentType)) {
        var parsed = multipart.parse(body, util.contentTypeBoundary(contentType));
        return cb(null, parsed.fields);
      }
      cb(null, querystring.parse(body.toString('utf8')));
    } catch (e) {
      cb(e);
    }
  });
};

Api.prototype.allowedDir = function (p) {
  var dir = path.resolve(p || this.cfg.downloadDir);
  if (!this.cfg.savePathRoots.some(function (root) { return util.isWithin(root, dir); })) {
    throw new Error('path not allowed: ' + dir);
  }
  return dir;
};

Api.prototype.listDirectory = function (res, p) {
  var self = this;
  var dir;
  try { dir = this.allowedDir(p); } catch (e) { return this.fail(res, 403, e.message); }
  var st;
  try { st = fs.statSync(dir); } catch (e) { return this.fail(res, 404, 'directory not found: ' + dir); }
  if (!st.isDirectory()) return this.fail(res, 400, 'not a directory: ' + dir);
  var dirs = [];
  try {
    fs.readdirSync(dir).forEach(function (name) {
      if (name === '.incomplet') return;
      var full = path.join(dir, name);
      try {
        var s = fs.lstatSync(full);
        if (s.isDirectory() && !s.isSymbolicLink()) dirs.push({ name: name, path: full });
      } catch (e) { /* skip unreadable */ }
    });
  } catch (e) { return this.fail(res, 403, 'cannot read directory: ' + dir); }
  dirs.sort(function (a, b) { return a.name.localeCompare(b.name); });
  var parent = path.dirname(dir);
  if (!self.cfg.savePathRoots.some(function (root) { return util.isWithin(root, parent); })) parent = null;
  return this.json(res, 200, { path: dir, parent: parent, dirs: dirs });
};

Api.prototype.text = function (res, body, code) {
  res.writeHead(code || 200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(body);
};

Api.prototype.json = function (res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
};

Api.prototype.fail = function (res, code, message) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Fails. ' + message);
};

module.exports = Api;
