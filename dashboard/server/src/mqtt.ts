import type { Server } from 'http';
import { generate, parser, Packet } from 'mqtt-packet';
import { WebSocket, WebSocketServer } from 'ws';
import { config } from './config';
import type { ServerResult } from './aggregator';
import { isNewer, latestCoolifyVersion } from './updates';
import { isPhoneboxTopic, onPhoneboxValue, phoneboxEnabled, phoneboxValue, sameSecret } from './phoneboxFeed';

// --- Read-only MQTT feed, for panels that hold a connection (PhoneBox) ---
// MQTT 3.1.1 over WebSocket on /mqtt of the dashboard's own address, so the
// proxy's HTTPS covers it. The password is PUBLIC_API_KEY, with any user
// name; without the key the feed is off. This is not a general broker: a
// client can only subscribe (QoS 0) to TOPIC, and one that publishes or
// breaks the protocol is disconnected. A client whose password is
// PHONEBOX_READ_KEY may also subscribe to the private phonebox/<key> topics.
const TOPIC = 'telemetry/servers';
const VALUE_TTL_SECONDS = 180; // the panel says "no data" after this long without an update
const MAX_CLIENTS = 20;
const LOGIN_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_MS = 15 * 60_000; // for a client that asks for no keep-alive

const subscribers = new Map<WebSocket, Set<string>>(); // the topics of each client
let latest: string | null = null;

function send(socket: WebSocket, packet: Packet): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(generate(packet));
}

function sendValue(socket: WebSocket, topic: string, payload: string | null, retain: boolean): void {
  if (payload !== null) send(socket, { cmd: 'publish', topic, payload, qos: 0, dup: false, retain });
}

function broadcast(topic: string, payload: string): void {
  for (const [socket, topics] of subscribers) if (topics.has(topic)) sendValue(socket, topic, payload, false);
}

function handleClient(socket: WebSocket): void {
  let loggedIn = false;
  let maySeePrivate = false;
  const topics = new Set<string>();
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
      const password = packet.password ?? '';
      maySeePrivate = phoneboxEnabled && sameSecret(password, config.phoneboxReadKey);
      const returnCode = !supported ? 1 : maySeePrivate || sameSecret(password, config.publicApiKey) ? 0 : 4;
      send(socket, { cmd: 'connack', returnCode, sessionPresent: false });
      if (returnCode !== 0) return socket.close();
      loggedIn = true;
      idleMs = packet.keepalive ? packet.keepalive * 1500 : DEFAULT_IDLE_MS;
      return alive();
    }
    alive();
    switch (packet.cmd) {
      case 'subscribe': {
        const allowed = (topic: string) => topic === TOPIC || (maySeePrivate && isPhoneboxTopic(topic));
        const granted = packet.subscriptions.map((s) => (allowed(s.topic) ? 0 : 128));
        send(socket, { cmd: 'suback', messageId: packet.messageId, granted });
        for (const { topic } of packet.subscriptions) {
          if (!allowed(topic)) continue;
          topics.add(topic);
          sendValue(socket, topic, topic === TOPIC ? latest : phoneboxValue(topic), true);
        }
        subscribers.set(socket, topics);
        return;
      }
      case 'unsubscribe':
        for (const topic of packet.unsubscriptions) topics.delete(topic);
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
  if (!config.publicApiKey && !phoneboxEnabled) return;
  onPhoneboxValue(broadcast);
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
  if (!config.publicApiKey && !phoneboxEnabled) return;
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
  broadcast(TOPIC, latest);
}
