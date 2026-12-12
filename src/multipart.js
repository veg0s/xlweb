'use strict';

function parse(buffer, boundary) {
  var result = { fields: {}, files: [] };
  if (!buffer || !boundary) return result;
  var marker = Buffer.from('--' + boundary, 'utf8');
  var pos = buffer.indexOf(marker);
  if (pos < 0) return result;
  pos += marker.length;
  while (pos < buffer.length) {
    if (buffer[pos] === 0x2d && buffer[pos + 1] === 0x2d) break; // closing --
    if (buffer[pos] === 0x0d && buffer[pos + 1] === 0x0a) pos += 2;
    var next = buffer.indexOf(marker, pos);
    if (next < 0) break;
    var part = buffer.slice(pos, next);
    // strip the CRLF immediately before the next boundary
    if (part.length >= 2 && part[part.length - 2] === 0x0d && part[part.length - 1] === 0x0a) {
      part = part.slice(0, part.length - 2);
    }
    parsePart(part, result);
    pos = next + marker.length;
  }
  return result;
}

function parsePart(part, result) {
  var sep = part.indexOf('\r\n\r\n');
  if (sep < 0) return;
  var headerText = part.slice(0, sep).toString('utf8');
  var body = part.slice(sep + 4);
  var headers = {};
  var lines = headerText.split('\r\n');
  for (var i = 0; i < lines.length; i++) {
    var idx = lines[i].indexOf(':');
    if (idx > 0) {
      headers[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
    }
  }
  var disp = headers['content-disposition'] || '';
  var name = /(?:^|;)\s*name="([^"]*)"/i.exec(disp);
  if (!name) return;
  var field = name[1];
  var filename = /(?:^|;)\s*filename="([^"]*)"/i.exec(disp);
  if (filename) {
    result.files.push({
      field: field,
      filename: filename[1],
      contentType: headers['content-type'] || 'application/octet-stream',
      data: body
    });
  } else {
    result.fields[field] = body.toString('utf8');
  }
}

module.exports = { parse: parse };
