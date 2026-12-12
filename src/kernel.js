'use strict';

var fs = require('fs');
var path = require('path');
var util = require('./util');
var log = require('./logger');

var CALLBACK_TIMEOUT = 15000;

function Kernel(cfg) {
  this.cfg = cfg;
  this.native = null;
  this.peerId = null;
  this.ready = false;
  this.version = null;
}

Kernel.prototype.modulePath = function () {
  return path.join(this.cfg.kernelHome, 'resources', 'bin', 'ThunderKernel.node');
};

Kernel.prototype.loadPeerId = function () {
  try {
    var id = fs.readFileSync(this.cfg.peerIdFile, 'utf8').trim();
    if (/^[0-9a-f]{40}$/i.test(id)) return id.toLowerCase();
  } catch (e) { /* ignore */ }
  var generated = util.randomHex(20);
  util.atomicWriteJson(this.cfg.peerIdFile, generated);
  return generated;
};

Kernel.prototype.init = function () {
  var self = this;
  var mod = this.modulePath();
  if (!fs.existsSync(mod)) {
    return Promise.reject(new Error('ThunderKernel.node not found: ' + mod));
  }
  try {
    this.native = require(mod);
  } catch (e) {
    return Promise.reject(new Error('failed to load ' + mod + ': ' + util.humanError(e)));
  }
  this.peerId = this.loadPeerId();
  var native = this.native;

  if (typeof native.registerDownloadSDKCrashCallback === 'function') {
    try {
      native.registerDownloadSDKCrashCallback(function (code) {
        log.error('download sdk crash callback', code);
        process.exit(70);
      });
    } catch (e) {
      log.warn('registerDownloadSDKCrashCallback failed', util.humanError(e));
    }
  }

  return new Promise(function (resolve, reject) {
    var timer = setTimeout(function () {
      reject(new Error('initDataBase timeout'));
    }, CALLBACK_TIMEOUT);
    try {
      native.initDataBase(self.cfg.dataDir + '/taskdb', function (code) {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error('initDataBase failed: ' + code));
        resolve();
      });
    } catch (e) {
      clearTimeout(timer);
      reject(e);
    }
  }).then(function () {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(new Error('initDownloadSdk timeout'));
      }, CALLBACK_TIMEOUT);
      try {
        native.initDownloadSdk(
          self.cfg.appName,
          self.cfg.appKey,
          self.cfg.sdkVersion,
          self.peerId,
          self.cfg.dataDir,
          self.cfg.systemInfo,
          function (code) {
            clearTimeout(timer);
            if (code !== 0) return reject(new Error('initDownloadSdk failed: ' + code));
            resolve();
          }
        );
      } catch (e) {
        clearTimeout(timer);
        reject(e);
      }
    });
  }).then(function () {
    self.ready = true;
    try { self.version = native.getDownloadSdkVersion(); } catch (e) { self.version = 'unknown'; }
    log.info('kernel ready', { version: self.version, peerId: self.peerId, module: mod });
  });
};

Kernel.prototype._call = function (name, args, mapResult) {
  var self = this;
  if (!this.native) return Promise.reject(new Error('kernel not loaded'));
  var fn = this.native[name];
  if (typeof fn !== 'function') return Promise.reject(new Error('kernel api missing: ' + name));
  return new Promise(function (resolve, reject) {
    var timer = setTimeout(function () {
      reject(new Error(name + ' timeout'));
    }, CALLBACK_TIMEOUT);
    var cb = function () {
      clearTimeout(timer);
      try {
        resolve(mapResult ? mapResult.apply(null, arguments) : arguments[0]);
      } catch (e) {
        reject(e);
      }
    };
    try {
      var callArgs = args.slice();
      callArgs.push(cb);
      fn.apply(self.native, callArgs);
    } catch (e) {
      clearTimeout(timer);
      reject(e);
    }
  });
};

Kernel.prototype.parserBtFileInfo = function (torrentPath) {
  return this._call('parserBtFileInfo', [torrentPath], function (err, info) {
    if (err !== 0 || !info) throw new Error('parserBtFileInfo failed: ' + err);
    var files = (info.fileLists || []).map(function (f) {
      return {
        realIndex: f.realIndex,
        fileIndex: f.fileIndex,
        size: f.fileSize,
        offset: f.fileOffset,
        name: f.fileName,
        path: f.filePath || f.fileName
      };
    });
    var total = files.reduce(function (a, f) { return a + (f.size || 0); }, 0);
    return {
      title: info.title || '',
      infoId: String(info.infoId || '').toLowerCase(),
      isSingle: !!info.isSingleBtTask,
      trackerUrls: info.trackerUrls || [],
      files: files,
      totalSize: total
    };
  });
};

Kernel.prototype.queryTaskInfo = function (id) {
  return this._call('queryTaskInfo', [id], function (info) {
    if (!info) throw new Error('queryTaskInfo empty');
    return info;
  });
};

Kernel.prototype.queryBtTaskInfo = function (id) {
  return this._call('queryBtTaskInfo', [id], function (info) {
    if (!info) throw new Error('queryBtTaskInfo empty');
    return info;
  });
};

Kernel.prototype.createBtTask = function (torrentPath, savePath, indexes) {
  return this.native.createBtTask(torrentPath, savePath, indexes);
};

Kernel.prototype.createMagnetTask = function (magnet, torrentFilePath) {
  return this.native.createMagnetTask(magnet, torrentFilePath);
};

Kernel.prototype.startTask = function (id) {
  return this.native.startTask(id);
};

Kernel.prototype.stopTask = function (id) {
  return this.native.stopTask(id);
};

Kernel.prototype.deleteTask = function (id) {
  return this.native.deleteTask(id);
};

Kernel.prototype.setSpeedLimit = function (downKb, upKb) {
  return this.native.setSpeedLimit(downKb, upKb);
};

Kernel.prototype.queryGlobalInfo = function (type) {
  return this._call('queryGlobalInfo', [type], function (err, info) {
    if (err !== 0) throw new Error('queryGlobalInfo failed: ' + err);
    return info;
  });
};

Kernel.prototype.shutdown = function () {
  if (!this.native) return;
  try {
    if (typeof this.native.uninitDownloadSdk === 'function') this.native.uninitDownloadSdk();
  } catch (e) { /* ignore */ }
  try {
    if (typeof this.native.uninitDataBase === 'function') this.native.uninitDataBase();
  } catch (e) { /* ignore */ }
  this.ready = false;
};

module.exports = Kernel;
