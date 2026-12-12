'use strict';

var fs = require('fs');
var path = require('path');
var urlmod = require('url');

var FILES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/app.js': 'app.js',
  '/style.css': 'style.css',
  '/favicon.svg': 'favicon.svg'
};

var MIME = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'application/javascript; charset=utf-8',
  'style.css': 'text/css; charset=utf-8',
  'favicon.svg': 'image/svg+xml'
};

/**
 * Serve the bundled MVP WebUI. Returns true when the request was handled.
 * Only a fixed whitelist of paths is exposed, so there is no traversal risk.
 */
function serve(req, res, cfg) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  var pathname;
  try {
    pathname = urlmod.parse(req.url).pathname;
  } catch (e) {
    return false;
  }
  if (pathname.indexOf('/api/') === 0) return false;
  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return true;
  }
  var name = FILES[pathname];
  if (!name) return false;

  var root = cfg.webuiDir || path.join(__dirname, '..', 'webui');
  fs.readFile(path.join(root, name), function (err, data) {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('WebUI not installed.');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[name],
      'Content-Length': data.length,
      'Cache-Control': 'no-cache'
    });
    if (req.method === 'HEAD') res.end();
    else res.end(data);
  });
  return true;
}

module.exports = { serve: serve };
