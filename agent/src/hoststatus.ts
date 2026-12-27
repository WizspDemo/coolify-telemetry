import { readFileSync } from 'fs';
import { config } from './config';
import { getCoolifyVersion } from './docker';

/**
 * What the VPS itself reports: system, uptime, load, waiting Ubuntu updates
 * and the running Coolify version. Everything is read from the read-only
 * mounts and the Docker API; nothing is run or changed on the host.
 *
 * HOST_ROOT_PATH may hold the host's / or only its /etc, so each file has
 * more than one possible place. What cannot be read is null ("unknown"),
 * never "no updates".
 */
export interface HostStatus {
  os: string | null;
  uptimeSeconds: number | null;
  load1: number | null;
  cpuCount: number | null;
  updates: { total: number; security: number } | null;
  rebootRequired: boolean | null;
  coolifyVersion: string | null;
}

function readFirst(paths: string[]): string | null {
  for (const path of paths) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      // not mounted on this server: try the next place
    }
  }
  return null;
}

const root = config.hostRootPath;

function getOs(): string | null {
  const text = readFirst([`${root}/etc/lsb-release`, `${root}/lsb-release`, `${root}/etc/os-release`, `${root}/os-release`]);
  return text?.match(/^(?:DISTRIB_DESCRIPTION|PRETTY_NAME)="?([^"\n]+)"?$/m)?.[1] ?? null;
}

/** Ubuntu's own daily summary, the one shown at login: "12 updates can be applied immediately." */
export function parseUpdates(text: string): { total: number; security: number } {
  const total = text.match(/^(\d+) updates? can be (?:applied|installed) immediately/m);
  const security = text.match(/^(\d+) of these updates (?:is a|are) standard security update/m);
  return { total: Number(total?.[1] ?? 0), security: Number(security?.[1] ?? 0) };
}

function getUpdates(): HostStatus['updates'] {
  const text = readFirst([`${config.hostUpdatesPath}/updates-available`, `${root}/var/lib/update-notifier/updates-available`]);
  return text === null ? null : parseUpdates(text);
}

function getRebootRequired(): boolean | null {
  // only when the host's /run is visible can a missing file mean "no"
  if (readFirst([`${root}/run/utmp`, `${root}/run/machine-id`]) === null) {
    return readFirst([`${root}/run/reboot-required`]) === null ? null : true;
  }
  return readFirst([`${root}/run/reboot-required`]) !== null;
}

export async function getHostStatus(): Promise<HostStatus> {
  const number = (text: string | null | undefined) => (text ? Number.parseFloat(text) : null);
  const stat = readFirst([`${config.hostProcPath}/stat`]);
  return {
    os: getOs(),
    uptimeSeconds: number(readFirst([`${config.hostProcPath}/uptime`])),
    load1: number(readFirst([`${config.hostProcPath}/loadavg`])),
    cpuCount: stat?.match(/^cpu\d+ /gm)?.length ?? null,
    updates: getUpdates(),
    rebootRequired: getRebootRequired(),
    coolifyVersion: await getCoolifyVersion().catch(() => null),
  };
}
