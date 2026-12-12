'use strict';

var LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
var current = LEVELS[process.env.XL_QB_LOG_LEVEL || 'info'] || LEVELS.info;

function write(level, args) {
  if (LEVELS[level] < current) return;
  var rec = {
    ts: new Date().toISOString(),
    level: level,
    msg: format(args)
  };
  var line;
  try {
    line = JSON.stringify(rec);
  } catch (e) {
    line = String(rec.ts) + ' ' + level + ' ' + rec.msg;
  }
  process.stdout.write(line + '\n');
}

function format(args) {
  var parts = [];
  for (var i = 0; i < args.length; i++) {
    var a = args[i];
    if (a instanceof Error) parts.push(a.stack || a.message);
    else if (typeof a === 'object') {
      try { parts.push(JSON.stringify(a)); } catch (e) { parts.push(String(a)); }
    } else parts.push(String(a));
  }
  return parts.join(' ');
}

module.exports = {
  debug: function () { write('debug', arguments); },
  info: function () { write('info', arguments); },
  warn: function () { write('warn', arguments); },
  error: function () { write('error', arguments); }
};
