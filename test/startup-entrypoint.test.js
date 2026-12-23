'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '..');
const packageJson = require('../package.json');

test('the configured start command points to an existing server entry point', () => {
  const match = /^node\s+(.+)$/.exec(packageJson.scripts.start);
  assert.ok(match, 'start script should run Node directly');
  assert.ok(
    fs.existsSync(path.resolve(projectRoot, match[1])),
    `start entry point "${match[1]}" must exist`
  );
});

test('the server does not expose the whole repository as static files', () => {
  const serverSource = fs.readFileSync(path.join(projectRoot, 'server.js'), 'utf8');
  assert.doesNotMatch(serverSource, /express\.static\(__dirname\)/);
  assert.match(serverSource, /injectWeaponArmoryMarkup\(injectMobilePushMarkup\(appEntryHtml\)\)/);
  assert.match(serverSource, /injectMilitaryPersonnelDossierMarkup/);
  for (const publicPath of [
    '/notifications.css',
    '/notifications-client.js',
    '/ibp/ibp.css',
    '/ibp/ibp.js',
    '/official-warnings.css',
    '/official-warnings-client.js',
    '/weapon-armory.css',
    '/weapon-armory-client.js',
    '/military-personnel-dossier.css',
    '/military-personnel-dossier-client.js',
    '/mobile-push-client.js',
    '/manifest.webmanifest',
    '/blackridge-push-icon-192.png',
    '/blackridge-push-icon-512.png',
    '/service-worker.js',
    '/sos-alert-sound.js',
    '/radio-signal-policy.js',
    '/radio-audio-health.js',
    '/permission-center-client.js',
    '/sos-alert.mp3'
  ]) {
    assert.ok(serverSource.includes(publicPath), `expected explicit public route for ${publicPath}`);
  }
});
