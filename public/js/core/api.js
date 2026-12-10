// Small wrappers around the Worker's HTTP API.

async function readBody(res) {
  try {
    return await res.json();
  } catch {
    return {};
  }
}

export async function getConfig() {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    return await res.json();
  } catch {
    return { offline: true, accessRequired: false, turn: false, classMode: false };
  }
}

export async function createRoom({ roomId, mode, access }) {
  try {
    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId, mode, access: access || '' }),
    });
    return { status: res.status, ok: res.ok, ...(await readBody(res)) };
  } catch {
    return { status: 0, ok: false, error: 'offline' };
  }
}

export async function sfuCall(roomId, op, token, payload = {}) {
  try {
    const res = await fetch(`/api/sfu/${roomId}/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
    return { status: res.status, ok: res.ok, ...(await readBody(res)) };
  } catch {
    return { status: 0, ok: false, error: 'offline' };
  }
}
