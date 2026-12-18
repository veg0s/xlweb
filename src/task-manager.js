'use strict';

var fs = require('fs');
var path = require('path');
var http = require('http');
var https = require('https');
var urlmod = require('url');
var util = require('./util');
var log = require('./logger');

var STATE_VERSION = 1;

function parseEd2kLink(raw) {
  var link = String(raw || '').trim();
  if (!/^ed2k:\/\//i.test(link)) return null;
  var parts = link.split('|');
  if (parts.length < 6 || String(parts[1]).toLowerCase() !== 'file') return null;
  var rawName = parts[2] || '';
  var size = parseInt(parts[3], 10);
  var md4 = String(parts[4] || '').toLowerCase();
  if (!(size > 0) || !/^[0-9a-f]{32}$/.test(md4)) return null;
  var name = String(rawName).replace(/[\u0000-\u001f\u007f\/\\]/g, '_').replace(/^\.+/, '').trim();
  if (!name) name = 'ed2k-' + md4;
  if (name.length > 180) name = name.slice(0, 180);
  return { link: link, name: name, size: size, md4: md4 };
}

function TaskManager(cfg, kernel) {
  this.cfg = cfg;
  this.kernel = kernel;
  this.state = null;
  this.runtime = {};
  this.opQueue = Promise.resolve();
  this.pollTimer = null;
  this.persistTimer = null;
  this.dirty = false;
  this.startedAt = Math.floor(Date.now() / 1000);
}

TaskManager.prototype.init = function () {
  var raw = util.readJson(this.cfg.stateFile, null);
  if (!raw || raw.version !== STATE_VERSION) {
    raw = { version: STATE_VERSION, rid: 0, categories: {}, tasks: {}, limits: { dl: 0, up: 0 } };
  }
  raw.tasks = raw.tasks || {};
  raw.categories = raw.categories || {};
  raw.limits = raw.limits || { dl: 0, up: 0 };
  this.state = raw;
  this.state.rid = this.state.rid || 0;
  this.normalizeStatePaths();

  var self = this;
  return this.rebuild().then(function () {
    self.startPolling();
    log.info('task manager ready', { tasks: Object.keys(self.state.tasks).length });
  });
};

// The kernel rejects a second task that uses the same save path string (9128),
// but it accepts equivalent strings such as "/dir", "/dir/.", "/dir/./.".
// Keep the user-facing savePath canonical and give each task a unique
// kernelSavePath alias so several tasks can share one real directory.
TaskManager.prototype.normalizeStatePaths = function () {
  var self = this;
  var changed = false;
  Object.keys(this.state.tasks).sort(function (a, b) {
    return (self.state.tasks[a].addedOn || 0) - (self.state.tasks[b].addedOn || 0);
  }).forEach(function (hash) {
    var task = self.state.tasks[hash];
    if (!task || task.deleted) return;
    task.savePath = path.resolve(task.savePath || self.cfg.downloadDir);
    // Flatten the subdirectory that older builds created for colliding tasks.
    if (task.autoSubdir || self.isLegacyAutoSubdir(task)) {
      if (self.flattenTaskDir(task)) changed = true;
    }
    if (!task.kernelSavePath || path.resolve(task.kernelSavePath) !== task.savePath) {
      task.kernelSavePath = task.savePath;
      changed = true;
    }
    if (task.useStaging) {
      task.stagingPath = task.stagingPath || path.join(task.savePath, '.incomplet', task.hash);
      task.finalized = !!task.finalized;
      // Tasks finalized by older builds were hard-linked into the save path
      // while the staging copies stayed behind. Move them out and clean up
      // the staging directory on load as well, before the kernel is rebuilt.
      if (task.finalized && !task.stagingCleaned) {
        if (self.finalizeTask(task, { releaseKernel: false })) changed = true;
      }
    }
  });
  if (changed) this.markDirty();
};

TaskManager.prototype.isLegacyAutoSubdir = function (task) {
  var parent = path.dirname(task.savePath);
  if (parent === task.savePath) return false;
  var name = util.safeName(task.name || task.hash);
  var base = path.basename(task.savePath);
  var roots = this.cfg.savePathRoots || [];
  if (!roots.some(function (r) { return util.isWithin(r, parent); })) return false;
  // Older builds named the subdir after the torrent title, or after
  // "magnet-<hash8>" when a magnet's metadata was not ready yet.
  return base === name || /^magnet-[0-9a-f]{8}$/.test(base);
};

// Move a task's payload from "<base>/<name>" back into "<base>". Returns true
// only when every entry moved; on a name collision the old subdir is kept.
TaskManager.prototype.flattenTaskDir = function (task) {
  var sub = task.savePath;
  var parent = path.dirname(sub);
  var roots = this.cfg.savePathRoots || [];
  if (!roots.some(function (r) { return util.isWithin(r, parent); })) return false;
  var names;
  try { names = fs.readdirSync(sub); } catch (e) { return false; }
  for (var i = 0; i < names.length; i++) {
    if (fs.existsSync(path.join(parent, names[i]))) {
      log.warn('flatten skipped, target exists', { sub: sub, name: names[i] });
      return false;
    }
  }
  try {
    names.forEach(function (name) { fs.renameSync(path.join(sub, name), path.join(parent, name)); });
    fs.rmdirSync(sub);
  } catch (e) {
    log.warn('flatten failed', { sub: sub, error: util.humanError(e) });
    return false;
  }
  task.savePath = parent;
  task.autoSubdir = false;
  task.kernelSavePath = parent;
  log.info('flattened auto subdir', { hash: task.hash, from: sub, to: parent });
  return true;
};

TaskManager.prototype.enqueue = function (fn) {
  var self = this;
  var run = this.opQueue.then(function () { return fn(); });
  this.opQueue = run.catch(function (e) {
    log.warn('operation failed', util.humanError(e));
  });
  return run;
};

TaskManager.prototype.markDirty = function () {
  this.dirty = true;
};

TaskManager.prototype.persist = function () {
  this.dirty = false;
  try {
    util.atomicWriteJson(this.cfg.stateFile, this.state);
  } catch (e) {
    log.error('persist state failed', util.humanError(e));
  }
};

TaskManager.prototype.nextRid = function () {
  this.state.rid = (this.state.rid || 0) + 1;
  this.markDirty();
  return this.state.rid;
};

TaskManager.prototype.rebuild = function () {
  var self = this;
  var hashes = Object.keys(this.state.tasks);
  var chain = Promise.resolve();
  hashes.forEach(function (hash) {
    chain = chain.then(function () {
      return self.rebuildOne(self.state.tasks[hash]);
    }).catch(function (e) {
      var t = self.state.tasks[hash];
      if (t) t.error = util.humanError(e);
      log.warn('rebuild task failed', hash, util.humanError(e));
    });
  });
  return chain.then(function () { self.persist(); });
};

TaskManager.prototype.rebuildOne = function (task) {
  var self = this;
  if (!task || task.deleted) return Promise.resolve();
  if (task.finalized && task.stagingCleaned) {
    // Completed payload lives in savePath and the staging copy is gone. Do
    // not recreate a kernel task at the removed staging path (that would
    // download everything again).
    task.virtualId = 0;
    task.btAttached = true;
    task.metaReady = true;
    task.error = '';
    return Promise.resolve(0);
  }
  if (task.kind === 'ed2k') {
    return self.ensureEd2kTask(task, !task.paused);
  }
  if (task.kind === 'magnet') {
    var torrentPath = this.ensureMetaTorrent(task);
    if (torrentPath) {
      return self.applyMeta(task, torrentPath, false).then(function () {
        return self.ensureTorrentTask(task, !task.paused);
      });
    }
    return self.ensureMagnetTask(task, !task.paused);
  }
  return self.ensureTorrentTask(task, !task.paused);
};

TaskManager.prototype.ensureMetaTorrent = function (task) {
  var dest = path.join(this.cfg.torrentDir, task.hash + '.torrent');
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return dest;
  if (task.metaFile && fs.existsSync(task.metaFile) && fs.statSync(task.metaFile).size > 0) {
    try {
      fs.writeFileSync(dest, fs.readFileSync(task.metaFile));
      return dest;
    } catch (e) {
      log.warn('copy meta torrent failed', task.hash, util.humanError(e));
    }
  }
  return null;
};

TaskManager.prototype.applyMeta = function (task, torrentPath, start) {
  var self = this;
  return this.kernel.parserBtFileInfo(torrentPath).then(function (info) {
    task.torrentFile = torrentPath;
    task.infoId = info.infoId || task.hash;
    task.name = task.name || info.title;
    task.totalSize = info.totalSize;
    task.files = info.files;
    if (info.trackerUrls && info.trackerUrls.length) task.trackers = info.trackerUrls;
    task.metaReady = true;
    self.markDirty();
    return info;
  });
};

TaskManager.prototype.ensureTorrentTask = function (task, start) {
  var self = this;
  if (task.finalized && task.stagingCleaned) {
    task.virtualId = 0;
    task.btAttached = true;
    task.metaReady = true;
    task.error = '';
    return Promise.resolve(0);
  }
  var parse = task.torrentFile && fs.existsSync(task.torrentFile)
    ? this.kernel.parserBtFileInfo(task.torrentFile)
    : Promise.reject(new Error('torrent file missing: ' + task.torrentFile));
  return parse.then(function (info) {
    task.totalSize = info.totalSize;
    task.files = info.files;
    task.name = task.name || info.title;
    if (info.trackerUrls && info.trackerUrls.length) task.trackers = info.trackerUrls;
    task.infoId = info.infoId || task.hash;
    var indexes = info.files.map(function (f) { return f.realIndex; });
    var id = self.createBtTaskFor(task, indexes);
    task.virtualId = id;
    task.btAttached = true;
    task.metaReady = true;
    task.error = '';
    log.info('bt task created', { hash: task.hash, id: id, files: indexes.length, start: start, kernelSavePath: task.kernelSavePath });
    if (start && !task.paused) {
      var rc = self.kernel.startTask(id);
      if (rc !== 0) log.warn('startTask returned', rc, task.hash);
    }
    self.markDirty();
    return id;
  });
};

TaskManager.prototype.ensureMagnetTask = function (task, start) {
  var self = this;
  if (!task.metaAdded) task.metaAdded = Date.now();
  var id = this.kernel.createMagnetTask(task.magnet, task.metaFile);
  if (!id || id <= 0) return Promise.reject(new Error('createMagnetTask returned ' + id));
  task.virtualId = id;
  task.btAttached = false;
  task.error = '';
  log.info('magnet task created', { hash: task.hash, id: id, start: start });
  if (start && !task.paused) {
    var rc = this.kernel.startTask(id);
    if (rc !== 0) log.warn('startTask(magnet) returned', rc, task.hash);
  }
  this.markDirty();
  return Promise.resolve(id);
};

TaskManager.prototype.ensureEd2kTask = function (task, start) {
  var self = this;
  if (task.finalized && task.stagingCleaned) {
    task.virtualId = 0;
    task.btAttached = true;
    task.metaReady = true;
    task.error = '';
    return Promise.resolve(0);
  }
  var stage = task.stagingPath || path.join(task.savePath, '.incomplet', task.hash);
  task.stagingPath = stage;
  if (!util.isWithin(task.savePath, stage) || path.basename(path.dirname(stage)) !== '.incomplet') {
    return Promise.reject(new Error('invalid staging path: ' + stage));
  }
  if (!task.ed2kLink || !task.files || !task.files.length) {
    return Promise.reject(new Error('ed2k task metadata missing'));
  }
  util.ensureDir(stage);
  var id = 0;
  try {
    id = this.kernel.createEmuleTask(task.ed2kLink, stage, task.files[0].path);
  } catch (e) {
    return Promise.reject(new Error('createEmuleTask failed: ' + util.humanError(e)));
  }
  if (!id || id <= 0) return Promise.reject(new Error('createEmuleTask returned ' + id));
  task.virtualId = id;
  task.btAttached = true;
  task.metaReady = true;
  task.error = '';
  task.kernelSavePath = stage;
  log.info('ed2k task created', { hash: task.hash, id: id, start: start, kernelSavePath: stage });
  if (start && !task.paused) {
    var rc = this.kernel.startTask(id);
    if (rc !== 0) log.warn('startTask(ed2k) returned', rc, task.hash);
  }
  this.markDirty();
  return Promise.resolve(id);
};

TaskManager.prototype.normalizeSavePath = function (p) {
  var save = p ? path.resolve(p) : this.cfg.downloadDir;
  var ok = this.cfg.savePathRoots.some(function (root) { return util.isWithin(root, save); });
  if (!ok) throw new Error('save path not allowed: ' + save);
  return save;
};

function kernelAlias(base, n) {
  var out = base;
  for (var i = 0; i < n; i++) out += '/.';
  return out;
}

TaskManager.prototype.usedKernelPaths = function (excludeHash) {
  var used = {};
  var self = this;
  Object.keys(this.state.tasks).forEach(function (h) {
    if (h === excludeHash) return;
    var t = self.state.tasks[h];
    if (!t || t.deleted) return;
    used[t.kernelSavePath || t.savePath] = true;
  });
  return used;
};

TaskManager.prototype.savePathCandidates = function (base, excludeHash) {
  var used = this.usedKernelPaths(excludeHash);
  var out = [];
  for (var n = 0; n < 64; n++) {
    var candidate = kernelAlias(base, n);
    if (!used[candidate]) out.push(candidate);
  }
  return out;
};

// Create the BT task, falling back to the next path alias if the kernel
// rejects this one (normally because a stale task still owns the path).
TaskManager.prototype.createBtTaskFor = function (task, indexes) {
  if (task.useStaging) {
    var stage = task.stagingPath || path.join(task.savePath, '.incomplet', task.hash);
    task.stagingPath = stage;
    if (!util.isWithin(task.savePath, stage) || path.basename(path.dirname(stage)) !== '.incomplet') {
      throw new Error('invalid staging path: ' + stage);
    }
    util.ensureDir(stage);
    var sid = 0;
    var serr = '';
    try {
      sid = this.kernel.createBtTask(task.torrentFile, stage, indexes);
    } catch (e) {
      serr = util.humanError(e);
    }
    if (sid > 0) {
      task.kernelSavePath = stage;
      return sid;
    }
    throw new Error('createBtTask failed for staging ' + stage + ' (' + (serr || 'kernel rejected') + ')');
  }
  var candidates = this.savePathCandidates(task.savePath, task.hash);
  var lastError = '';
  for (var i = 0; i < candidates.length; i++) {
    var id = 0;
    try {
      id = this.kernel.createBtTask(task.torrentFile, candidates[i], indexes);
    } catch (e) {
      lastError = util.humanError(e);
    }
    if (id > 0) {
      task.kernelSavePath = candidates[i];
      return id;
    }
  }
  throw new Error('createBtTask failed for ' + task.savePath + ' (' + (lastError || 'kernel rejected all path aliases') + ')');
};

TaskManager.prototype.addTorrent = function (buf, filename, opts) {
  var self = this;
  opts = opts || {};
  return this.enqueue(function () {
    var tmp = path.join(self.cfg.dataDir, 'upload-' + util.randomHex(8) + '.torrent');
    fs.writeFileSync(tmp, buf);
    return self.kernel.parserBtFileInfo(tmp).then(function (info) {
      var hash = String(info.infoId || '').toLowerCase();
      if (!/^[0-9a-f]{40}$/.test(hash)) throw new Error('invalid torrent infohash');
      if (self.state.tasks[hash]) {
        try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
        return self.state.tasks[hash];
      }
      var dest = path.join(self.cfg.torrentDir, hash + '.torrent');
      fs.writeFileSync(dest, fs.readFileSync(tmp));
      try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
      var task = self.newTask(hash, 'torrent', opts);
      task.name = info.title || filename || hash;
      task.savePath = self.normalizeSavePath(opts.savePath);
      task.torrentFile = dest;
      task.totalSize = info.totalSize;
      task.files = info.files;
      if (info.trackerUrls && info.trackerUrls.length) task.trackers = info.trackerUrls;
      task.metaReady = true;
      self.state.tasks[hash] = task;
      self.nextRid();
      return self.ensureTorrentTask(task, !task.paused).then(function () {
        self.persist();
        return task;
      });
    }).catch(function (e) {
      try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
      throw e;
    });
  });
};

TaskManager.prototype.addMagnet = function (magnet, opts) {
  var self = this;
  opts = opts || {};
  return this.enqueue(function () {
    var hash = util.parseMagnetHash(magnet);
    if (!hash) throw new Error('cannot parse magnet infohash');
    if (self.state.tasks[hash]) return self.state.tasks[hash];
    var task = self.newTask(hash, 'magnet', opts);
    task.magnet = magnet;
    task.trackers = util.magnetTrackers(magnet);
    task.name = opts.name || hash;
    task.metaFile = path.join(self.cfg.metaDir, hash + '.torrent');
    self.state.tasks[hash] = task;
    self.nextRid();
    return self.ensureMagnetTask(task, !task.paused).then(function () {
      self.persist();
      return task;
    });
  });
};

TaskManager.prototype.addEd2k = function (rawLink, opts) {
  var self = this;
  opts = opts || {};
  return this.enqueue(function () {
    var info = parseEd2kLink(rawLink);
    if (!info) throw new Error('cannot parse ed2k link');
    var hash = util.sha1hex('ed2k:' + info.link);
    if (self.state.tasks[hash]) return self.state.tasks[hash];
    var task = self.newTask(hash, 'ed2k', opts);
    task.ed2kLink = info.link;
    task.name = opts.name || info.name;
    task.totalSize = info.size;
    task.files = [{
      realIndex: 0, fileIndex: 0, size: info.size, offset: 0,
      name: info.name, path: info.name, selected: true
    }];
    task.metaReady = true;
    self.state.tasks[hash] = task;
    self.nextRid();
    return self.ensureEd2kTask(task, !task.paused).then(function () {
      self.persist();
      return task;
    });
  });
};

TaskManager.prototype.addUrl = function (rawUrl, opts) {
  var self = this;
  var u = String(rawUrl || '').trim();
  if (!u) return Promise.reject(new Error('empty url'));
  if (util.isMagnet(u)) return this.addMagnet(u, opts);
  if (/^ed2k:\/\//i.test(u)) return this.addEd2k(u, opts);
  if (/^https?:\/\//i.test(u)) {
    return self.fetchUrl(u).then(function (buf) {
      if (buf.length < 10 || buf[0] !== 0x64) throw new Error('not a torrent file');
      return self.addTorrent(buf, path.basename(urlmod.parse(u).pathname || 'download.torrent'), opts);
    });
  }
  return Promise.reject(new Error('unsupported url: ' + u));
};

TaskManager.prototype.fetchUrl = function (u, redirects) {
  var self = this;
  redirects = redirects || 0;
  return new Promise(function (resolve, reject) {
    var mod = /^https:/i.test(u) ? https : http;
    var opts = urlmod.parse(u);
    opts.timeout = 30000;
    var req = mod.get(opts, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
        res.resume();
        var next = urlmod.resolve(u, res.headers.location);
        return self.fetchUrl(next, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('http ' + res.statusCode));
      }
      var chunks = [];
      var total = 0;
      res.on('data', function (c) {
        total += c.length;
        if (total > self.cfg.maxUploadBytes) {
          req.abort();
          return reject(new Error('remote torrent too large'));
        }
        chunks.push(c);
      });
      res.on('end', function () { resolve(Buffer.concat(chunks)); });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', function () {
      req.abort();
      reject(new Error('download timeout'));
    });
  });
};

