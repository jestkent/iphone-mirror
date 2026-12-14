import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ipKey, cleanName } from '../../src/util.js';
import { cleanDevice } from '../../public/js/core/e2e.js';

test('rate limits count IPv4 addresses one by one', () => {
  assert.equal(ipKey('203.0.113.7'), '203.0.113.7');
  assert.equal(ipKey(' 203.0.113.7 '), '203.0.113.7');
  assert.equal(ipKey(''), 'unknown');
  assert.equal(ipKey(null), 'unknown');
});

test('rate limits count IPv6 by /64, however the address is written', () => {
  const net = '2001:db8:1:2::/64';
  for (const ip of [
    '2001:db8:1:2::1',
    '2001:db8:1:2:ffff:ffff:ffff:ffff',
    '2001:0DB8:0001:0002:0000:0000:0000:00ab',
    '2001:db8:1:2:a:b:c:d',
  ]) assert.equal(ipKey(ip), net, ip);
  assert.notEqual(ipKey('2001:db8:1:3::1'), net, 'the next /64 is separate');
  assert.equal(ipKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(ipKey('::1'), '0:0:0:0::/64');
  assert.equal(ipKey('fe80::'), 'fe80:0:0:0::/64');
});

test('IPv4 written as IPv6 counts as the IPv4 address', () => {
  assert.equal(ipKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(ipKey('0:0:0:0:0:ffff:203.0.113.7'), '203.0.113.7');
});

const SNEAKY = 'Mr​ Smith‮ enohPi⁦\u0007﻿';

test('student names lose invisible and direction-changing characters', () => {
  assert.equal(cleanName(SNEAKY), 'Mr Smith enohPi');
  assert.equal(cleanName('x'.repeat(100)).length, 32);
  assert.equal(cleanName(undefined), '');
});

test("the phone's name in the Allow prompt is cleaned the same way", () => {
  assert.deepEqual(cleanDevice({ name: SNEAKY, ua: 'iPhone‮; iOS 27' }), { name: 'Mr Smith enohPi', ua: 'iPhone; iOS 27' });
  assert.equal(cleanDevice({ name: 'y'.repeat(100) }).name.length, 40);
  assert.deepEqual(cleanDevice({ name: '​‮' }), { name: 'iPhone', ua: '' }, 'nothing visible left: generic name');
  assert.deepEqual(cleanDevice(null), { name: 'iPhone', ua: '' });
  assert.deepEqual(cleanDevice({ name: 42, ua: {} }), { name: 'iPhone', ua: '' });
});
