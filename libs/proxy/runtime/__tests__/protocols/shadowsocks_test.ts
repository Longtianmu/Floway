import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha1 } from '@noble/hashes/legacy.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { concat } from '../../src/bytes.ts';
import { buildSsAddress, dialShadowsocks, evpBytesToKey } from '../../src/protocols/shadowsocks.ts';
import type { DialTarget } from '../../src/types.ts';
import { makeFakeSocketDial } from '../test-utils/fake-socket-dial.ts';
import type { ShadowsocksProxyConfig } from '@floway-dev/proxy-shared';

const target: DialTarget = { host: 'api.openai.com', port: 443 };

const config = (overrides: Partial<ShadowsocksProxyConfig> = {}): ShadowsocksProxyConfig => ({
  kind: 'ss',
  method: 'aes-128-gcm',
  password: 'shadow',
  host: 'proxy.example',
  port: 8388,
  name: 'ss',
  ...overrides,
});

describe('evpBytesToKey', () => {
  // Reference: shadowsocks-rust crypto/v1/openssl_bytes_to_key.rs and
  // OpenSSL's EVP_BytesToKey when key+iv length total fits in one MD5 block.
  // Verified externally with `openssl enc -aes-128-cbc -k secret -P -nosalt`.
  it('matches the canonical "secret" → AES-128 vector', () => {
    const key = evpBytesToKey('secret', 16);
    expect(toHex(key)).toBe('5ebe2294ecd0e0f08eab7690d2a6ee69');
  });
});

const replyFrame = (key: Uint8Array, counter: number, payload: Uint8Array): Uint8Array => {
  const length = new Uint8Array([payload.length >> 8, payload.length & 0xff]);
  return concat(
    gcm(key, nonce(counter)).encrypt(length),
    gcm(key, nonce(counter + 1)).encrypt(payload),
  );
};

describe('dialShadowsocks — AEAD frame round trip', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { method: 'aes-128-gcm', keyLen: 16 },
    { method: 'aes-256-gcm', keyLen: 32 },
  ] as const)('interoperates with $method across records and imports one key per direction', async ({ method, keyLen }) => {
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const fake = makeFakeSocketDial();
    const proxy = config({ method });
    const result = await dialShadowsocks(proxy, target, { socketDial: fake.socketDial });
    const srv = await fake.awaitConnect();
    const masterKey = evpBytesToKey(proxy.password, keyLen);
    const info = new TextEncoder().encode('ss-subkey');
    const sendKey = hkdf(sha1, masterKey, await srv.read(keyLen), info, keyLen);

    // The address and the two pieces of a write over the record cap share a nonce sequence.
    const payload = crypto.getRandomValues(new Uint8Array(0x4000));
    const writer = result.writable.getWriter();
    await writer.write(payload);
    const shared = new Uint8Array(new SharedArrayBuffer(5), 1, 3);
    shared.set(payload.subarray(0, 3));
    await writer.write(shared);
    let counter = 0;
    for (const expected of [
      buildSsAddress(target.host, target.port),
      payload.subarray(0, 0x3fff),
      payload.subarray(0x3fff),
      payload.subarray(0, 3),
    ]) {
      const length = gcm(sendKey, nonce(counter++)).decrypt(await srv.read(2 + 16));
      expect((length[0] << 8) | length[1]).toBe(expected.length);
      expect(gcm(sendKey, nonce(counter++)).decrypt(await srv.read(expected.length + 16))).toEqual(expected);
    }
    expect(srv.peekWritten()).toHaveLength(0);
    expect(importKey).toHaveBeenCalledTimes(1);

    const salt = crypto.getRandomValues(new Uint8Array(keyLen));
    const recvKey = hkdf(sha1, masterKey, salt, info, keyLen);
    const first = replyFrame(recvKey, 0, payload.subarray(0, 0x3fff));
    const second = replyFrame(recvKey, 2, payload.subarray(0x3fff));
    srv.respond(salt);
    srv.respond(first.subarray(0, 7));
    srv.respond(concat(first.subarray(7), second));
    const reader = result.readable.getReader();
    expect((await reader.read()).value).toEqual(payload.subarray(0, 0x3fff));
    expect((await reader.read()).value).toEqual(payload.subarray(0x3fff));
    expect(importKey).toHaveBeenCalledTimes(2);
  });

  it.each(['length', 'payload'])('classifies a bad %s tag as a handshake error only on the first reply', async field => {
    for (const first of [true, false]) {
      const fake = makeFakeSocketDial();
      const result = await dialShadowsocks(config(), target, { socketDial: fake.socketDial });
      const srv = await fake.awaitConnect();
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = hkdf(sha1, evpBytesToKey('shadow', 16), salt, new TextEncoder().encode('ss-subkey'), 16);
      const payload = new TextEncoder().encode('DATA');
      const reader = result.readable.getReader();
      srv.respond(salt);
      if (!first) {
        srv.respond(replyFrame(key, 0, payload));
        expect((await reader.read()).value).toEqual(payload);
      }
      const frame = replyFrame(key, first ? 0 : 2, payload);
      frame[field === 'length' ? 17 : frame.length - 1] ^= 1;
      srv.respond(frame);
      const failure = { name: 'OperationError' };
      await expect(reader.read()).rejects.toMatchObject(first
        ? { name: 'ProxyDialError', stage: 'proxy-handshake', cause: failure }
        : failure);
    }
  });
});

describe('dialShadowsocks — AEAD frame layout', () => {
  it('rejects a length record claiming > 0x3fff bytes (cap is the spec maximum)', async () => {
    const fake = makeFakeSocketDial();
    const promise = dialShadowsocks(config({ method: 'aes-128-gcm', password: 'shadow' }), target, {
      socketDial: fake.socketDial,
    });
    const srv = await fake.awaitConnect();
    const KEY_LEN = 16;
    const masterKey = evpBytesToKey('shadow', KEY_LEN);
    await srv.read(KEY_LEN);
    await srv.read(2 + 16);
    await srv.read(18 + 16);

    const recvSalt = new Uint8Array(KEY_LEN);
    crypto.getRandomValues(recvSalt);
    const recvSubkey = hkdf(sha1, masterKey, recvSalt, new TextEncoder().encode('ss-subkey'), KEY_LEN);
    // payload len = 0x4000 → over the cap
    const lenSealed = gcm(recvSubkey, nonce(0)).encrypt(new Uint8Array([0x40, 0x00]));
    srv.respond(recvSalt);
    srv.respond(lenSealed);

    const result = await promise;
    const reader = result.readable.getReader();
    await expect(reader.read()).rejects.toMatchObject({
      name: 'ProxyDialError',
      stage: 'proxy-handshake',
    });
  });
});

const nonce = (counter: number): Uint8Array => {
  const out = new Uint8Array(12);
  let c = counter;
  for (let i = 0; i < 12; i++) {
    out[i] = c & 0xff;
    c = Math.floor(c / 256);
  }
  return out;
};

const toHex = (b: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < b.byteLength; i++) s += b[i]!.toString(16).padStart(2, '0');
  return s;
};
