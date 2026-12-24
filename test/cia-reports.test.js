'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('field-report deletion checks leadership and permission-center authorization on the server', () => {
  assert.match(server, /const isLeadership = \(user\) =>\s+isChief\(user\) \|\| isSenior\(user\);/);

  const start = server.indexOf("socket.on('report:delete'");
  const end = server.indexOf("socket.on('duty:start'", start);
  assert.notEqual(start, -1, 'field-report delete socket handler should exist');
  assert.notEqual(end, -1, 'field-report delete handler should end before duty events');
  const handler = server.slice(start, end);
  assert.match(handler, /const actor = requireSocketUser\(socket\)/);
  assert.match(handler, /canDeleteReport\(actor, \{ isChief, isLeadership, permissionCenter \}\)/);
});

test('field-report UI shows delete when server confirms the current permission', () => {
  assert.match(page, /reportDeleteAllowed = state\.reportPermissions\?\.canDelete === true/);
  assert.match(page, /\$\{reportDeleteAllowed \? `<button type="button" onclick="deleteReport/);
});

test('report images have a safe download link with cross-origin fallback', () => {
  assert.match(page, /function reportImageDownloadTarget\(value\)/);
  assert.match(page, /data:image\\\/\(\?:png\|jpe\?g\|gif\|webp\|bmp\|avif\);base64/);
  assert.match(page, /!\['http:', 'https:'\]\.includes\(url\.protocol\)/);
  assert.match(page, /download="\$\{esc\(reportImageDownloadName\(r\.id\)\)\}"/);
  assert.match(page, /\$\{image\.external \? 'target="_blank"' : ''\}/);
  assert.match(page, /تنزيل صورة التقرير/);
  assert.match(page, /"تنزيل صورة التقرير": "Download report image"/);
});
