import express, { Router } from 'express';
import { timingSafeEqual } from 'crypto';
import { config } from './config';

// --- Private values for PhoneBox: open tasks of Plan and Microsoft To Do, Orca agents ---
// The services in phonebox-feed post each value here; mqtt.ts hands it to clients
// that logged in with PHONEBOX_READ_KEY, on the topic phonebox/<key>. Values
// stay in memory only, never in a file or a log, and disappear after their ttl.
const TOPIC_PREFIX = 'phonebox/';
const KEY = /^((plan-tasks|ms-todo)\.[A-Za-z0-9_.-]{1,53}|orca-server)$/;
const MAX_BYTES = 64 * 1024; // PhoneBox takes no larger value
const MAX_VALUES = 64;
const DEFAULT_TTL_SECONDS = 180;
const MIN_KEY_LENGTH = 32;

const values = new Map<string, { payload: string; expiresAt: number }>();
let onValue: (topic: string, payload: string) => void = () => {};

export function sameSecret(provided: string | Buffer, expected: string): boolean {
  const a = Buffer.from(provided as string);
  const b = Buffer.from(expected);
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

const { phoneboxPublishKey: publishKey, phoneboxReadKey: readKey } = config;
export const phoneboxEnabled =
  publishKey.length >= MIN_KEY_LENGTH &&
  readKey.length >= MIN_KEY_LENGTH &&
  new Set([publishKey, readKey, config.publicApiKey]).size === 3;
if (!phoneboxEnabled && (publishKey || readKey)) {
  console.error(`[phonebox] off: PHONEBOX_PUBLISH_KEY and PHONEBOX_READ_KEY must both be set, be at least ${MIN_KEY_LENGTH} characters and differ from each other and from PUBLIC_API_KEY`);
}

export const isPhoneboxTopic = (topic: string): boolean =>
  topic.startsWith(TOPIC_PREFIX) && KEY.test(topic.slice(TOPIC_PREFIX.length));

export function phoneboxValue(topic: string): string | null {
  const value = values.get(topic);
  return value && value.expiresAt > Date.now() ? value.payload : null;
}

export function onPhoneboxValue(listener: typeof onValue): void {
  onValue = listener;
}

export const phoneboxRoute = Router();
phoneboxRoute.post(
  '/:key',
  (req, res, next) => {
    if (!phoneboxEnabled) return res.status(404).json({ error: 'Not found' });
    if (!sameSecret((req.header('authorization') ?? '').replace(/^Bearer /, ''), publishKey)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!KEY.test(req.params.key)) return res.status(400).json({ error: 'Bad key' });
    next();
  },
  express.json({ limit: MAX_BYTES }),
  (req, res) => {
    if (!Array.isArray(req.body?.tasks ?? req.body?.agents)) return res.status(400).json({ error: 'Bad value' });
    const now = Date.now();
    for (const [topic, value] of values) if (value.expiresAt <= now) values.delete(topic);
    const topic = TOPIC_PREFIX + req.params.key;
    if (!values.has(topic) && values.size >= MAX_VALUES) return res.status(409).json({ error: 'Too many values' });
    const ttl = Number(req.body.ttl) > 0 ? Number(req.body.ttl) : DEFAULT_TTL_SECONDS;
    const payload = JSON.stringify({ ...req.body, ttl });
    values.set(topic, { payload, expiresAt: now + ttl * 1000 });
    onValue(topic, payload);
    res.status(204).end();
  },
);