TaskManager.prototype.newTask = function (hash, kind, opts) {
  var savePath = this.normalizeSavePath(opts.savePath);
  var now = Math.floor(Date.now() / 1000);
  return {
    hash: hash,
    kind: kind,
    name: opts.name || '',
    savePath: savePath,
    kernelSavePath: savePath,
    stagingPath: path.join(savePath, '.incomplet', hash),
    useStaging: true,
    finalized: false,
    autoSubdir: false,
    category: opts.category || '',
    tags: opts.tags || [],
    paused: !!opts.paused,
    addedOn: now,
    completionOn: 0,
    virtualId: 0,
    btAttached: false,
    metaReady: false,
    metaAdded: 0,
    totalSize: 0,
    files: [],
    trackers: [],
    torrentFile: '',
    magnet: '',
    ed2kLink: '',
    metaFile: '',
    error: '',
    gen: 0
  };
};

TaskManager.prototype.getTask = function (hash) {
  var t = this.state.tasks[String(hash || '').toLowerCase()];
  if (!t) {
    var err = new Error('task not found: ' + hash);
    err.statusCode = 404;
    throw err;
  }
  return t;
};

TaskManager.prototype.pause = function (hashes) {
  var self = this;
  var list = this.resolveHashes(hashes);
  return this.enqueue(function () {
    var chain = Promise.resolve();
    list.forEach(function (task) {
      chain = chain.then(function () {
        if (task.paused) return;
        task.gen++;
        if (task.virtualId > 0) {
          try { self.kernel.stopTask(task.virtualId); } catch (e) { log.warn('stopTask', e.message); }
        }
        task.paused = true;
        self.nextRid();
      });
    });
    return chain.then(function () { self.persist(); });
  });
};

