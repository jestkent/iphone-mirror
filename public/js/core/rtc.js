// WebRTC helpers: quality presets, codec preference, stats.

export const PRESETS = {
  sharp: {
    label: 'Sharp',
    hint: 'Best for text',
    maxBitrate: 8_000_000,
    maxFramerate: 30,
    scale: 1,
    degradation: 'maintain-resolution',
    contentHint: 'detail',
  },
  smooth: {
    label: 'Smooth',
    hint: 'Best for motion',
    maxBitrate: 10_000_000,
    maxFramerate: 60,
    scale: 1,
    degradation: 'maintain-framerate',
    contentHint: 'motion',
  },
  saver: {
    label: 'Saver',
    hint: 'Slow networks',
    maxBitrate: 2_000_000,
    maxFramerate: 30,
    scale: 2,
    degradation: 'balanced',
    contentHint: 'detail',
  },
};

export function presetName(name) {
  return PRESETS[name] ? name : 'sharp';
}

const AUX = /^video\/(rtx|red|ulpfec|flexfec)/i;

// Prefer H.264 (hardware encoded on iPhone, hardware decoded on nearly every
// laptop) or force VP8 (class mode, where frames are encrypted by us and VP8
// keeps the packetizer happy). Returns the codec order it set, or null.
export function preferCodecs(transceiver, mode) {
  if (typeof transceiver?.setCodecPreferences !== 'function') return null;
  const sources = [
    () => RTCRtpReceiver.getCapabilities?.('video')?.codecs,
    () => RTCRtpSender.getCapabilities?.('video')?.codecs,
  ];
  for (const source of sources) {
    const codecs = source() || [];
    if (!codecs.length) continue;
    const aux = codecs.filter((c) => AUX.test(c.mimeType));
    let primary;
    if (mode === 'vp8') {
      primary = codecs.filter((c) => /^video\/vp8$/i.test(c.mimeType));
    } else {
      const h264 = codecs.filter((c) => /^video\/h264$/i.test(c.mimeType));
      const others = codecs.filter((c) => !/^video\/h264$/i.test(c.mimeType) && !AUX.test(c.mimeType));
      primary = [...h264, ...others];
    }
    if (!primary.length) continue;
    try {
      transceiver.setCodecPreferences([...primary, ...aux]);
      return primary.map((c) => c.mimeType.replace('video/', ''));
    } catch {
      /* try the next capability list */
    }
  }
  return null;
}

export async function applyPreset(sender, track, name, overrides = {}) {
  const p = { ...PRESETS[presetName(name)], ...overrides };
  if (track) {
    try { track.contentHint = p.contentHint; } catch { /* unsupported */ }
    try { await track.applyConstraints({ frameRate: { max: p.maxFramerate } }); } catch { /* ignore */ }
  }
  if (!sender?.getParameters) return;
  const params = sender.getParameters();
  if (!params.encodings || !params.encodings.length) params.encodings = [{}];
  const enc = params.encodings[0];
  enc.maxBitrate = p.maxBitrate;
  enc.maxFramerate = p.maxFramerate;
  enc.scaleResolutionDownBy = p.scale;
  try {
    params.degradationPreference = p.degradation;
    await sender.setParameters(params);
  } catch {
    try {
      delete params.degradationPreference;
      await sender.setParameters(params);
    } catch (err) {
      console.warn('setParameters failed', err);
    }
  }
}

export function sendEncodingFor(name, overrides = {}) {
  const p = { ...PRESETS[presetName(name)], ...overrides };
  return { maxBitrate: p.maxBitrate, maxFramerate: p.maxFramerate, scaleResolutionDownBy: p.scale };
}

// Ask the receiver to play frames as soon as they can be decoded.
export function lowLatency(receiver, on = true) {
  if (!receiver) return;
  try {
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = on ? 0 : 120;
    else if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = on ? 0 : 0.12;
  } catch { /* ignore */ }
}

export function describePath(local, remote) {
  if (!local || !remote) return { kind: 'unknown', label: 'Connecting' };
  if (local.candidateType === 'relay' || remote.candidateType === 'relay') {
    const proto = (local.relayProtocol || local.protocol || '').toUpperCase();
    return { kind: 'relay', label: 'Relayed', detail: `TURN ${proto}`.trim() };
  }
  if (local.candidateType === 'host' && remote.candidateType === 'host') {
    return { kind: 'direct', label: 'Direct', detail: 'Same network' };
  }
  return { kind: 'direct', label: 'Direct', detail: 'Across networks' };
}

