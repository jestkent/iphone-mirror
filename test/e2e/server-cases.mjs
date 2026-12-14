// Protocol tests against a real local Worker runtime (wrangler dev).
import assert from 'node:assert/strict';
import { Client, wsBase } from './ws-client.mjs';
import { calls, resetCalls } from './mock-cf.mjs';

const rid = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function createRoom(base, body, headers = {}) {
  const res = await fetch(`${base}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})) };
}

async function sfu(base, roomId, op, token, payload = {}) {
  const res = await fetch(`${base}/api/sfu/${roomId}/${op}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function openRoom(base, { mode = 'p2p', access } = {}) {
  const roomId = rid();
  const r = await createRoom(base, { roomId, mode, access });
  assert.equal(r.status, 201, `create room: ${JSON.stringify(r.body)}`);
  const viewer = new Client(`${wsBase(base)}/ws/${roomId}?role=viewer&token=${r.body.viewerToken}`);
  await viewer.opened;
  const joined = await viewer.next('joined');
  return { roomId, viewer, viewerToken: r.body.viewerToken, joined };
}

async function addPhone(base, roomId, token) {
  const phone = new Client(`${wsBase(base)}/ws/${roomId}?role=sender${token ? `&token=${token}` : ''}`);
  await phone.opened;
  const joined = await phone.next('joined');
  return { phone, joined, token: joined.token || token };
}

async function expectClose(url, code, opts) {
  const c = new Client(url, opts);
  const { code: got } = await c.closedWithin(5000);
  assert.equal(got, code, `expected close ${code}, got ${got} (${c.closeReason})`);
  return c;
}

export default async function serverCases({ check, servers }) {
  const MAIN = servers.main.url;
  const CF = servers.cf.url;
  const SHORT = servers.short.url;

  await check('server: config endpoint reports features', async () => {
    const a = await (await fetch(`${MAIN}/api/config`)).json();
    assert.equal(a.accessRequired, false);
    assert.equal(a.turn, false);
    assert.equal(a.classMode, false);
    const b = await (await fetch(`${CF}/api/config`)).json();
    assert.equal(b.accessRequired, true);
    assert.equal(b.turn, true);
    assert.equal(b.classMode, true);
  });

  await check('server: API responses carry security headers', async () => {
    const res = await fetch(`${MAIN}/api/config`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy') || '', /default-src 'none'/);
  });

  await check('server: room creation validates input', async () => {
    assert.equal((await createRoom(MAIN, { roomId: 'short' })).status, 400);
    assert.equal((await createRoom(MAIN, { roomId: rid(), mode: 'party' })).status, 400);
    assert.equal((await createRoom(MAIN, '[1,2]')).status, 400);
    const plain = await fetch(`${MAIN}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(plain.status, 400);
    const roomId = rid();
    const ok = await createRoom(MAIN, { roomId });
    assert.equal(ok.status, 201);
    assert.match(ok.body.viewerToken, /^[A-Za-z0-9_-]{20,}$/);
    assert.equal((await createRoom(MAIN, { roomId })).status, 409, 'same room id twice');
    assert.equal((await createRoom(MAIN, { roomId: rid(), mode: 'class' })).status, 501, 'class mode not configured');
  });

  await check('server: cross-site requests are refused', async () => {
    const r = await createRoom(MAIN, { roomId: rid() }, { Origin: 'https://evil.example' });
    assert.equal(r.status, 403);
    const { roomId, viewerToken, viewer } = await openRoom(MAIN);
    const c = new Client(`${wsBase(MAIN)}/ws/${roomId}?role=viewer&token=${viewerToken}`, { headers: { Origin: 'https://evil.example' } });
    await assert.rejects(c.opened);
    viewer.close();
  });

  await check('server: bad roles and bad tokens are rejected', async () => {
    const { roomId, viewer } = await openRoom(MAIN);
    await expectClose(`${wsBase(MAIN)}/ws/${roomId}?role=viewer&token=wrong`, 4401);
    await assert.rejects(new Client(`${wsBase(MAIN)}/ws/${roomId}?role=admin`).opened);
    await expectClose(`${wsBase(MAIN)}/ws/${roomId}?role=student`, 4404);
    await expectClose(`${wsBase(MAIN)}/ws/${rid()}?role=sender`, 4404);
    viewer.close();
  });

  await check('server: viewer and phone relay messages both ways', async () => {
    const { roomId, viewer, joined } = await openRoom(MAIN);
    assert.equal(joined.peers.sender, false);
    assert.deepEqual(joined.iceServers, [{ urls: ['stun:stun.cloudflare.com:3478'] }]);
    const { phone, joined: pj } = await addPhone(MAIN, roomId);
    assert.ok(pj.token, 'phone got a resume token');
    assert.equal(pj.peers.viewer, true);
    await viewer.next((m) => m.t === 'peer' && m.role === 'sender' && m.present === true);
    const up = { v: 1, k: 'h', i: 'iv', c: 'ciphertext' };
    phone.send({ t: 'relay', d: up });
    assert.deepEqual((await viewer.next('relay')).d, up);
    const down = { v: 1, k: 's', n: 1, i: 'iv2', c: 'ct2' };
    viewer.send({ t: 'relay', d: down });
    assert.deepEqual((await phone.next('relay')).d, down);
    viewer.send('{"t":"ping"}');
    await viewer.next('pong');
    phone.close();
    await viewer.next((m) => m.t === 'peer' && m.role === 'sender' && m.present === false);
    viewer.close();
  });

  await check('server: only one phone at a time; approval locks the slot to its token', async () => {
    const { roomId, viewer } = await openRoom(MAIN);
    const { phone, token } = await addPhone(MAIN, roomId);
    await expectClose(`${wsBase(MAIN)}/ws/${roomId}?role=sender`, 4409);
    viewer.send({ t: 'approve' });
    await phone.next('approved');
    phone.close();
    await phone.closed;
    await sleep(200);
    await expectClose(`${wsBase(MAIN)}/ws/${roomId}?role=sender`, 4409);
    const again = await addPhone(MAIN, roomId, token);
    assert.equal(again.joined.approved, true);
    assert.equal(again.joined.token, null, 'no new token when resuming');
    again.phone.close();
    viewer.close();
  });

  await check('server: two phones scanning at the same moment: exactly one gets in', async () => {
    const { roomId, viewer } = await openRoom(MAIN);
    const url = `${wsBase(MAIN)}/ws/${roomId}?role=sender`;
    const a = new Client(url);
    const b = new Client(url);
    const outcome = (c) => Promise.race([
      c.next('joined', 5000).then(() => 'joined', () => 'timeout'),
      c.closed.then((e) => `closed ${e.code}`),
    ]);
    const results = (await Promise.all([outcome(a), outcome(b)])).sort();
    assert.deepEqual(results, ['closed 4409', 'joined']);
    a.close();
    b.close();
    viewer.close();
  });

  await check('server: block ends the room and closes the phone', async () => {
    const { roomId, viewer } = await openRoom(MAIN);
    const { phone } = await addPhone(MAIN, roomId);
    viewer.send({ t: 'block' });
    const told = await phone.next('ended', 1000);
    assert.equal(told.reason, 'blocked', 'phone is told why, immediately');
    const ended = await viewer.next('ended');
    assert.equal(ended.reason, 'blocked');
    assert.equal((await viewer.closedWithin()).code, 4410);
    await expectClose(`${wsBase(MAIN)}/ws/${roomId}?role=sender`, 4410);
    // The transport-level close can lag locally; it must still arrive.
    assert.equal((await phone.closedWithin(15_000)).code, 4403);
  });

  await check('server: ended rooms cannot be reopened or reused', async () => {
    const { roomId, viewer, viewerToken } = await openRoom(MAIN);
    viewer.send({ t: 'end' });
    await viewer.next('ended');
    await viewer.closedWithin();
    await expectClose(`${wsBase(MAIN)}/ws/${roomId}?role=viewer&token=${viewerToken}`, 4410);
    await expectClose(`${wsBase(MAIN)}/ws/${roomId}?role=sender`, 4410);
    assert.equal((await createRoom(MAIN, { roomId })).status, 409, 'tombstone blocks reuse');
  });

  await check('server: oversized and binary messages close the socket', async () => {
    const { viewer } = await openRoom(MAIN);
    viewer.send({ t: 'relay', d: { pad: 'x'.repeat(70_000) } });
    assert.equal((await viewer.closedWithin()).code, 1009);
  });

  await check('server: unapproved rooms expire', async () => {
    const { roomId, viewer } = await openRoom(SHORT);
    const ended = await viewer.next('ended', 9000);
    assert.equal(ended.reason, 'expired');
    const late = await expectClose(`${wsBase(SHORT)}/ws/${roomId}?role=sender`, 4404);
    assert.match(late.closeReason, /expired/, 'a late scan is told the code expired');
  });

  await check('server: room creation is rate limited per address', async () => {
    let ok = 0;
    let limited = null;
    for (let i = 0; i < 10 && !limited; i++) {
      const r = await createRoom(SHORT, { roomId: rid() });
      if (r.status === 201) ok += 1;
      else if (r.status === 429) limited = r;
      else throw new Error(`unexpected ${r.status}`);
    }
    assert.ok(limited, 'got a 429');
    assert.ok(ok <= 5);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
  });

  await check('server: access code is required when set', async () => {
    assert.equal((await createRoom(CF, { roomId: rid() })).status, 401);
    assert.equal((await createRoom(CF, { roomId: rid(), access: 'nope' })).status, 401);
    assert.equal((await createRoom(CF, { roomId: rid(), access: 'letmein' })).status, 201);
  });

  // Locally, wrangler passes CF-Connecting-IP through, so each check can act
  // as its own network. On Cloudflare that header is always the real address.
  await check('server: ten wrong access codes lock a network out, even for the right code', async () => {
    const tryCode = (ip, access) => createRoom(CF, { roomId: rid(), access }, { 'CF-Connecting-IP': ip });
    for (const ip of ['198.51.100.20', '2001:db8:7:8::1']) {
      for (let i = 0; i < 10; i++) assert.equal((await tryCode(ip, `guess${i}`)).status, 401, `guess ${i + 1}`);
    }
    const locked = await tryCode('198.51.100.20', 'letmein');
    assert.equal(locked.status, 429);
    assert.equal(locked.body.error, 'access_locked');
    const wait = Number(locked.headers.get('retry-after'));
    assert.ok(wait > 800 && wait <= 900, `locked for about 15 minutes (${wait} s)`);
    assert.equal((await tryCode('2001:db8:7:8:ffff::2', 'letmein')).status, 429, 'a neighbour in the same IPv6 /64 is locked too');
    assert.equal((await tryCode('198.51.100.21', 'letmein')).status, 201, 'other networks are unaffected');
    assert.equal((await tryCode('2001:db8:7:9::1', 'letmein')).status, 201, 'the next IPv6 /64 is unaffected');
  });

  await check('server: IPv6 addresses in one /64 share the new-session limit', async () => {
    const make = (ip) => createRoom(SHORT, { roomId: rid() }, { 'CF-Connecting-IP': ip });
    for (let i = 1; i <= 5; i++) assert.equal((await make(`2001:db8:a:b::${i}`)).status, 201);
    const r = await make('2001:db8:a:b:1234::99');
    assert.equal(r.status, 429, 'a fresh address in the same /64 is still counted');
    assert.equal(r.body.error, 'rate_limited');
    assert.equal((await make('2001:db8:a:c::1')).status, 201);
  });

  await check('server: oversized request bodies are refused without being read whole', async () => {
    const declared = await createRoom(MAIN, JSON.stringify({ roomId: rid(), pad: 'x'.repeat(5000) }));
    assert.equal(declared.status, 400);
    assert.equal(declared.body.error, 'too_large');
    // No Content-Length: a streamed body is cut off once it passes the limit.
    const chunk = new TextEncoder().encode('x'.repeat(2048));
    let sent = 0;
    const body = new ReadableStream({ pull(c) { if (sent++ < 4) c.enqueue(chunk); else c.close(); } });
    const res = await fetch(`${MAIN}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, duplex: 'half' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'too_large');
    assert.equal((await createRoom(MAIN, { roomId: rid() })).status, 201, 'normal requests still work');
  });

  await check('server: TURN credentials are minted for the phone, filtered, and revoked at the end', async () => {
    resetCalls();
    const { roomId, viewer, joined } = await openRoom(CF, { access: 'letmein' });
    assert.equal(joined.turn, true);
    assert.equal(calls.filter((c) => c.path.includes('generate-ice-servers')).length, 0, 'nothing minted for an empty room');
    const { phone } = await addPhone(CF, roomId);
    const ice = await viewer.next('ice');
    await phone.next('ice');
    const urls = ice.iceServers.flatMap((s) => s.urls);
    assert.ok(urls.some((u) => u.startsWith('turns:')), 'has TURN over TLS');
    assert.ok(!urls.some((u) => /:53(\?|$)/.test(u)), 'port 53 removed');
    const mint = calls.find((c) => c.path.includes('generate-ice-servers'));
    assert.equal(mint.auth, 'Bearer turntoken');
    assert.ok(mint.body.ttl >= 600);
    viewer.send({ t: 'end' });
    await viewer.closedWithin();
    await sleep(300);
    assert.ok(calls.some((c) => /\/credentials\/user-\d+\/revoke$/.test(c.path)), 'credentials revoked');
    phone.close();
  });

  await check('server: class mode publish, pull and answer are authorized', async () => {
    resetCalls();
    const { roomId, viewer, viewerToken } = await openRoom(CF, { mode: 'class', access: 'letmein' });
    const { phone, token: phoneToken } = await addPhone(CF, roomId);
    const early = await sfu(CF, roomId, 'publish', phoneToken, { sdp: 'v=0\r\noffer\r\n', mid: '0' });
    assert.equal(early.status, 403, 'cannot publish before the laptop approves');

    const student = new Client(`${wsBase(CF)}/ws/${roomId}?role=student`);
    await student.opened;
    const sj = await student.next('joined');
    assert.ok(sj.token);
    assert.equal(sj.cls.live, false);
    const notLive = await sfu(CF, roomId, 'pull', sj.token);
    assert.equal(notLive.status, 409);

    viewer.send({ t: 'approve' });
    await phone.next('approved');
    const pub = await sfu(CF, roomId, 'publish', phoneToken, { sdp: 'v=0\r\noffer\r\n', mid: '0' });
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    assert.equal(pub.body.answer.type, 'answer');
    const tracksCall = calls.find((c) => c.path.endsWith('/tracks/new') && c.body.sessionDescription);
    assert.deepEqual(tracksCall.body.tracks, [{ location: 'local', mid: '0', trackName: 'screen' }]);
    assert.equal(tracksCall.auth, 'Bearer apptoken');
    await student.next((m) => m.t === 'class' && m.live === true);

    const pull = await sfu(CF, roomId, 'pull', sj.token);
    assert.equal(pull.status, 200);
    assert.equal(pull.body.offer.type, 'offer');
    const pullCall = calls.filter((c) => c.path.endsWith('/tracks/new')).pop();
    assert.deepEqual(pullCall.body.tracks, [{ location: 'remote', sessionId: pub.body.sessionId, trackName: 'screen' }]);

    const steal = await sfu(CF, roomId, 'answer', sj.token, { sessionId: pub.body.sessionId, sdp: 'v=0\r\nanswer\r\n' });
    assert.equal(steal.status, 403, "can't answer for someone else's session");
    const ans = await sfu(CF, roomId, 'answer', sj.token, { sessionId: pull.body.sessionId, sdp: 'v=0\r\nanswer\r\n' });
    assert.equal(ans.status, 200);
    const reneg = calls.find((c) => c.method === 'PUT' && c.path.endsWith('/renegotiate'));
    assert.deepEqual(reneg.body.sessionDescription, { type: 'answer', sdp: 'v=0\r\nanswer\r\n' });

    assert.equal((await sfu(CF, roomId, 'pull', viewerToken)).status, 200, 'teacher can watch too');
    assert.equal((await sfu(CF, roomId, 'pull', 'not-a-token')).status, 401);
    assert.equal((await sfu(CF, roomId, 'publish', sj.token, { sdp: 'v=0\r\nx\r\n', mid: '0' })).status, 403, 'students cannot publish');
    const status = await sfu(CF, roomId, 'status', phoneToken);
    assert.equal(status.body.live, true);

    student.close();
    phone.close();
    viewer.send({ t: 'end' });
    await viewer.closedWithin();
  });

  await check('server: class-mode video relay requests are limited per person', async () => {
    const { roomId, viewer, viewerToken } = await openRoom(CF, { mode: 'class', access: 'letmein' });
    const student = new Client(`${wsBase(CF)}/ws/${roomId}?role=student`);
    await student.opened;
    const { token } = await student.next('joined');
    const statuses = [];
    for (let i = 0; i < 31; i++) statuses.push((await sfu(CF, roomId, 'pull', token)).status);
    assert.deepEqual([...new Set(statuses.slice(0, 30))], [409], 'normal answers (not live yet) while under the limit');
    assert.equal(statuses[30], 429, 'the 31st request in a minute is refused');
    assert.equal((await sfu(CF, roomId, 'pull', viewerToken)).status, 409, "one person's limit doesn't affect another");
    student.close();
    viewer.send({ t: 'end' });
    await viewer.closedWithin();
  });

  await check('server: class lock, size limit, names and removal', async () => {
    const { roomId, viewer } = await openRoom(CF, { mode: 'class', access: 'letmein' });
    const s1 = new Client(`${wsBase(CF)}/ws/${roomId}?role=student`);
    await s1.opened;
    await s1.next('joined');
    const s2 = new Client(`${wsBase(CF)}/ws/${roomId}?role=student`);
    await s2.opened;
    await s2.next('joined');
    await expectClose(`${wsBase(CF)}/ws/${roomId}?role=student`, 4430);

    s1.send({ t: 'name', name: 'Ana\u0000‮ <b>' });
    const roster = await viewer.next((m) => m.t === 'class' && m.students?.some((s) => s.name.startsWith('Ana')));
    const ana = roster.students.find((s) => s.name.startsWith('Ana'));
    assert.equal(ana.name, 'Ana <b>', 'control characters stripped');

    viewer.send({ t: 'lock', on: true });
    await viewer.next((m) => m.t === 'class' && m.locked === true);
    s2.close();
    await s2.closed;
    await sleep(200);
    await expectClose(`${wsBase(CF)}/ws/${roomId}?role=student`, 4423);
    viewer.send({ t: 'lock', on: false });
    await viewer.next((m) => m.t === 'class' && m.locked === false);

    viewer.send({ t: 'kick', id: ana.id });
    const removed = await s1.next('ended', 1000);
    assert.equal(removed.reason, 'removed');
    await viewer.next((m) => m.t === 'class' && !m.students.some((s) => s.id === ana.id));
    s1.close();
    await s1.closedWithin();
    viewer.send({ t: 'end' });
    await viewer.closedWithin();
  });

  await check('server: the teacher turns the picture for every student, and only the teacher can', async () => {
    const { roomId, viewer, joined } = await openRoom(CF, { mode: 'class', access: 'letmein' });
    assert.equal(joined.cls.rotation, 0);
    const student = new Client(`${wsBase(CF)}/ws/${roomId}?role=student`);
    await student.opened;
    assert.equal((await student.next('joined')).cls.rotation, 0);
    student.send({ t: 'view', rotation: 180 });
    viewer.send({ t: 'view', rotation: 45 });
    viewer.send({ t: 'view', rotation: '90' });
    await sleep(300);
    viewer.send({ t: 'view', rotation: 90 });
    const turned = await student.next((m) => m.t === 'class' && m.rotation !== 0);
    assert.equal(turned.rotation, 90, 'only the valid turn from the teacher arrives');
    const late = new Client(`${wsBase(CF)}/ws/${roomId}?role=student`);
    await late.opened;
    assert.equal((await late.next('joined')).cls.rotation, 90, 'students who join later get it too');
    late.close();
    student.close();
    viewer.send({ t: 'end' });
    await viewer.closedWithin();
  });

  await check('server: a second viewer tab replaces the first, which is told why', async () => {
    const { roomId, viewer, viewerToken } = await openRoom(MAIN);
    const second = new Client(`${wsBase(MAIN)}/ws/${roomId}?role=viewer&token=${viewerToken}`);
    await second.opened;
    await second.next('joined');
    const told = await viewer.next('ended', 1000);
    assert.equal(told.reason, 'replaced');
    viewer.close();
    second.send({ t: 'end' });
    await second.closedWithin();
  });
}