TaskManager.prototype.resume = function (hashes) {
  var self = this;
  var list = this.resolveHashes(hashes);
  return this.enqueue(function () {
    var chain = Promise.resolve();
    list.forEach(function (task) {
      chain = chain.then(function () {
        if (task.finalized && task.stagingCleaned) {
          // A completed task whose files were moved to savePath has no kernel
          // task to resume; just clear the paused flag.
          if (task.paused) {
            task.paused = false;
            self.nextRid();
          }
          return;
        }
        if (!task.paused && !task.error && task.virtualId > 0) return;
        task.gen++;
        var oldId = task.virtualId;
        if (oldId > 0) {
          try { self.kernel.deleteTask(oldId); } catch (e) { log.warn('deleteTask', e.message); }
        }
        task.paused = false;
        task.virtualId = 0;
        task.btAttached = false;
        var p;
        if (task.kind === 'ed2k') {
          p = self.ensureEd2kTask(task, true);
          return p.then(function () { self.nextRid(); });
        }
        var torrentPath = task.kind === 'magnet' ? self.ensureMetaTorrent(task) : task.torrentFile;
        if (task.kind === 'magnet' && !torrentPath) {
          p = self.ensureMagnetTask(task, true);
        } else {
          if (torrentPath) task.torrentFile = torrentPath;
          p = self.ensureTorrentTask(task, true);
        }
        return p.then(function () {
          self.nextRid();
        });
      });
    });
    return chain.then(function () { self.persist(); });
  });
};

