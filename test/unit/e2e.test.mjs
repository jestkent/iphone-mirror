import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSecret, newSecret, deriveRoom, SecureChannel, authMessage } from '../../public/js/core/e2e.js';
import { b64uEncode } from '../../public/js/core/b64.js';

function pair(K1, K2 = K1) {
  return Promise.all([deriveRoom(K1), deriveRoom(K2)]).then(([roomV, roomS]) => {
    const events = { viewer: [], sender: [] };
    const wire = { toSender: [], toViewer: [] };
    const viewer = new SecureChannel({
      role: 'viewer',
      room: roomV,
      send: (d) => wire.toSender.push(d),
      onEvent: (type, data) => events.viewer.push({ type, data }),
      currentPcId: () => 'pc-1',
    });
    const sender = new SecureChannel({
      role: 'sender',
      room: roomS,
      send: (d) => wire.toViewer.push(d),
      onEvent: (type, data) => events.sender.push({ type, data }),
    });
    async function flush() {
      for (let i = 0; i < 10; i++) {
        await viewer.outbox;
        await sender.outbox;
        const a = wire.toViewer.splice(0);
        const b = wire.toSender.splice(0);
        if (!a.length && !b.length) break;
        for (const d of a) await viewer.handle(d);
        for (const d of b) await sender.handle(d);
      }
    }
    return { viewer, sender, events, wire, flush };
  });
}

test('parseSecret accepts exactly 16 bytes of base64url', () => {
  const K = newSecret();
  const text = b64uEncode(K);
  assert.equal(text.length, 22);
  assert.deepEqual(parseSecret(text), K);
  assert.equal(parseSecret(text.slice(1)), null);
  assert.equal(parseSecret(`${text}A`), null);
  assert.equal(parseSecret('!'.repeat(22)), null);
  assert.equal(parseSecret(null), null);
});

test('room id is derived one-way and deterministically', async () => {
  const K = newSecret();
  const a = await deriveRoom(K);
  const b = await deriveRoom(K);
  const c = await deriveRoom(newSecret());
  assert.equal(a.roomId, b.roomId);
  assert.notEqual(a.roomId, c.roomId);
  assert.match(a.roomId, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(a.roomId, a.secret);
  assert.equal(a.frameKey.length, 16);
});

test('handshake gives both sides the same match code and a working channel', async () => {
  const { viewer, sender, events, flush } = await pair(newSecret());
  await sender.hello({ name: 'Test iPhone', ua: 'iPhone, Safari 27' });
  await flush();
  const hello = events.viewer.find((e) => e.type === 'hello');
  const session = events.sender.find((e) => e.type === 'session');
  assert.ok(hello, 'viewer saw hello');
  assert.ok(session, 'sender established a session');
  assert.equal(hello.data.code, session.data.code);
  assert.match(hello.data.code, /^\d{6}$/);
  assert.equal(hello.data.dev.name, 'Test iPhone');
  assert.equal(session.data.peerPcId, 'pc-1');

  await sender.sendSecure({ type: 'offer', sdp: 'v=0 fake' });
  await viewer.sendSecure({ type: 'answer', sdp: 'v=0 fake answer' });
  await flush();
  assert.deepEqual(events.viewer.filter((e) => e.type === 'message').map((e) => e.data.type), ['offer']);
  assert.deepEqual(events.sender.filter((e) => e.type === 'message').map((e) => e.data.type), ['answer']);
});

test('tampered ciphertext is rejected and never delivered', async () => {
  const { viewer, sender, events, wire, flush } = await pair(newSecret());
  await sender.hello({ name: 'x' });
  await flush();
  await sender.sendSecure({ type: 'offer', sdp: 'real' });
  await sender.outbox;
  const env = wire.toViewer.pop();
  const bad = { ...env, c: env.c.slice(0, 10) + (env.c[10] === 'A' ? 'B' : 'A') + env.c.slice(11) };
  await viewer.handle(bad);
  assert.equal(events.viewer.filter((e) => e.type === 'message').length, 0);
  assert.ok(events.viewer.some((e) => e.type === 'reject'));
});

test('replayed messages are ignored', async () => {
  const { viewer, sender, events, wire, flush } = await pair(newSecret());
  await sender.hello({ name: 'x' });
  await flush();
  await sender.sendSecure({ type: 'ice', c: { candidate: 'a' } });
  await sender.outbox;
  const env = wire.toViewer.pop();
  await viewer.handle(env);
  await viewer.handle(env);
  assert.equal(events.viewer.filter((e) => e.type === 'message').length, 1);
});

test('a party without the secret cannot complete the handshake', async () => {
  const { events, sender, flush } = await pair(newSecret(), newSecret());
  await sender.hello({ name: 'attacker' });
  await flush();
  assert.equal(events.viewer.filter((e) => e.type === 'hello').length, 0);
  assert.ok(events.viewer.some((e) => e.type === 'reject'));
  assert.equal(events.sender.filter((e) => e.type === 'session').length, 0);
});

test('helloAck for an old hello is ignored by the phone', async () => {
  const { viewer, sender, events, wire } = await pair(newSecret());
  await sender.hello({ name: 'x' });
  await sender.outbox;
  const firstHello = wire.toViewer.pop();
  await sender.hello({ name: 'x' });
  await sender.outbox;
  const secondHello = wire.toViewer.pop();
  await viewer.handle(firstHello);
  await viewer.outbox;
  const ack1 = wire.toSender.pop();
  await sender.handle(ack1);
  assert.equal(events.sender.filter((e) => e.type === 'session').length, 0, 'stale ack ignored');
  await viewer.handle(secondHello);
  await viewer.outbox;
  await sender.handle(wire.toSender.pop());
  assert.equal(events.sender.filter((e) => e.type === 'session').length, 1);
  assert.equal(viewer.session.code, sender.session.code);
});

test('messages sent just before a re-key are still accepted', async () => {
  const { viewer, sender, events, wire, flush } = await pair(newSecret());
  await sender.hello({ name: 'x' });
  await flush();
  await sender.sendSecure({ type: 'state', n: 1 });
  await sender.outbox;
  const inflight = wire.toViewer.pop();
  await sender.hello({ name: 'x' });
  await flush();
  await viewer.handle(inflight);
  assert.ok(events.viewer.some((e) => e.type === 'message' && e.data.type === 'state'));
});

test('auth message binds room and both nonces', () => {
  const a = new TextDecoder().decode(authMessage('room', 'n1', 'n2'));
  assert.equal(a, 'vm1|auth|room|n1|n2');
});
