// Class mode sends video through Cloudflare's SFU, which forwards packets to
// every student. A plain SFU can see the video, so we encrypt each encoded
// frame ourselves (AES-GCM) before it leaves the phone and decrypt it in the
// student's browser. The SFU only ever forwards ciphertext.

let worker = null;
let statsListener = null;

function getWorker() {
  if (!worker) {
    worker = new Worker('/js/e2ee-worker.js');
    worker.addEventListener('message', (e) => {
      if (e.data?.type === 'stats') statsListener?.(e.data);
    });
  }
  return worker;
}

export function frameCryptoSupport() {
  if (typeof window.RTCRtpScriptTransform === 'function') return 'script-transform';
  if (typeof window.RTCRtpSender !== 'undefined' && typeof RTCRtpSender.prototype.createEncodedStreams === 'function') {
    return 'encoded-streams';
  }
  return null;
}

// Older Chrome needs this flag on the peer connection to allow
// createEncodedStreams().
export function peerConfigExtras() {
  return frameCryptoSupport() === 'encoded-streams' ? { encodedInsertableStreams: true } : {};
}

export function setFrameKey(rawKey) {
  getWorker().postMessage({ type: 'key', key: rawKey });
}

export function onFrameStats(fn) {
  statsListener = fn;
  getWorker();
}

export function attachFrameCrypto(senderOrReceiver, op) {
  const w = getWorker();
  const mode = frameCryptoSupport();
  if (mode === 'script-transform') {
    senderOrReceiver.transform = new RTCRtpScriptTransform(w, { op });
    return true;
  }
  if (mode === 'encoded-streams') {
    const { readable, writable } = senderOrReceiver.createEncodedStreams();
    w.postMessage({ type: 'streams', op, readable, writable }, [readable, writable]);
    return true;
  }
  return false;
}