TaskManager.prototype.remove = function (hashes, deleteFiles) {
  var self = this;
  var list = this.resolveHashes(hashes);
  return this.enqueue(function () {
    var chain = Promise.resolve();
    list.forEach(function (task) {
      chain = chain.then(function () {
        task.gen++;
        if (task.virtualId > 0) {
          try { self.kernel.stopTask(task.virtualId); } catch (e) { /* ignore */ }
          try { self.kernel.deleteTask(task.virtualId); } catch (e) { /* ignore */ }
        }
        if (deleteFiles) self.deleteTaskFiles(task);
        delete self.state.tasks[task.hash];
        self.nextRid();
      });
    });
    return chain.then(function () { self.persist(); });
  });
};

TaskManager.prototype.pathUsedByOther = function (task, target) {
  var self = this;
  var base = path.resolve(task.savePath);
  return Object.keys(this.state.tasks).some(function (h) {
    var other = self.state.tasks[h];
    if (!other || other === task || other.deleted) return false;
    if (path.resolve(other.savePath) !== base) return false;
    var files = other.files || [];
    for (var i = 0; i < files.length; i++) {
      var fp = path.resolve(path.join(other.savePath, files[i].path || files[i].name));
      if (fp === path.resolve(target) || util.isWithin(target, fp)) return true;
    }
    if (!files.length) {
      var fallback = path.resolve(path.join(other.savePath, other.name || other.hash));
      if (fallback === path.resolve(target)) return true;
    }
    return false;
  });
};

