import type { Server } from 'http';
import { timingSafeEqual } from 'crypto';
import { generate, parser, Packet } from 'mqtt-packet';
import { WebSocket, WebSocketServer } from 'ws';
import { config } from './config';
import type { ServerResult } from './aggregator';
import { isNewer, latestCoolifyVersion } from './updates';

// --- Read-only MQTT feed, for panels that hold a connection (PhoneBox) ---
// MQTT 3.1.1 over WebSocket on /mqtt of the dashboard's own address, so the
// proxy's HTTPS covers it. The password is PUBLIC_API_KEY, with any user
// name; without the key the feed is off. This is not a general broker: a
// client can only subscribe (QoS 0) to TOPIC, and one that publishes or
// breaks the protocol is disconnected.
const TOPIC = 'telemetry/servers';
const VALUE_TTL_SECONDS = 180; // the panel says "no data" after this long without an update
const MAX_CLIENTS = 20;
const LOGIN_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_MS = 15 * 60_000; // for a client that asks for no keep-alive

const subscribers = new Set<WebSocket>();
let latest: string | null = null;

function send(socket: WebSocket, packet: Packet): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(generate(packet));
}

function sendLatest(socket: WebSocket, retain: boolean): void {
  if (latest !== null) send(socket, { cmd: 'publish', topic: TOPIC, payload: latest, qos: 0, dup: false, retain });
}

function passwordOk(password: unknown): boolean {
  const provided = Buffer.isBuffer(password) ? password : Buffer.from(typeof password === 'string' ? password : '');
  const expected = Buffer.from(config.publicApiKey);
  return expected.length > 0 && provided.length === expected.length && timingSafeEqual(provided, expected);
}

function handleClient(socket: WebSocket): void {
  let loggedIn = false;
  let idleMs = LOGIN_TIMEOUT_MS;
  let idle = setTimeout(() => socket.terminate(), idleMs);
  const alive = () => {
    clearTimeout(idle);
    idle = setTimeout(() => socket.terminate(), idleMs);
  };

  const packets = parser();
  packets.on('error', () => socket.terminate());
  packets.on('packet', (packet: Packet) => {
    if (!loggedIn) {
      if (packet.cmd !== 'connect') return socket.terminate();
      const supported = packet.protocolVersion === 4;
      const returnCode = !supported ? 1 : passwordOk(packet.password) ? 0 : 4;
      send(socket, { cmd: 'connack', returnCode, sessionPresent: false });
      if (returnCode !== 0) return socket.close();
      loggedIn = true;
      idleMs = packet.keepalive ? packet.keepalive * 1500 : DEFAULT_IDLE_MS;
      return alive();
    }
    alive();
    switch (packet.cmd) {
      case 'subscribe': {
        const granted = packet.subscriptions.map((s) => (s.topic === TOPIC ? 0 : 128));
        send(socket, { cmd: 'suback', messageId: packet.messageId, granted });
        if (granted.includes(0)) {
          subscribers.add(socket);
          sendLatest(socket, true);
        }
        return;
      }
      case 'unsubscribe':
        if (packet.unsubscriptions.includes(TOPIC)) subscribers.delete(socket);
        return send(socket, { cmd: 'unsuback', messageId: packet.messageId, granted: [] });
      case 'pingreq':
        return send(socket, { cmd: 'pingresp' });
      default: // disconnect, or something this feed does not offer
        return socket.close();
    }
  });

  socket.on('message', (data, isBinary) => {
    if (!isBinary) return socket.terminate();
    try {
      packets.parse(data as Buffer);
    } catch {
      socket.terminate();
    }
  });
  socket.on('error', () => socket.terminate());
  socket.on('close', () => {
    clearTimeout(idle);
    subscribers.delete(socket);
  });
}

export function startMqtt(server: Server): void {
  if (!config.publicApiKey) return;
  const wss = new WebSocketServer({
    server,
    path: '/mqtt',
    maxPayload: 16 * 1024,
    perMessageDeflate: false,
    handleProtocols: (protocols) => (protocols.has('mqtt') ? 'mqtt' : false),
  });
  wss.on('error', (err) => console.error('[mqtt]', err.message));
  wss.on('connection', (socket) => {
    if (wss.clients.size > MAX_CLIENTS) return socket.terminate();
    handleClient(socket);
  });
  console.log('[coolify-telemetry-dashboard] MQTT feed: enabled on /mqtt');
}

export async function publishServers(results: ServerResult[]): Promise<void> {
  if (!config.publicApiKey) return;
  const newest = await latestCoolifyVersion();
  const servers = results.map((r) => ({
    name: r.configuredName,
    ok: r.ok,
    cpu: { percent: r.data?.cpu?.percent ?? null },
    ram: { percent: r.data?.memory?.usedPercent ?? null, used: r.data?.memory?.usedBytes ?? null, total: r.data?.memory?.totalBytes ?? null },
    disk: { percent: r.data?.disk?.usedPercent ?? null, used: r.data?.disk?.usedBytes ?? null, total: r.data?.disk?.totalBytes ?? null },
    host: {
      os: r.data?.host?.os ?? null,
      uptimeSeconds: r.data?.host?.uptimeSeconds ?? null,
      load1: r.data?.host?.load1 ?? null,
      cpuCount: r.data?.host?.cpuCount ?? null,
      rebootRequired: r.data?.host?.rebootRequired ?? null,
    },
    updates: {
      system: r.data?.host?.updates?.total ?? null,
      security: r.data?.host?.updates?.security ?? null,
      coolify: isNewer(newest, r.data?.host?.coolifyVersion ?? null),
      coolifyVersion: r.data?.host?.coolifyVersion ?? null,
      coolifyLatest: newest,
    },
  }));
  latest = JSON.stringify({ ttl: VALUE_TTL_SECONDS, servers });
  for (const socket of subscribers) sendLatest(socket, false);
}
