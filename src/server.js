'use strict';

var http = require('http');
var path = require('path');
var fs = require('fs');
var child_process = require('child_process');

function parseArgs(argv) {
  var out = {};
  for (var i = 2; i < argv.length; i++) {
    var a = argv[i];
    if (a === '--config' && argv[i + 1]) { out.config = argv[++i]; }
    else if (a === '--host' && argv[i + 1]) { out.host = argv[++i]; }
    else if (a === '--port' && argv[i + 1]) { out.port = parseInt(argv[++i], 10); }
    else if (a === '--help' || a === '-h') { out.help = true; }
  }
  return out;
}

function usage() {
  console.log('Usage: ELECTRON_RUN_AS_NODE=1 ./thunder server.js [--config FILE] [--host HOST] [--port PORT]');
}

function ensureLibraryPath(cfg) {
  var current = process.env.LD_LIBRARY_PATH || '';
  var parts = current.split(':').filter(Boolean);
  if (parts.indexOf(cfg.kernelHome) >= 0) return;
  if (process.env.XL_QB_REEXEC === '1') return;
  var env = {};
  Object.keys(process.env).forEach(function (k) { env[k] = process.env[k]; });
  env.LD_LIBRARY_PATH = cfg.kernelHome + (current ? ':' + current : '');
  env.XL_QB_REEXEC = '1';
  var args = [__filename].concat(process.argv.slice(2));
  console.log('[xl-qb] re-exec with LD_LIBRARY_PATH=' + env.LD_LIBRARY_PATH);
  var r = child_process.spawnSync(process.execPath, args, { env: env, stdio: 'inherit' });
  process.exit(r.status === null ? 1 : r.status);
}

function main() {
  var argv = parseArgs(process.argv);
  if (argv.help) { usage(); return; }
  var config = require('./config');
  var cfg = config.load(argv.config || process.env.XL_QB_CONFIG);
  if (argv.host) cfg.host = argv.host;
  if (argv.port) cfg.port = argv.port;

  ensureLibraryPath(cfg);

  var log = require('./logger');
  log.info('xl-qb starting', {
    config: cfg.configPath,
    kernelHome: cfg.kernelHome,
    dataDir: cfg.dataDir,
    downloadDir: cfg.downloadDir,
    node: process.version
  });

  var Kernel = require('./kernel');
  var TaskManager = require('./task-manager');
  var Api = require('./qb-api');
  var webui = require('./webui');

  var kernel = new Kernel(cfg);
  var tm = new TaskManager(cfg, kernel);
  var api = new Api(cfg, tm, kernel);

  var server = http.createServer(function (req, res) {
    try {
      if (webui.serve(req, res, cfg)) return;
      api.handle(req, res);
    } catch (e) {
      log.error('unhandled api error', e && e.stack || e);
      try { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Fails.'); } catch (e2) { /* ignore */ }
    }
  });
  server.on('clientError', function (err, socket) {
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e) { /* ignore */ }
  });

  var shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('shutting down', signal);
    try { tm.shutdown(); } catch (e) { log.warn('tm shutdown', e.message); }
    try { kernel.shutdown(); } catch (e) { log.warn('kernel shutdown', e.message); }
    server.close(function () { process.exit(0); });
    setTimeout(function () { process.exit(0); }, 2000).unref();
  }
  process.on('SIGINT', function () { shutdown('SIGINT'); });
  process.on('SIGTERM', function () { shutdown('SIGTERM'); });
  process.on('uncaughtException', function (e) {
    log.error('uncaught exception', e && e.stack || e);
    process.exit(1);
  });
  process.on('unhandledRejection', function (e) {
    log.error('unhandled rejection', e && e.stack || e);
  });

  kernel.init().then(function () {
    return tm.init();
  }).then(function () {
    server.listen(cfg.port, cfg.host, function () {
      log.info('xl-qb listening', 'http://' + cfg.host + ':' + cfg.port + '/');
      log.info('qBittorrent Web API v2 compatible; login: ' + cfg.username);
    });
  }).catch(function (e) {
    log.error('startup failed', e && e.stack || e);
    process.exit(1);
  });
}

main();