TaskManager.prototype.deleteTaskFiles = function (task) {
  var self = this;
  var targets = [];
  if (task.files && task.files.length) {
    task.files.forEach(function (f) {
      targets.push(path.join(task.savePath, f.path || f.name));
    });
  } else {
    targets.push(path.join(task.savePath, task.name || task.hash));
  }
  targets.forEach(function (p) {
    if (!util.isWithin(task.savePath, p)) return;
    if (!self.cfg.savePathRoots.some(function (r) { return util.isWithin(r, p); })) return;
    if (self.pathUsedByOther(task, p)) {
      log.warn('skip delete, file shared with another task', { hash: task.hash, path: p });
      return;
    }
    try {
      if (fs.existsSync(p)) {
        var st = fs.statSync(p);
        if (st.isDirectory()) rmrf(p);
        else fs.unlinkSync(p);
      }
    } catch (e) {
      log.warn('delete file failed', p, util.humanError(e));
    }
  });
  if (task.useStaging && task.stagingPath && util.isWithin(task.savePath, task.stagingPath) &&
      path.basename(path.dirname(task.stagingPath)) === '.incomplet') {
    try { rmrf(task.stagingPath); } catch (e) { log.warn('delete staging failed', util.humanError(e)); }
    removeEmptyStagingRoot(task.stagingPath);
  }
};

function rmrf(p) {
  var st;
  try { st = fs.statSync(p); } catch (e) { return; }
  if (!st.isDirectory()) {
    try { fs.unlinkSync(p); } catch (e) { /* ignore */ }
    return;
  }
  fs.readdirSync(p).forEach(function (name) { rmrf(path.join(p, name)); });
  try { fs.rmdirSync(p); } catch (e) { /* ignore */ }
}

function removeEmptyStagingRoot(stagingPath) {
  if (!stagingPath) return;
  var parent = path.dirname(stagingPath);
  if (path.basename(parent) !== '.incomplet') return;
  try {
    if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
  } catch (e) { /* ignore */ }
}

TaskManager.prototype.resolveHashes = function (hashes) {
  var self = this;
  var list = [];
  var parts = String(hashes || 'all').toLowerCase().split(/[|,]/);
  if (parts.indexOf('all') >= 0) {
    Object.keys(this.state.tasks).forEach(function (h) { list.push(self.state.tasks[h]); });
    return list;
  }
  parts.forEach(function (h) {
    if (!h) return;
    var t = self.state.tasks[h];
    if (t) list.push(t);
  });
  return list;
};

TaskManager.prototype.setSpeedLimit = function (downKb, upKb) {
  this.state.limits.dl = Math.max(0, parseInt(downKb, 10) || 0);
  this.state.limits.up = Math.max(0, parseInt(upKb, 10) || 0);
  try { this.kernel.setSpeedLimit(this.state.limits.dl, this.state.limits.up); } catch (e) {
    log.warn('setSpeedLimit failed', util.humanError(e));
  }
  this.nextRid();
  this.persist();
};

TaskManager.prototype.startPolling = function () {
  var self = this;
  if (this.pollTimer) return;
  this.pollTimer = setInterval(function () { self.pollOnce(); }, this.cfg.pollIntervalMs);
  this.persistTimer = setInterval(function () {
    if (self.dirty) self.persist();
  }, 5000);
};

TaskManager.prototype.pollOnce = function () {
  var self = this;
  var now = Date.now();
  Object.keys(this.state.tasks).forEach(function (hash) {
    var task = self.state.tasks[hash];
    if (!task || !task.virtualId) return;
    var gen = task.gen;
    self.kernel.queryTaskInfo(task.virtualId).then(function (snap) {
      if (task.gen !== gen || !self.state.tasks[hash]) return;
      self.applySnapshot(task, snap, now);
    }).catch(function (e) {
      if (task.gen !== gen) return;
      log.debug('query task failed', hash, util.humanError(e));
    });
  });
};

