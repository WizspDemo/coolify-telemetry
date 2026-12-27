import Docker from 'dockerode';
import { config } from './config';

const docker = new Docker({ socketPath: config.dockerSocketPath });

export interface ManagedContainer {
  /** Docker container ID */
  id: string;
  /** Container display name as Docker records it (name without leading slash) */
  name: string;
  /** Coolify project name, from the coolify.projectName label */
  projectName: string | null;
  /** Coolify environment name (e.g. production) */
  environmentName: string | null;
  /** Coolify resource name (application/service/database name) */
  resourceName: string | null;
  /** application | database | service, from coolify labels */
  type: string;
  state: string;
  status: string;
  image: string;
  /** Size of the container's writable layer, in bytes (from `docker ps -s`) */
  sizeRwBytes: number | null;
  /** Total size of the container's writable layer + all its data (image + volumes visible to it), in bytes */
  sizeRootFsBytes: number | null;
  /** Hostnames other containers on the same docker network(s) could reach this one by. */
  networkAliases: string[];
  /** True when this container looks crashed/unhealthy rather than intentionally stopped. */
  problem: boolean;
  /** Human-readable reason when problem is true (e.g. "restarting (crash loop)"). */
  problemReason: string | null;
  /** Public URL this container/resource is reachable on (Traefik/Caddy label), if any. */
  url: string | null;
  /** How many times Docker has auto-restarted this container (crash/healthcheck driven). */
  restartCount: number;
  /** ISO timestamp this container's current process started, or null if it never started. */
  startedAt: string | null;
  /** Seconds since startedAt, only set while the container is running. */
  uptimeSeconds: number | null;
}

/**
 * Pulls every public URL a container is reachable on out of its Coolify/
 * Traefik/Caddy labels. Coolify sets these labels itself when a domain
 * (custom or the default *.sslip.io one) is attached to a resource, so no
 * extra config/API calls are needed - we just read what's already there.
 */