function selectedPair(report) {
  let pair = null;
  report.forEach((s) => {
    if (s.type === 'transport' && s.selectedCandidatePairId) pair = report.get(s.selectedCandidatePairId) || pair;
  });
  if (!pair) {
    report.forEach((s) => {
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.selected || s.nominated)) pair = pair || s;
    });
  }
  return pair;
}

// Samples receive-side stats once per call and works out rates.
export class InboundStats {
  constructor(pc) {
    this.pc = pc;
    this.prev = null;
  }

  async sample() {
    const report = await this.pc.getStats();
    let inbound = null;
    report.forEach((s) => {
      if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) inbound = s;
    });
    const pair = selectedPair(report);
    const local = pair ? report.get(pair.localCandidateId) : null;
    const remote = pair ? report.get(pair.remoteCandidateId) : null;
    const codec = inbound?.codecId ? report.get(inbound.codecId) : null;
    const out = {
      at: performance.now(),
      path: describePath(local, remote),
      protocol: local?.protocol || '',
      rttMs: pair?.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null,
      codec: codec?.mimeType?.replace('video/', '') || '',
      decoder: inbound?.decoderImplementation || '',
      hwDecoder: inbound?.powerEfficientDecoder,
      width: inbound?.frameWidth || 0,
      height: inbound?.frameHeight || 0,
      fps: inbound?.framesPerSecond ?? null,
      framesDecoded: inbound?.framesDecoded ?? 0,
      framesDropped: inbound?.framesDropped ?? 0,
      freezeCount: inbound?.freezeCount ?? 0,
      freezeSec: inbound?.totalFreezesDuration ?? 0,
      packetsLost: inbound?.packetsLost ?? 0,
      packetsReceived: inbound?.packetsReceived ?? 0,
      bitrate: null,
      lossPct: null,
      jitterBufferMs: null,
      processingMs: null,
    };
    if (inbound?.jitterBufferEmittedCount) {
      out.jitterBufferMs = (inbound.jitterBufferDelay / inbound.jitterBufferEmittedCount) * 1000;
    }
    if (this.prev && inbound) {
      const dt = (inbound.timestamp - this.prev.timestamp) / 1000;
      if (dt > 0) out.bitrate = (8 * (inbound.bytesReceived - this.prev.bytesReceived)) / dt;
      const lost = inbound.packetsLost - this.prev.packetsLost;
      const got = inbound.packetsReceived - this.prev.packetsReceived;
      if (lost + got > 0) out.lossPct = Math.max(0, (100 * lost) / (lost + got));
      const frames = inbound.framesDecoded - this.prev.framesDecoded;
      if (frames > 0 && inbound.totalProcessingDelay != null && this.prev.totalProcessingDelay != null) {
        out.processingMs = ((inbound.totalProcessingDelay - this.prev.totalProcessingDelay) / frames) * 1000;
      }
      if (out.fps == null && dt > 0) out.fps = frames / dt;
    }
    if (inbound) this.prev = inbound;
    return out;
  }
}

// Rough glass-to-glass estimate from stats: half the round trip, plus time
// spent buffering and decoding, plus about one frame to reach the screen.
export function estimateDelay(s) {
  if (!s || s.rttMs == null) return null;
  const pipeline = s.processingMs ?? s.jitterBufferMs ?? 0;
  const frame = s.fps ? 1000 / Math.max(15, s.fps) : 17;
  return s.rttMs / 2 + pipeline + frame;
}

export async function outboundSummary(pc) {
  const report = await pc.getStats();
  let out = null;
  report.forEach((s) => {
    if (s.type === 'outbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) out = s;
  });
  if (!out) return null;
  const codec = out.codecId ? report.get(out.codecId) : null;
  return {
    codec: codec?.mimeType?.replace('video/', '') || '',
    encoder: out.encoderImplementation || '',
    hwEncoder: out.powerEfficientEncoder,
    width: out.frameWidth || 0,
    height: out.frameHeight || 0,
    fps: out.framesPerSecond ?? null,
    limit: out.qualityLimitationReason || 'none',
    targetBitrate: out.targetBitrate ?? null,
  };
}
