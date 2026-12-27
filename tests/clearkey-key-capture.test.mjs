// Regression test for issue #9: DMM ClearKey license responses carry an
// RSA-OAEP wrapped `k` (256 bytes); only the plaintext JWK set that the player
// hands to MediaKeySession.update() contains the 16-byte content key.
//
// The test boots the real public/injected.js inside a VM with stubbed browser
// APIs, feeds it a wrapped license payload and a plaintext update payload, and
// asserts that only the 16-byte plaintext key is ever recorded.

import { readFileSync } from 'node:fs';
import { generateKeyPairSync, publicEncrypt, constants } from 'node:crypto';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('../public/injected.js', import.meta.url), 'utf8');

const KID = Buffer.from('89a9aafff833397b94d169e90f318eda', 'hex');
const KEY = Buffer.from('c20d2e89d689bdba47788f71df0d6579', 'hex');
const KEY_HEX = KEY.toString('hex');
const KID_HEX = KID.toString('hex');

const toB64Url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function jwkPayload(kBytes) {
  return { keys: [{ kty: 'oct', kid: toB64Url(KID), k: toB64Url(kBytes) }], type: 'temporary' };
}

// A DMM-style license response: k is RSA-OAEP(SHA-256) of the 16-byte key.
function wrappedLicenseResponse() {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const wrapped = publicEncrypt(
    { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    KEY,
  );
  assert.equal(wrapped.length, 256);
  return jwkPayload(wrapped);
}

const plainUpdatePayload = jwkPayload(KEY);
const wrappedPrefix = Buffer.from(JSON.stringify(wrappedLicenseResponse())).length
  ? null
  : null; // filled per boot so we can assert the exact wrong value is absent

function encode(payload) {
  return new TextEncoder().encode(JSON.stringify(payload)).buffer;
}

function boot() {
  const messages = [];
  const timers = new Set();
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.console = { log() {}, debug() {}, warn() {}, error() {} };
  sandbox.location = { href: 'https://video.dmm.co.jp/player/' };
  sandbox.performance = { getEntriesByType: () => [], clearResourceTimings() {} };
  sandbox.document = { querySelector: () => null, querySelectorAll: () => [] };
  class FakeXHR { open() {} send() {} addEventListener() {} }
  class FakeMediaKeySession { update() { return Promise.resolve(); } }
  sandbox.XMLHttpRequest = FakeXHR;
  sandbox.MediaKeySession = FakeMediaKeySession;
  sandbox.atob = (value) => Buffer.from(value, 'base64').toString('binary');
  sandbox.TextDecoder = TextDecoder;
  sandbox.TextEncoder = TextEncoder;
  sandbox.URL = URL;
  sandbox.setTimeout = (fn, ms) => { const id = setTimeout(fn, ms); timers.add(id); return id; };
  sandbox.clearTimeout = (id) => { timers.delete(id); clearTimeout(id); };
  sandbox.setInterval = (fn, ms) => { const id = setInterval(fn, ms); timers.add(id); return id; };
  sandbox.clearInterval = (id) => { timers.delete(id); clearInterval(id); };
  sandbox.fetch = function fakeFetch() {
    return Promise.resolve({ clone: () => ({ text: async () => '' }) });
  };
  sandbox.postMessage = (message) => messages.push(message);
  vm.createContext(sandbox);
  vm.runInNewContext(source, sandbox, { filename: 'public/injected.js' });
  return {
    sandbox,
    messages,
    stop: () => timers.forEach((id) => { clearTimeout(id); clearInterval(id); timers.delete(id); }),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function capture({ wrapped, wrappedDelayMs }) {
  const booted = boot();
  // MPD arrives first; the debounced session exists before the license does.
  new booted.sandbox.XMLHttpRequest().open('GET', 'https://str.dmm.com/fanza_ppv/st3.0:token/-/manifest.mpd');
  await sleep(350);

  const session = new booted.sandbox.MediaKeySession();
  if (!wrapped) {
    session.update(encode(plainUpdatePayload));
  } else {
    // Player decrypts first and calls update(), the raw license body read
    // finishes a few ms later (observed ~1ms after update on real DMM).
    session.update(encode(plainUpdatePayload));
    await sleep(wrappedDelayMs);
    new booted.sandbox.MediaKeySession().update(encode(wrappedLicenseResponse()));
  }

  await sleep(450); // keys debounce is 300ms
  booted.stop();
  const sessions = booted.messages.flatMap((message) => message.sessions || []);
  return { sessions, wrappedPayload: wrapped ? null : null };
}

const cases = [
  { name: 'license response arrives after EME update (real DMM ordering)', wrapped: true, wrappedDelayMs: 5 },
  { name: 'license response arrives before EME update', wrapped: true, wrappedDelayMs: 0, reverse: true },
  { name: 'only the RSA-wrapped license response is captured', wrappedOnly: true },
];

// 4K content: one license covers four KIDs (audio / SD video / HD video / 4K video)
// and the player delivers all four plaintext keys in a single update payload.
const MULTI_KIDS = [
  '19c6d6ee522436f1b36cc7753391a67d',
  '19c6d6ee522436f1b36cc7753391a67e',
  '19c6d6ee522436f1b36cc7753391a67f',
  '19c6d6ee522436f1b36cc7753391a680',
].map((hex) => Buffer.from(hex, 'hex'));
const MULTI_KEYS = [1, 2, 3, 4].map((n) => Buffer.alloc(16, n));

function jwkSet(pairs) {
  return { keys: pairs.map(({ kid, key }) => ({ kty: 'oct', kid: toB64Url(kid), k: toB64Url(key) })), type: 'temporary' };
}

let failures = 0;
for (const testCase of cases) {
  try {
    if (testCase.wrappedOnly) {
      const booted = boot();
      new booted.sandbox.XMLHttpRequest().open('GET', 'https://str.dmm.com/fanza_ppv/st3.0:token/-/manifest.mpd');
      await sleep(350);
      new booted.sandbox.MediaKeySession().update(encode(wrappedLicenseResponse()));
      await sleep(450);
      booted.stop();
      const sessions = booted.messages.flatMap((m) => m.sessions || []);
      const leaked = sessions.flatMap((s) => s.keys || []);
      assert.equal(leaked.length, 0, 'wrapped key must never be recorded as a content key');
    } else if (testCase.reverse) {
      const booted = boot();
      new booted.sandbox.XMLHttpRequest().open('GET', 'https://str.dmm.com/fanza_ppv/st3.0:token/-/manifest.mpd');
      await sleep(350);
      const session = new booted.sandbox.MediaKeySession();
      new booted.sandbox.MediaKeySession().update(encode(wrappedLicenseResponse()));
      await sleep(5);
      session.update(encode(plainUpdatePayload));
      await sleep(450);
      booted.stop();
      const keys = booted.messages.flatMap((m) => m.sessions || []).flatMap((s) => s.keys || []);
      assert.ok(keys.length > 0, 'plaintext key should be recorded');
      for (const key of keys) {
        assert.equal(key.kid, KID_HEX);
        assert.equal(key.k32, KEY_HEX);
        assert.equal(key.k, KEY_HEX);
      }
    } else {
      const { sessions } = await capture(testCase);
      const keys = sessions.flatMap((s) => s.keys || []);
      assert.ok(keys.length > 0, 'plaintext key should be recorded');
      for (const key of keys) {
        assert.equal(key.kid, KID_HEX, 'KID must come from the payload');
        assert.equal(key.k32, KEY_HEX, 'recorded key must be the 16-byte plaintext key');
        assert.equal(key.k, KEY_HEX);
      }
    }
    console.log('PASS -', testCase.name);
  } catch (error) {
    failures += 1;
    console.log('FAIL -', testCase.name);
    console.log('       ', error.message);
  }
}

try {
  const booted = boot();
  new booted.sandbox.XMLHttpRequest().open('GET', 'https://str.dmm.com/fanza_ppv/st3.0:token/-/manifest.mpd');
  await sleep(350);
  const plainPairs = MULTI_KIDS.map((kid, i) => ({ kid, key: MULTI_KEYS[i] }));
  new booted.sandbox.MediaKeySession().update(encode(jwkSet(plainPairs)));
  await sleep(5);

  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const wrappedPairs = MULTI_KIDS.map((kid, i) => ({
    kid,
    key: publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, MULTI_KEYS[i]),
  }));
  new booted.sandbox.MediaKeySession().update(encode(jwkSet(wrappedPairs)));
  await sleep(450);
  booted.stop();

  const keys = booted.messages.flatMap((m) => m.sessions || []).flatMap((s) => s.keys || []);
  assert.equal(keys.length, 4, 'all four KIDs must be recorded');
  keys.forEach((key, i) => {
    assert.equal(key.kid, MULTI_KIDS[i].toString('hex'));
    assert.equal(key.k, MULTI_KEYS[i].toString('hex'));
    assert.equal(key.k32, MULTI_KEYS[i].toString('hex'));
  });
  console.log('PASS - 4K: four KIDs / four keys in one update');
} catch (error) {
  failures += 1;
  console.log('FAIL - 4K: four KIDs / four keys in one update');
  console.log('       ', error.message);
}

// Issue #10: unsupported DRM license requests (Widevine / PlayReady / FairPlay)
// must be flagged on the session so the popup stops claiming Waiting for License.
const unsupportedDrmCases = [
  { name: 'XHR Widevine license marks session unsupported', url: 'https://mlic.dmm.com/drm/widevine/license', transport: 'xhr', mpdFirst: true, expected: 'Widevine' },
  { name: 'fetch PlayReady rightsmanager marks session unsupported', url: 'https://mlic.dmm.com/drm/playready/rightsmanager.asmx', transport: 'fetch', mpdFirst: true, expected: 'PlayReady' },
  { name: 'fetch FairPlay license before MPD marks session unsupported', url: 'https://mlic.dmm.com/drm/fairplay/license', transport: 'fetch', mpdFirst: false, expected: 'FairPlay' },
  { name: 'ClearKey license URL is never flagged unsupported', url: 'https://mlic.dmm.co.jp/drm/clearkey/license', transport: 'fetch', mpdFirst: true, expected: null },
];

for (const testCase of unsupportedDrmCases) {
  try {
    const booted = boot();
    const sendLicense = () => {
      if (testCase.transport === 'xhr') {
        new booted.sandbox.XMLHttpRequest().open('POST', testCase.url);
      } else {
        booted.sandbox.fetch(testCase.url);
      }
    };
    if (testCase.mpdFirst) {
      new booted.sandbox.XMLHttpRequest().open('GET', 'https://str.dmm.com/dmmtv/dash/manifest.mpd');
      await sleep(350);
      sendLicense();
      await sleep(50);
    } else {
      sendLicense();
      await sleep(50);
      new booted.sandbox.XMLHttpRequest().open('GET', 'https://str.dmm.com/dmmtv/dash/manifest.mpd');
      await sleep(350);
    }
    booted.stop();
    const latest = booted.messages.at(-1)?.sessions?.[0];
    assert.ok(latest, 'session should exist');
    assert.equal(latest.unsupportedDrm ?? null, testCase.expected);
    console.log('PASS -', testCase.name);
  } catch (error) {
    failures += 1;
    console.log('FAIL -', testCase.name);
    console.log('       ', error.message);
  }
}

try {
  const booted = boot();
  new booted.sandbox.XMLHttpRequest().open('GET', 'https://str.dmm.com/fanza_ppv/st3.0:token/-/manifest.mpd');
  await sleep(350);
  booted.sandbox.fetch('https://mlic.dmm.com/drm/widevine/license');
  await sleep(50);
  assert.equal(booted.messages.at(-1)?.sessions?.[0]?.unsupportedDrm, 'Widevine');
  new booted.sandbox.MediaKeySession().update(encode(plainUpdatePayload));
  await sleep(450);
  booted.stop();
  const latest = booted.messages.at(-1)?.sessions?.[0];
  assert.equal(latest?.unsupportedDrm, null, 'plaintext ClearKey should clear unsupportedDrm');
  assert.equal(latest?.keys?.length, 1, 'plaintext ClearKey should be recorded');
  console.log('PASS - plaintext ClearKey clears unsupportedDrm flag');
} catch (error) {
  failures += 1;
  console.log('FAIL - plaintext ClearKey clears unsupportedDrm flag');
  console.log('       ', error.message);
}

process.exitCode = failures ? 1 : 0;
console.log(failures ? `${failures} case(s) failed` : 'all cases passed');
