import http from 'k6/http';
import ws from 'k6/ws';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://gateway:8080';
const WS_BASE_URL = __ENV.WS_BASE_URL || 'ws://gateway:8080';
const API_KEY = __ENV.BENCH_API_KEY || 'cb_live_bench_chatterbetter_k6_2026';

const wsAckLatency = new Trend('ws_ack_latency_ms', true);
const wsAcksTotal = new Counter('ws_acks_total');
const wsStreamOk = new Rate('ws_stream_ok');

export const options = {
  stages: [
    { duration: '10s', target: 500 },
    { duration: '15s', target: 500 },
    { duration: '5s', target: 0 },
  ],
  thresholds: {
    ws_ack_latency_ms: ['p(95)<50'],
    ws_stream_ok: ['rate>0.99'],
  },
};

function buildBinaryPCMFrame(seqId, startMs) {
  // 8-byte little-endian header [seq_id uint32][start_ms uint32] + 6,400 bytes (200ms @ 16kHz mono PCM16)
  const buf = new ArrayBuffer(6408);
  const view = new DataView(buf);
  view.setUint32(0, seqId, true);
  view.setUint32(4, startMs, true);
  return buf;
}

function rewriteWsUrl(rawUrl) {
  const pathIdx = rawUrl.indexOf('/v1/');
  if (pathIdx === -1) return rawUrl;
  return `${WS_BASE_URL}${rawUrl.slice(pathIdx)}`;
}

export default function () {
  const createRes = http.post(
    `${BASE_URL}/v1/calls`,
    JSON.stringify({
      agent_name: `k6-vu-${__VU}`,
      language: 'hi-en',
      mode: 'audio_pcm',
      external_ref: `K6-${__VU}-${__ITER}`,
    }),
    {
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        'Content-Type': 'application/json',
      },
    }
  );

  const createdOk = check(createRes, {
    'POST /v1/calls -> 201': (r) => r.status === 201,
  });
  if (!createdOk) {
    wsStreamOk.add(false);
    return;
  }

  const wsUrl = rewriteWsUrl(createRes.json('ws_url'));
  const targetFrames = 10;
  let ackCount = 0;

  const res = ws.connect(wsUrl, {}, function (socket) {
    const sentAt = new Map();
    let seq = 0;

    socket.on('open', function () {
      const sendNext = () => {
        seq += 1;
        const startMs = (seq - 1) * 200;
        sentAt.set(seq, Date.now());
        socket.sendBinary(buildBinaryPCMFrame(seq, startMs));
      };

      sendNext();
      const iv = socket.setInterval(function () {
        if (seq >= targetFrames) {
          socket.clearInterval(iv);
          return;
        }
        sendNext();
      }, 250);

      socket.setTimeout(function () {
        socket.close(1000);
      }, targetFrames * 250 + 500);
    });

    socket.on('message', function (raw) {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (_err) {
        return;
      }
      if (msg.type === 'ack') {
        const started = sentAt.get(msg.seq_id);
        if (started !== undefined) {
          wsAckLatency.add(Date.now() - started);
          sentAt.delete(msg.seq_id);
        }
        ackCount += 1;
        wsAcksTotal.add(1);
        if (ackCount >= targetFrames) {
          socket.close(1000);
        }
      }
    });

    socket.on('error', function () {
      socket.close();
    });
  });

  const streamSuccess =
    check(res, { 'WS upgrade 101': (r) => r && r.status === 101 }) &&
    ackCount === targetFrames;
  wsStreamOk.add(streamSuccess);
}