TaskManager.prototype.applySnapshot = function (task, snap, now) {
  var rt = this.runtime[task.hash] || (this.runtime[task.hash] = {
    lastBytes: 0, lastTs: now, dlSpeed: 0, upSpeed: 0
  });
  var bytes = Number(snap.downloadSize || 0);
  var prevBytes = Number(task.downloadSize || 0);
  var snapStatus = Number(snap.taskStatus || 0);
  if (bytes === 0 && prevBytes > 0 && (task.paused || snapStatus === 5)) bytes = prevBytes;
  var dt = Math.max(0.2, (now - rt.lastTs) / 1000);
  var speed = Math.max(0, Math.round((bytes - rt.lastBytes) / dt));
  if (snap.taskStatus !== 3) speed = 0;
  rt.dlSpeed = speed;
  rt.upspeed = 0;
  rt.lastBytes = bytes;
  rt.lastTs = now;

  task.taskStatus = Number(snap.taskStatus || 0);
  task.fileSize = Number(snap.fileSize || task.totalSize || 0);
  task.downloadSize = bytes;
  task.taskError = Number(snap.taskError || 0);
  task.receivedSize = Number(snap.receivedSize || 0);
  task.totalAvailablePeer = Number(snap.totalAvailablePeer || 0);
  if (snap.channelInfo) task.channelInfo = snap.channelInfo;
  if (task.fileSize > 0) task.totalSize = task.fileSize;

  if (task.taskStatus === 7) {
    if (!task.completionOn) task.completionOn = Math.floor(now / 1000);
    task.error = '';
  } else if (task.taskStatus === 3) {
    task.completionOn = 0;
  }

  if (task.kind === 'magnet' && !task.btAttached) {
    if (task.taskStatus === 7) {
      this.attachMeta(task);
    } else if (task.metaAdded && now - task.metaAdded > this.cfg.magnetTimeoutMs) {
      task.error = 'magnet metadata timeout';
    }
  }
  if (task.useStaging && task.btAttached && !(task.finalized && task.stagingCleaned)) this.maybeFinalize(task);
  this.markDirty();
};

TaskManager.prototype.maybeFinalize = function (task) {
  var size = Number(task.fileSize || task.totalSize || 0);
  var done = Number(task.downloadSize || 0);
  if (Number(task.taskStatus) !== 7) return;
  if (!(size > 0) || done < size) return;
  if (!task.files || !task.files.length) return;
  this.finalizeTask(task);
};

// Move completed files from the hidden staging directory into the visible
// save path with rename(2). Both directories are on the same filesystem, so
// every file appears atomically and no data is copied. The kernel task that
// pointed at the old staging path is released afterwards; completed tasks are
// restored from state on restart without being downloaded again.
TaskManager.prototype.finalizeTask = function (task, opts) {
  opts = opts || {};
  var stage = task.stagingPath;
  if (!stage || !util.isWithin(task.savePath, stage)) return false;
  if (path.basename(path.dirname(stage)) !== '.incomplet') return false;
  if (!task.files || !task.files.length) return false;
  var self = this;
  var moves = [];
  var pending = [];
  var conflicts = [];
  task.files.forEach(function (f) {
    var rel = f.path || f.name;
    if (!rel) return;
    var src = path.resolve(stage, rel);
    var dst = path.resolve(task.savePath, rel);
    if (!util.isWithin(stage, src) || !util.isWithin(task.savePath, dst)) return;
    var sst;
    try { sst = fs.statSync(src); } catch (e) { pending.push(rel); return; }
    if (!sst.isFile()) return;
    var dstSt = null;
    try { dstSt = fs.statSync(dst); } catch (e) { /* absent */ }
    if (dstSt) {
      // Already hard-linked by an older finalize (or this move already
      // happened): just remove the staging entry below.
      if (dstSt.isFile() && dstSt.dev === sst.dev && dstSt.ino === sst.ino) {
        moves.push({ rel: rel, existing: true });
        return;
      }
      conflicts.push(rel);
      return;
    }
    moves.push({ rel: rel, existing: false });
  });
  if (pending.length || conflicts.length) {
    log.warn('task finalize incomplete', { hash: task.hash, pending: pending.length, conflicts: conflicts.length });
    return false;
  }

  var moved = [];
  try {
    moves.forEach(function (m) {
      var src = path.join(stage, m.rel);
      var dst = path.join(task.savePath, m.rel);
      if (m.existing) {
        fs.unlinkSync(src);
      } else {
        util.ensureDir(path.dirname(dst));
        fs.renameSync(src, dst);
      }
      moved.push(m);
    });
  } catch (e) {
    // Best effort rollback: put already moved files back under staging.
    moved.forEach(function (m) {
      var src = path.join(stage, m.rel);
      var dst = path.join(task.savePath, m.rel);
      try {
        if (m.existing) {
          util.ensureDir(path.dirname(src));
          fs.linkSync(dst, src);
        } else {
          fs.renameSync(dst, src);
        }
      } catch (rollbackError) {
        log.warn('finalize rollback failed', { hash: task.hash, path: dst, error: util.humanError(rollbackError) });
      }
    });
    log.warn('task finalize move failed', { hash: task.hash, error: util.humanError(e) });
    return false;
  }

  // The payload entries are moved; remove kernel sidecars and now-empty
  // staging directories. A residual hidden sidecar must not block the task
  // from being marked complete (otherwise every poll would retry forever).
  // Record it in state for diagnostics and still release the kernel task.
  try { rmrf(stage); } catch (e) { log.warn('remove staging failed', task.hash, util.humanError(e)); }
  removeEmptyStagingRoot(stage);
  var residual = fs.existsSync(stage);
  if (residual) log.warn('staging directory not empty after finalize', { hash: task.hash, stage: stage });

  var oldId = task.virtualId;
  task.virtualId = 0;
  task.gen++;
  task.finalized = true;
  if (!task.finalizedOn) task.finalizedOn = Math.floor(Date.now() / 1000);
  task.stagingCleaned = true;
  task.stagingResidual = residual;
  task.kernelSavePath = task.savePath;
  task.btAttached = true;
  task.error = '';
  if (opts.releaseKernel !== false && oldId > 0) {
    try { self.kernel.stopTask(oldId); } catch (e) { /* ignore */ }
    try { self.kernel.deleteTask(oldId); } catch (e) { /* ignore */ }
  }
  log.info('task finalized', { hash: task.hash, files: task.files.length, savePath: task.savePath });
  return true;
};

