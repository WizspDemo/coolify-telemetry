// The newest stable Coolify version, from the list Coolify's own updater
// reads. Asked at most every 6 hours; null until it is known.
const VERSIONS_URL = 'https://cdn.coollabs.io/coolify/versions.json';
const REFRESH_MS = 6 * 60 * 60_000;
const RETRY_MS = 10 * 60_000;

let latest: string | null = null;
let nextCheck = 0;

export async function latestCoolifyVersion(): Promise<string | null> {
  if (Date.now() < nextCheck) return latest;
  nextCheck = Date.now() + RETRY_MS;
  try {
    const res = await fetch(VERSIONS_URL, { signal: AbortSignal.timeout(8000) });
    const body = (await res.json()) as { stable?: { coolify?: { version?: unknown } }; coolify?: { v4?: { version?: unknown } } };
    const version = body.stable?.coolify?.version ?? body.coolify?.v4?.version;
    if (res.ok && typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version)) {
      latest = version;
      nextCheck = Date.now() + REFRESH_MS;
    }
  } catch (err) {
    console.error('[updates] could not read the Coolify version list:', (err as Error).message);
  }
  return latest;
}

/** True when `latest` is newer than `current`; null when either is unknown. */
export function isNewer(latestVersion: string | null, current: string | null): boolean | null {
  const parts = (v: string | null) => v?.match(/^v?(\d+)\.(\d+)\.(\d+)(?:-[a-z]+\.?(\d+))?/i);
  const a = parts(latestVersion);
  const b = parts(current);
  if (!a || !b) return null;
  for (let i = 1; i <= 3; i++) if (a[i] !== b[i]) return Number(a[i]) > Number(b[i]);
  const pre = (m: RegExpMatchArray) => (m[4] === undefined ? Infinity : Number(m[4])); // 4.0.0 is newer than 4.0.0-beta.9
  return pre(a) > pre(b);
}
