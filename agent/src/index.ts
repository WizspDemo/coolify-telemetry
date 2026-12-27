import express, { NextFunction, Request, Response } from 'express';
import { config } from './config';
import {
  listManagedContainers,
  getLiveContainerStats,
  setContainersPowerForProject,
  detectProjectLinks,
  getMissingResources,
} from './docker';
import { getHostCpuPercent, getHostMemory, getHostDisk } from './hostmetrics';
import { getHostStatus } from './hoststatus';
import { checkProjectUrls } from './urlcheck';

const app = express();
app.use(express.json());

function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token !== config.agentToken) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, server: config.serverLabel });
});

/**
 * Main endpoint the dashboard polls per server.
 * Returns server-level CPU/RAM/disk plus a per-project breakdown of
 * RAM + disk usage, built from Coolify's own Docker labels.
 */
app.get('/metrics', requireAuth, async (_req, res) => {
  try {
    const cpuPercent = getHostCpuPercent();
    const memory = getHostMemory();
    const disk = getHostDisk();
    const containers = await listManagedContainers();

    const perContainer = await Promise.all(
      containers.map(async (c) => {
        let memUsedBytes: number | null = null;
        let memPercent: number | null = null;
        let cpuPct: number | null = null;

        if (c.state === 'running') {
          try {
            const live = await getLiveContainerStats(c.id);
            memUsedBytes = live.memoryUsedBytes;
            memPercent = live.memoryPercent;
            cpuPct = live.cpuPercent;
          } catch {
            // container may have stopped between listing and stats call
          }
        }

        return {
          containerId: c.id,
          containerName: c.name,
          projectName: c.projectName ?? '(unlabeled)',
          environmentName: c.environmentName,
          resourceName: c.resourceName,
          type: c.type,
          state: c.state,
          status: c.status,
          image: c.image,
          memoryUsedBytes: memUsedBytes,
          memoryPercent: memPercent,
          cpuPercent: cpuPct,
          diskWritableLayerBytes: c.sizeRwBytes,
          diskTotalBytes: c.sizeRootFsBytes,
          problem: c.problem,
          problemReason: c.problemReason,
          url: c.url,
          restartCount: c.restartCount,
          startedAt: c.startedAt,
          uptimeSeconds: c.uptimeSeconds,
        };
      })
    );

    // Group per Coolify project
    const projectMap = new Map<
      string,
      {
        projectName: string;
        memoryUsedBytes: number;
        diskBytes: number;
        hasProblem: boolean;
        url: string | null;
        maxRestartCount: number;
        resources: typeof perContainer;
      }
    >();

    for (const item of perContainer) {
      const key = item.projectName;
      if (!projectMap.has(key)) {
        projectMap.set(key, {
          projectName: key,
          memoryUsedBytes: 0,
          diskBytes: 0,
          hasProblem: false,
          url: null,
          maxRestartCount: 0,
          resources: [],
        });
      }
      const bucket = projectMap.get(key)!;
      bucket.memoryUsedBytes += item.memoryUsedBytes ?? 0;
      bucket.diskBytes += item.diskTotalBytes ?? 0;
      bucket.hasProblem = bucket.hasProblem || item.problem;
      bucket.maxRestartCount = Math.max(bucket.maxRestartCount, item.restartCount ?? 0);
      // Prefer an "application" resource's URL over a database/service one,
      // and prefer a custom domain (no url yet, or current pick is sslip.io) over the default one.
      if (item.url && (!bucket.url || (bucket.url.includes('.sslip.io') && !item.url.includes('.sslip.io')))) {
        bucket.url = item.url;
      }
      bucket.resources.push(item);
    }

    const links = await detectProjectLinks(containers);
    const missingResources = getMissingResources(containers);

    const projectsArray = Array.from(projectMap.values()).sort((a, b) => b.diskBytes - a.diskBytes);

    // One lightweight GET per project URL, run in parallel - gives
    // reachability/latency/TLS-expiry without any extra always-on process.
    const urlChecks = await checkProjectUrls(projectsArray.map((p) => ({ projectName: p.projectName, url: p.url })));
    const projectsWithChecks = projectsArray.map((p) => ({
      ...p,
      check: urlChecks[p.projectName] ?? null,
    }));

    res.json({
      server: config.serverLabel,
      timestamp: new Date().toISOString(),
      cpu: cpuPercent !== null ? { percent: cpuPercent } : null,
      memory: memory
        ? {
            totalBytes: memory.totalBytes,
            usedBytes: memory.usedBytes,
            freeBytes: memory.freeBytes,
            usedPercent: memory.usedPercent,
          }
        : null,
      disk: disk
        ? {
            mount: disk.mount,
            totalBytes: disk.totalBytes,
            usedBytes: disk.usedBytes,
            availableBytes: disk.availableBytes,
            usedPercent: disk.usedPercent,
          }
        : null,
      host: await getHostStatus(),
      projects: projectsWithChecks,
      links,
      missingResources,
    });
  } catch (err) {
    console.error('[metrics] error building response:', err);
    res.status(500).json({ error: 'Failed to collect metrics', details: (err as Error).message });
  }
});

/**
 * Start/stop every container belonging to one Coolify project. Used by the
 * dashboard's "Pause project" / "Start project" buttons - proxied there,
 * called directly here against the Docker API this agent already has
 * access to via the mounted socket.
 */
app.post('/projects/:projectName/stop', requireAuth, async (req, res) => {
  try {
    const results = await setContainersPowerForProject(req.params.projectName, 'stop');
    res.json({ ok: true, results });
  } catch (err) {
    res.status(500).json({ error: 'Failed to stop project', details: (err as Error).message });
  }
});

app.post('/projects/:projectName/start', requireAuth, async (req, res) => {
  try {
    const results = await setContainersPowerForProject(req.params.projectName, 'start');
    res.json({ ok: true, results });
  } catch (err) {
    res.status(500).json({ error: 'Failed to start project', details: (err as Error).message });
  }
});

app.listen(config.port, () => {
  console.log(`[coolify-telemetry-agent] "${config.serverLabel}" listening on port ${config.port}`);
});