function extractContainerUrls(labels: Record<string, string>): string[] {
  const urls = new Set<string>();

  // Caddy-based resources: caddy_0 holds the full "http(s)://domain" value.
  const caddyValue = labels['caddy_0'];
  if (caddyValue) {
    for (const part of caddyValue.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      urls.add(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    }
  }

  // Traefik-based resources: one router rule label per domain, e.g.
  // traefik.http.routers.https-0-<name>.rule = Host(`app.example.com`) && PathPrefix(`/`)
  for (const [key, value] of Object.entries(labels)) {
    if (!key.startsWith('traefik.http.routers.') || !key.endsWith('.rule')) continue;
    const match = value.match(/Host\(`([^`]+)`\)/);
    if (!match) continue;
    const scheme = key.includes('.routers.https') ? 'https' : 'http';
    urls.add(`${scheme}://${match[1]}`);
  }

  return Array.from(urls);
}

/**
 * Picks one "best" URL to represent a resource when it has several (e.g. a
 * custom domain plus the default sslip.io one, or http+https variants).
 * Prefers https over http, and a real custom domain over the Coolify
 * default *.sslip.io one.
 */
function pickPrimaryUrl(urls: string[]): string | null {
  if (urls.length === 0) return null;
  const rank = (u: string) => (u.includes('.sslip.io') ? 2 : 0) + (u.startsWith('https://') ? 0 : 1);
  return [...urls].sort((a, b) => rank(a) - rank(b))[0];
}

/**
 * Flags containers that look broken rather than intentionally stopped, purely
 * from the state/status strings Docker already reports (no extra inspect
 * calls needed). Exit codes 0/137/143 are treated as a normal stop (SIGTERM/
 * SIGKILL from a user-triggered `docker stop`, or a clean exit) so the
 * dashboard's "Pause project" feature doesn't get flagged as a problem.
 */
function computeProblem(state: string, status: string): { problem: boolean; reason: string | null } {
  if (/\(unhealthy\)/i.test(status)) {
    return { problem: true, reason: 'unhealthy healthcheck' };
  }
  if (state === 'restarting') {
    return { problem: true, reason: 'restarting repeatedly (crash loop)' };
  }
  if (state === 'dead') {
    return { problem: true, reason: 'dead' };
  }
  if (state === 'exited') {
    const match = status.match(/Exited \((\d+)\)/);
    const code = match ? Number(match[1]) : 0;
    if (![0, 137, 143].includes(code)) {
      return { problem: true, reason: `exited with code ${code}` };
    }
  }
  return { problem: false, reason: null };
}

/**
 * Tracks every (project, resource) pair this agent has ever seen, so we can
 * notice when one vanishes entirely - not just "exited", but gone from
 * `docker ps -a` altogether (e.g. an OOM kill that also removed the
 * container, or a bad deploy that tore it down). This is in-memory only
 * (per agent process), which is fine: it only needs to span the dashboard's
 * poll interval to catch a disappearance, not survive agent restarts.
 */
interface KnownResource {
  projectName: string;
  resourceName: string;
  lastSeenAt: number;
}

const knownResources = new Map<string, KnownResource>();
/** Don't flag a resource as missing until it's been gone this long - a normal
 * Coolify redeploy recreates the container (briefly absent) and shouldn't trip this. */
const MISSING_GRACE_MS = 90_000;
/** Stop tracking a resource entirely after this long absent - assume it was
 * deliberately removed/deleted in Coolify, not crashed, so it falls off the list. */
const FORGET_AFTER_MS = 24 * 60 * 60 * 1000;

function resourceKey(projectName: string, resourceName: string): string {
  return `${projectName}::${resourceName}`;
}

function trackResourcePresence(containers: ManagedContainer[]): void {
  const now = Date.now();
  const presentKeys = new Set<string>();
  for (const c of containers) {
    const projectName = c.projectName ?? '(unlabeled)';
    const resourceName = c.resourceName ?? c.name;
    const key = resourceKey(projectName, resourceName);
    presentKeys.add(key);
    knownResources.set(key, { projectName, resourceName, lastSeenAt: now });
  }
  for (const [key, entry] of knownResources) {
    if (!presentKeys.has(key) && now - entry.lastSeenAt > FORGET_AFTER_MS) {
      knownResources.delete(key);
    }
  }
}

export interface MissingResource {
  projectName: string;
  resourceName: string;
  lastSeenAt: string;
  missingForSeconds: number;
}

/**
 * Resources that were previously seen but are absent from the current
 * container list for longer than the grace period - i.e. likely crashed and
 * got removed rather than just mid-redeploy. Call this right after
 * `listManagedContainers()` with its result, so presence has already been
 * recorded for the current poll.
 */
export function getMissingResources(currentContainers: ManagedContainer[]): MissingResource[] {
  const now = Date.now();
  const presentKeys = new Set(
    currentContainers.map((c) => resourceKey(c.projectName ?? '(unlabeled)', c.resourceName ?? c.name))
  );
  const missing: MissingResource[] = [];
  for (const [key, entry] of knownResources) {
    if (presentKeys.has(key)) continue;
    const missingForMs = now - entry.lastSeenAt;
    if (missingForMs < MISSING_GRACE_MS) continue;
    missing.push({
      projectName: entry.projectName,
      resourceName: entry.resourceName,
      lastSeenAt: new Date(entry.lastSeenAt).toISOString(),
      missingForSeconds: Math.floor(missingForMs / 1000),
    });
  }
  return missing.sort((a, b) => a.missingForSeconds - b.missingForSeconds);
}

/** The tag of the running Coolify container (ghcr.io/coollabsio/coolify:4.7.13), or null. */
export async function getCoolifyVersion(): Promise<string | null> {
  const containers = await docker.listContainers();
  const coolify = containers.find((c) => c.Names.includes('/coolify'));
  return coolify?.Image.match(/coolify:v?(\d[\w.-]*)$/)?.[1] ?? null;
}

/**
 * Lists every container Coolify manages (label coolify.managed=true) on this
 * server, with the project/environment/resource metadata Coolify attaches as
 * Docker labels, plus per-container disk usage (equivalent to `docker ps -s`).
 * This is how we group storage/RAM by "project" without needing Coolify's
 * own database, Sentinel, or SSH access.
 */
export async function listManagedContainers(): Promise<ManagedContainer[]> {
  // `size: true` makes the Docker API compute SizeRw/SizeRootFs per
  // container - this is what `docker ps -s` uses under the hood.
  const containers = await docker.listContainers({ all: true, size: true });
  const managed = containers.filter((c) => c.Labels?.['coolify.managed'] === 'true');

  const result = await Promise.all(
    managed.map(async (c) => {
      const labels = c.Labels ?? {};
      const name = (c.Names?.[0] ?? '').replace(/^\//, '');
      let type = 'application';
      if (labels['coolify.type']) {
        type = labels['coolify.type'];
      } else if (labels['coolify.databaseId']) {
        type = 'database';
      } else if (labels['coolify.serviceId']) {
        type = 'service';
      }

      const networks = (c as any).NetworkSettings?.Networks ?? {};
      const aliasSet = new Set<string>();
      for (const netName of Object.keys(networks)) {
        for (const alias of networks[netName]?.Aliases ?? []) {
          aliasSet.add(alias);
        }
      }
      aliasSet.add(name);

      const { problem, reason } = computeProblem(c.State, c.Status);
      const url = pickPrimaryUrl(extractContainerUrls(labels));

      // RestartCount/StartedAt aren't in the listContainers summary - need
      // one inspect call per container to get them. Best-effort: if it fails
      // (container removed mid-poll), fall back to "unknown" rather than
      // failing the whole /metrics response.
      let restartCount = 0;
      let startedAt: string | null = null;
      let uptimeSeconds: number | null = null;
      try {
        const info = await docker.getContainer(c.Id).inspect();
        restartCount = info.RestartCount ?? 0;
        const started = info.State?.StartedAt;
        if (started && started !== '0001-01-01T00:00:00Z') {
          startedAt = started;
          if (info.State?.Running) {
            uptimeSeconds = Math.max(0, Math.floor((Date.now() - new Date(started).getTime()) / 1000));
          }
        }
      } catch {
        // container may have stopped/been removed between listing and inspect
      }

      return {
        id: c.Id,
        name,
        projectName: labels['coolify.projectName'] ?? null,
        environmentName: labels['coolify.environmentName'] ?? null,
        resourceName: labels['coolify.resourceName'] ?? labels['coolify.name'] ?? name,
        type,
        state: c.State,
        status: c.Status,
        image: c.Image,
        sizeRwBytes: typeof (c as any).SizeRw === 'number' ? (c as any).SizeRw : null,
        sizeRootFsBytes: typeof (c as any).SizeRootFs === 'number' ? (c as any).SizeRootFs : null,
        networkAliases: Array.from(aliasSet),
        problem,
        problemReason: reason,
        url,
        restartCount,
        startedAt,
        uptimeSeconds,
      };
    })
  );

  trackResourcePresence(result);
  return result;
}

export interface ProjectLink {
  fromProject: string;
  fromContainer: string;
  toProject: string;
  toContainer: string;
  /** The hostname/alias found in an env var that pointed at the other container. */
  viaHostname: string;
}

/**
 * Finds cross-project dependencies by inspecting each running container's
 * environment variables for a hostname that matches another managed
 * container's network alias (e.g. a DATABASE_URL/SUPABASE_URL pointing at
 * `supabase-db` from a completely different project). This is how e.g. "which
 * project actually uses the shared Supabase" gets surfaced without having to
 * remember it - no extra infra, just reading what's already in the env.
 */
export async function detectProjectLinks(containers: ManagedContainer[]): Promise<ProjectLink[]> {
  const aliasToContainer = new Map<string, ManagedContainer>();
  for (const c of containers) {
    for (const alias of c.networkAliases) {
      if (alias.length < 4) continue; // too short, too likely to false-positive match
      aliasToContainer.set(alias.toLowerCase(), c);
    }
  }

  const links: ProjectLink[] = [];
  const seenPairs = new Set<string>();

  for (const c of containers) {
    if (c.state !== 'running') continue;
    let envLines: string[] = [];
    try {
      const info = await docker.getContainer(c.id).inspect();
      envLines = info.Config?.Env ?? [];
    } catch {
      continue; // container may have stopped between listing and inspect
    }

    for (const [alias, target] of aliasToContainer) {
      if (target.id === c.id) continue;
      if ((c.projectName ?? '') === (target.projectName ?? '')) continue; // only cross-project links are interesting

      const matched = envLines.some((line) => {
        const eqIdx = line.indexOf('=');
        const value = (eqIdx >= 0 ? line.slice(eqIdx + 1) : line).toLowerCase();
        return value.includes(alias);
      });
      if (!matched) continue;

      const key = `${c.projectName}|${target.projectName}|${alias}`;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);

      links.push({
        fromProject: c.projectName ?? '(unlabeled)',
        fromContainer: c.name,
        toProject: target.projectName ?? '(unlabeled)',
        toContainer: target.name,
        viaHostname: alias,
      });
    }
  }

  return links;
}

/** Live docker stats snapshot (CPU %, memory) for one container. */
export async function getLiveContainerStats(containerId: string) {
  const container = docker.getContainer(containerId);
  const stats = await container.stats({ stream: false });
  const memUsed = stats.memory_stats?.usage ?? 0;
  const memLimit = stats.memory_stats?.limit ?? 0;

  const cpuDelta = (stats.cpu_stats?.cpu_usage?.total_usage ?? 0) - (stats.precpu_stats?.cpu_usage?.total_usage ?? 0);
  const systemDelta = (stats.cpu_stats?.system_cpu_usage ?? 0) - (stats.precpu_stats?.system_cpu_usage ?? 0);
  const cpuCount = stats.cpu_stats?.online_cpus ?? 1;
  const cpuPercent = systemDelta > 0 && cpuDelta > 0 ? (cpuDelta / systemDelta) * cpuCount * 100 : 0;

  return {
    memoryUsedBytes: memUsed,
    memoryLimitBytes: memLimit,
    memoryPercent: memLimit > 0 ? (memUsed / memLimit) * 100 : 0,
    cpuPercent,
  };
}

export interface ContainerActionResult {
  containerName: string;
  ok: boolean;
  error?: string;
}

/**
 * Starts or stops every Coolify-managed container belonging to one project
 * (matched by the coolify.projectName label). This is how "Pause project" /
 * "Start project" works from the dashboard - no SSH, just the Docker API
 * this container already has access to via the mounted socket.
 */
export async function setContainersPowerForProject(
  projectName: string,
  action: 'start' | 'stop'
): Promise<ContainerActionResult[]> {
  const all = await listManagedContainers();
  const targets = all.filter((c) => (c.projectName ?? '(unlabeled)') === projectName);

  return Promise.all(
    targets.map(async (c): Promise<ContainerActionResult> => {
      try {
        const container = docker.getContainer(c.id);
        if (action === 'stop') {
          if (c.state === 'running') await container.stop();
        } else {
          if (c.state !== 'running') await container.start();
        }
        return { containerName: c.name, ok: true };
      } catch (err) {
        return { containerName: c.name, ok: false, error: (err as Error).message };
      }
    })
  );
}
