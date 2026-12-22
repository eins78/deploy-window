// covers: DWA-ST-001, DWA-ST-006, DWA-CFG-010, DWA-API-007, DWA-CFG-013 (T-ST-1, T-ST-6, T-API-8)
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatMarker, newWindowId, parseMarker, parseMarkerKey } from '../src/marker.js';

const fields = {
  instance: 'dwa',
  windowId: 'abcd2345',
  channelId: 'C0EXAMPLE01',
  env: 'PROD',
  target: 'api',
  entries: 2,
  userId: 'U0EXAMPLE01',
  ts: '1768471200.000001',
};

void describe('window id (T-ST-1)', () => {
  void it('8 characters from [a-z2-7]', () => {
    for (let i = 0; i < 500; i++) assert.match(newWindowId(), /^[a-z2-7]{8}$/);
  });
  void it('uses the given random source', () => {
    assert.equal(newWindowId(() => Buffer.from([0, 1, 25, 26, 31, 32, 255, 7])), 'abz27a7h');
  });
});

void describe('marker (T-ST-6)', () => {
  void it('round trip, message after the first separator is not parsed', () => {
    const c = formatMarker(fields, 'x | w=zzzzzzzz ch=C0OTHER0001');
    const p = parseMarker(c, 'dwa');
    assert.equal(p.kind, 'own');
    if (p.kind === 'own') {
      assert.equal(p.marker.windowId, 'abcd2345');
      assert.equal(p.marker.channelId, 'C0EXAMPLE01');
      assert.equal(p.marker.message, 'x | w=zzzzzzzz ch=C0OTHER0001');
    }
  });
  void it('no message: no separator', () => {
    assert.equal(formatMarker(fields, ''), 'dwa:v1 w=abcd2345 ch=C0EXAMPLE01 env=PROD t=api n=2 u=U0EXAMPLE01 ts=1768471200.000001');
  });
  void it('another instance prefix is not ours; a wrong format is foreign', () => {
    assert.equal(parseMarker(formatMarker({ ...fields, instance: 'other' }, ''), 'dwa').kind, 'other');
    assert.equal(parseMarker('dwa:v1 w=ABC ch=C0EXAMPLE01 | x', 'dwa').kind, 'foreign');
    assert.equal(parseMarker('dwa:v1 w=abcd2345 ch=C0EXAMPLE01 env=PROD t=api n=2 u=U0EXAMPLE01 ts=1.1 extra=1', 'dwa').kind, 'foreign');
  });
  void it('signature: valid, missing, forged', () => {
    const key = Buffer.from('k1');
    const signed = formatMarker(fields, 'm', key);
    assert.match(signed, / sig=[0-9a-f]{64} \| m$/);
    assert.equal(parseMarker(signed, 'dwa', key).kind, 'own');
    assert.equal(parseMarker(formatMarker(fields, 'm'), 'dwa', key).kind, 'foreign');
    assert.equal(parseMarker(signed.replace('env=PROD', 'env=INTEG'), 'dwa', key).kind, 'foreign');
    assert.equal(parseMarker(signed, 'dwa', Buffer.from('k2')).kind, 'foreign');
  });
});

void describe('marker key (council finding 1)', () => {
  void it('a 64-hex-character key decodes to 32 bytes and signs markers that parse as own', () => {
    const hex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const key = parseMarkerKey(hex);
    assert.equal(key.length, 32);
    const c = formatMarker(fields, 'm', key);
    assert.equal(parseMarker(c, 'dwa', parseMarkerKey(hex.toUpperCase())).kind, 'own');
  });
  void it('anything else is refused', () => {
    for (const bad of ['', 'short', 'a'.repeat(63), 'a'.repeat(66), 'g'.repeat(64), 'not hex at all but sixty-four characters long, really, padded....']) {
      assert.throws(() => parseMarkerKey(bad), /32 random bytes/);
    }
  });
});

void describe('marker user field of an API caller (T-API-8, DWA-API-007, DWA-CFG-013)', () => {
  const key = Buffer.alloc(32, 9);
  for (const userId of ['@ci', '@ci-example', '@a23456789012345', '@a-b-c']) {
    void it(`${userId} round-trips, signed and unsigned`, () => {
      for (const k of [undefined, key]) {
        const p = parseMarker(formatMarker({ ...fields, userId }, 'm', k), 'dwa', k);
        assert.equal(p.kind, 'own');
        assert.equal(p.kind === 'own' ? p.marker.userId : '', userId);
      }
    });
  }
  for (const userId of ['@', '@Ci', '@1ci', '@ci_x', '@a234567890123456', '@ci ', 'ci-example', '@@ci']) {
    void it(`${JSON.stringify(userId)} is a foreign marker`, () => {
      assert.equal(parseMarker(formatMarker({ ...fields, userId }, ''), 'dwa').kind, 'foreign');
    });
  }
  void it('the longest caller field is no longer than the Slack id that the overhead counts', () => {
    const slack = formatMarker({ ...fields, userId: 'U'.repeat(16) }, '').length;
    assert.equal(formatMarker({ ...fields, userId: `@${'a'.repeat(15)}` }, '').length, slack);
  });
  void it('a signed marker cannot be moved to another caller', () => {
    const c = formatMarker({ ...fields, userId: '@ci-one' }, '', key);
    assert.equal(parseMarker(c.replace('u=@ci-one', 'u=@ci-two'), 'dwa', key).kind, 'foreign');
  });
});