TaskManager.prototype.attachMeta = function (task) {
  var self = this;
  if (task.attaching || task.btAttached) return;
  task.attaching = true;
  var meta = task.metaFile;
  if (!meta || !fs.existsSync(meta) || fs.statSync(meta).size === 0) {
    task.attaching = false;
    return;
  }
  var dest = path.join(this.cfg.torrentDir, task.hash + '.torrent');
  try {
    fs.writeFileSync(dest, fs.readFileSync(meta));
  } catch (e) {
    log.warn('copy meta failed', task.hash, util.humanError(e));
    task.attaching = false;
    return;
  }
  var oldId = task.virtualId;
  task.virtualId = 0;
  this.kernel.parserBtFileInfo(dest).then(function (info) {
    task.torrentFile = dest;
    task.name = info.title || task.name;
    task.totalSize = info.totalSize;
    task.files = info.files;
    if (info.trackerUrls && info.trackerUrls.length) task.trackers = info.trackerUrls;
    task.infoId = info.infoId || task.hash;
    var indexes = info.files.map(function (f) { return f.realIndex; });
    var id = self.createBtTaskFor(task, indexes);
    task.virtualId = id;
    task.btAttached = true;
    task.attaching = false;
    task.metaReady = true;
    if (!task.paused) self.kernel.startTask(id);
    if (oldId > 0) {
      try { self.kernel.deleteTask(oldId); } catch (e) { /* ignore */ }
    }
    log.info('magnet metadata attached', { hash: task.hash, id: id, size: task.totalSize });
    self.nextRid();
    self.persist();
  }).catch(function (e) {
    task.attaching = false;
    task.error = util.humanError(e);
    log.warn('attach meta failed', task.hash, util.humanError(e));
  });
};

TaskManager.prototype.toQb = function (task) {
  var rt = this.runtime[task.hash] || { dlSpeed: 0, upSpeed: 0 };
  var size = Number(task.fileSize || task.totalSize || 0);
  var downloaded = Number(task.downloadSize || 0);
  if (downloaded > size) downloaded = size;
  var progress = size > 0 ? downloaded / size : 0;
  if (progress > 1) progress = 1;
  var now = Math.floor(Date.now() / 1000);
  var state = 'unknown';
  var paused = !!task.paused;
  if (task.error) {
    state = 'error';
  } else if (task.kind === 'magnet' && !task.btAttached) {
    state = paused ? 'pausedDL' : 'metaDL';
  } else if (paused) {
    state = progress >= 1 ? 'pausedUP' : 'pausedDL';
  } else if (task.taskStatus === 7 || progress >= 1) {
    state = 'uploading';
  } else if (task.taskStatus === 3) {
    state = rt.dlSpeed > 0 ? 'downloading' : 'stalledDL';
  } else if (task.taskStatus === 5) {
    state = 'pausedDL';
  } else {
    state = 'queuedDL';
  }
  var contentPath;
  if (task.files && task.files.length === 1) {
    contentPath = path.join(task.savePath, task.files[0].path || task.files[0].name);
  } else {
    contentPath = path.join(task.savePath, task.name || task.hash);
  }
  return {
    hash: task.hash,
    name: task.name || task.hash,
    size: size,
    progress: Number(progress.toFixed(6)),
    dlspeed: state === 'downloading' ? rt.dlSpeed : 0,
    upspeed: 0,
    priority: 0,
    num_seeds: 0,
    num_complete: 0,
    num_leechs: 0,
    num_incomplete: 0,
    ratio: 0,
    eta: state === 'downloading' && rt.dlSpeed > 0 ? Math.round((size - downloaded) / rt.dlSpeed) : 8640000,
    state: state,
    seq_dl: false,
    f_l_piece_prio: false,
    category: task.category || '',
    tags: (task.tags || []).join(','),
    super_seeding: false,
    force_start: false,
    save_path: task.savePath,
    download_path: '',
    content_path: contentPath,
    added_on: task.addedOn || 0,
    completion_on: task.completionOn || -1,
    tracker: (task.trackers && task.trackers[0]) || '',
    dl_limit: 0,
    up_limit: 0,
    downloaded: downloaded,
    uploaded: 0,
    downloaded_session: downloaded,
    uploaded_session: 0,
    amount_left: Math.max(0, size - downloaded),
    time_active: Math.max(0, now - (task.addedOn || now)),
    seeding_time: task.completionOn ? Math.max(0, now - task.completionOn) : 0,
    last_activity: now,
    auto_tmm: false,
    availability: task.taskStatus === 7 ? 1 : -1,
    magnet_uri: task.magnet || '',
    infohash_v1: task.hash,
    infohash_v2: ''
  };
};

TaskManager.prototype.list = function (opts) {
  opts = opts || {};
  var self = this;
  var hashes = opts.hashes && opts.hashes !== 'all' ? String(opts.hashes).toLowerCase().split('|') : null;
  var items = [];
  Object.keys(this.state.tasks).forEach(function (h) {
    if (hashes && hashes.indexOf(h) < 0) return;
    items.push(self.toQb(self.state.tasks[h]));
  });
  if (opts.filter) {
    items = items.filter(function (t) {
      if (opts.filter === 'downloading') return t.state === 'downloading' || t.state === 'metaDL';
      if (opts.filter === 'completed') return t.progress >= 1;
      if (opts.filter === 'paused') return t.state === 'pausedDL' || t.state === 'pausedUP';
      if (opts.filter === 'active') return t.state === 'downloading' || t.state === 'metaDL';
      if (opts.filter === 'inactive') return t.state !== 'downloading' && t.state !== 'metaDL';
      return true;
    });
  }
  if (opts.category) items = items.filter(function (t) { return t.category === opts.category; });
  if (opts.tag) items = items.filter(function (t) { return t.tags.split(',').indexOf(opts.tag) >= 0; });
  if (opts.sort) {
    var desc = opts.sort.charAt(0) === '!';
    var key = desc ? opts.sort.slice(1) : opts.sort;
    items.sort(function (a, b) {
      var av = a[key], bv = b[key];
      if (typeof av === 'string') return av.localeCompare(bv) * (desc ? -1 : 1);
      return ((av > bv) - (av < bv)) * (desc ? -1 : 1);
    });
  }
  var offset = parseInt(opts.offset, 10) || 0;
  var limit = parseInt(opts.limit, 10) || 0;
  if (offset > 0) items = items.slice(offset);
  if (limit > 0) items = items.slice(0, limit);
  return items;
};

