// A stand-in for Cloudflare's Realtime API (TURN + SFU), so the server's
// class-mode and TURN code paths can be exercised locally. It records every
// call so tests can check exactly what the Worker sent.
import http from 'node:http';

export const calls = [];
let sessions = 0;
let users = 0;

export function resetCalls() {
  calls.length = 0;
}

export function startMockCf(port) {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    calls.push({ method: req.method, path: req.url, auth: req.headers.authorization || '', body });
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(obj === undefined ? '' : JSON.stringify(obj));
    };
    const p = req.url;
    if (req.method === 'POST' && /^\/v1\/turn\/keys\/[^/]+\/credentials\/generate-ice-servers$/.test(p)) {
      users += 1;
      return send(201, {
        iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
          {
            urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:53?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'],
            username: `user-${users}`,
            credential: 'secret',
          },
        ],
      });
    }
    if (req.method === 'POST' && /\/credentials\/[^/]+\/revoke$/.test(p)) {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'POST' && /^\/v1\/apps\/[^/]+\/sessions\/new$/.test(p)) {
      sessions += 1;
      return send(201, { sessionId: `sess-${sessions}` });
    }
    if (req.method === 'POST' && /\/tracks\/new$/.test(p)) {
      if (body?.sessionDescription) {
        return send(200, { sessionDescription: { type: 'answer', sdp: 'v=0\r\nmock-answer\r\n' }, tracks: body.tracks });
      }
      return send(200, {
        requiresImmediateRenegotiation: true,
        sessionDescription: { type: 'offer', sdp: 'v=0\r\nmock-offer\r\n' },
        tracks: (body?.tracks || []).map((t) => ({ ...t, mid: '0' })),
      });
    }
    if (req.method === 'PUT' && /\/renegotiate$/.test(p)) return send(200, {});
    if (req.method === 'GET' && /^\/v1\/apps\/[^/]+\/sessions\/[^/]+$/.test(p)) {
      return send(200, { tracks: [{ location: 'local', mid: '0', trackName: 'screen', status: 'active' }] });
    }
    return send(404, { errorCode: 'not_found', errorDescription: 'mock' });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