TaskManager.prototype.files = function (hash) {
  var task = this.getTask(hash);
  var total = Number(task.fileSize || task.totalSize || 0);
  var downloaded = Number(task.downloadSize || 0);
  var progress = total > 0 ? Math.min(1, downloaded / total) : 0;
  return (task.files || []).map(function (f, i) {
    return {
      index: i,
      name: f.path || f.name,
      size: f.size,
      progress: progress,
      priority: 1,
      is_seed: progress >= 1,
      piece_range: [0, 0],
      availability: progress >= 1 ? 1 : -1
    };
  });
};

TaskManager.prototype.properties = function (hash) {
  var task = this.getTask(hash);
  var size = Number(task.fileSize || task.totalSize || 0);
  var downloaded = Number(task.downloadSize || 0);
  var rt = this.runtime[task.hash] || { dlSpeed: 0 };
  var now = Math.floor(Date.now() / 1000);
  return {
    save_path: task.savePath,
    creation_date: task.addedOn || 0,
    piece_size: 0,
    comment: '',
    total_wasted: 0,
    total_uploaded: 0,
    total_downloaded: downloaded,
    up_limit: 0,
    dl_limit: 0,
    time_elapsed: Math.max(0, now - (task.addedOn || now)),
    seeding_time: task.completionOn ? Math.max(0, now - task.completionOn) : 0,
    nb_connections: task.totalAvailablePeer || 0,
    share_ratio: 0,
    addition_date: task.addedOn || 0,
    completion_date: task.completionOn || 0,
    created_by: '',
    dl_speed_avg: rt.dlSpeed || 0,
    dl_speed: rt.dlSpeed || 0,
    eta: rt.dlSpeed > 0 ? Math.round((size - downloaded) / rt.dlSpeed) : 8640000,
    last_seen: 0,
    peers: task.totalAvailablePeer || 0,
    peers_total: task.totalAvailablePeer || 0,
    pieces_have: 0,
    pieces_num: 0,
    reannounce: 0,
    total_size: size,
    up_speed: 0,
    up_speed_avg: 0
  };
};

TaskManager.prototype.transferInfo = function () {
  var self = this;
  var dl = 0, ul = 0, totalDl = 0;
  Object.keys(this.state.tasks).forEach(function (h) {
    var rt = self.runtime[h];
    var t = self.state.tasks[h];
    if (rt) dl += rt.dlSpeed || 0;
    if (rt) ul += rt.upSpeed || 0;
    totalDl += Number(t.downloadSize || 0);
  });
  return {
    dl_info_speed: dl,
    dl_info_data: totalDl,
    up_info_speed: ul,
    up_info_data: 0,
    dl_rate_limit: (this.state.limits.dl || 0) * 1024,
    up_rate_limit: (this.state.limits.up || 0) * 1024,
    connection_status: 'connected'
  };
};

TaskManager.prototype.serverState = function () {
  var t = this.transferInfo();
  return {
    alltime_dl: t.dl_info_data,
    alltime_ul: 0,
    average_time_queue: 0,
    connection_status: 'connected',
    dht_nodes: 0,
    dl_info_data: t.dl_info_data,
    dl_info_speed: t.dl_info_speed,
    dl_rate_limit: t.dl_rate_limit,
    free_space_on_disk: 0,
    global_ratio: 0,
    queued_io_jobs: 0,
    queueing: false,
    read_cache_hits: 0,
    read_cache_overload: 0,
    refresh_interval: Math.max(1, Math.round(this.cfg.pollIntervalMs / 1000)),
    total_buffers_size: 0,
    total_peer_connections: 0,
    total_queued_size: 0,
    total_wasted_session: 0,
    up_info_data: 0,
    up_info_speed: 0,
    up_rate_limit: t.up_rate_limit,
    use_alt_speed_limits: false,
    write_cache_overload: 0
  };
};

TaskManager.prototype.syncMaindata = function (rid) {
  var self = this;
  var torrents = {};
  Object.keys(this.state.tasks).forEach(function (h) {
    torrents[h] = self.toQb(self.state.tasks[h]);
  });
  var full = !rid || parseInt(rid, 10) !== this.state.rid;
  return {
    rid: this.state.rid,
    full_update: !!full,
    torrents: torrents,
    categories: this.categories(),
    tags: [],
    server_state: this.serverState()
  };
};

TaskManager.prototype.categories = function () {
  var out = {};
  var self = this;
  Object.keys(this.state.categories || {}).forEach(function (name) {
    out[name] = { name: name, savePath: self.state.categories[name].savePath || '' };
  });
  return out;
};

TaskManager.prototype.createCategory = function (name, savePath) {
  if (!name) throw new Error('category name required');
  this.state.categories[name] = { savePath: savePath || '' };
  this.nextRid();
  this.persist();
};

TaskManager.prototype.editCategory = function (name, savePath) {
  if (!this.state.categories[name]) throw new Error('category not found');
  this.state.categories[name].savePath = savePath || '';
  this.nextRid();
  this.persist();
};

TaskManager.prototype.removeCategories = function (names) {
  var self = this;
  String(names || '').split('|').forEach(function (n) {
    if (!n) return;
    delete self.state.categories[n];
    Object.keys(self.state.tasks).forEach(function (h) {
      if (self.state.tasks[h].category === n) self.state.tasks[h].category = '';
    });
  });
  this.nextRid();
  this.persist();
};

TaskManager.prototype.setCategory = function (hashes, category) {
  var self = this;
  this.resolveHashes(hashes).forEach(function (t) { t.category = category || ''; });
  this.nextRid();
  this.persist();
};

TaskManager.prototype.shutdown = function () {
  if (this.pollTimer) clearInterval(this.pollTimer);
  if (this.persistTimer) clearInterval(this.persistTimer);
  this.persist();
};

module.exports = TaskManager;
