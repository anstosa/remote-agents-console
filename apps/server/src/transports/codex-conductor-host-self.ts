import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync, statfsSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';

const procMagic = 0x9fa0n;
const namespaceNames = ['pid', 'net', 'user', 'mnt'] as const;
const boot = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export type CodexConductorHostSelf = Readonly<{
  hostPid: number;
  namespacePid: number;
  startTime: string;
  bootId: string;
  namespaces: Readonly<Record<typeof namespaceNames[number], string>>;
  executable: Readonly<{ device: string; inode: string }>;
}>;

// parse only the process identity and lifetime fields used by the host handshake
function task(value: string): { pid: number; startTime: string } {
  const end = value.lastIndexOf(')');
  const pid = Number(value.slice(0, value.indexOf(' ')));
  const startTime = value.slice(end + 2).split(' ')[19];
  // a truncated stat or reused numeric selector cannot identify this caller
  if (end < 1 || !Number.isSafeInteger(pid) || pid < 1 || !/^\d{1,24}$/u.test(startTime ?? '')) throw new Error();
  return { pid, startTime: startTime! };
}

// read one canonical procfs view without accepting ordinary files or model-selected aliases
function proc(path: string): void {
  if (!isAbsolute(path) || normalize(path) !== path || realpathSync(path) !== path || !lstatSync(path).isDirectory()
    || /[\x00-\x1f\x7f\p{Cs}]/u.test(path) || statfsSync(path, { bigint: true }).type !== procMagic) throw new Error();
}

// compare two independent proc views of the same real namespace objects
function namespaces(root: string): Readonly<Record<typeof namespaceNames[number], string>> {
  const result = {} as Record<typeof namespaceNames[number], string>;
  // all returned objects describe this task, not the namespace that mounted procfs
  for (const name of namespaceNames) {
    const value = readlinkSync(`${root}/ns/${name}`);
    if (!new RegExp(`^${name}:\\[[1-9]\\d{0,19}\\]$`, 'u').test(value)) throw new Error();
    result[name] = value;
  }
  return Object.freeze(result);
}

/** identify this trusted caller in the configured host procfs; this grants no role or process authority */
export function snapshotCodexConductorHostSelf(hostProc: string): CodexConductorHostSelf {
  try {
    proc('/proc'); proc(hostProc);
    const selected = readlinkSync(`${hostProc}/self`);
    if (!/^[1-9]\d{0,9}$/u.test(selected)) throw new Error();
    const hostPid = Number(selected);
    const host = `${hostProc}/${selected}`;
    const local = task(readFileSync('/proc/self/stat', 'utf8'));
    const actual = task(readFileSync(`${host}/stat`, 'utf8'));
    const ids = /^NSpid:[\t ]+([\d\t ]+)$/mu.exec(readFileSync(`${host}/status`, 'utf8'))?.[1]?.trim().split(/\s+/u).map(Number);
    const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const hostBoot = readFileSync(`${hostProc}/sys/kernel/random/boot_id`, 'utf8').trim();
    // numeric identity comes from proc's own self link and must agree across both actual views
    if (local.pid !== process.pid || actual.pid !== hostPid || local.startTime !== actual.startTime || !boot.test(bootId) || hostBoot !== bootId
      || ids === undefined || ids.length < 1 || ids[0] !== hostPid || ids.at(-1) !== process.pid) throw new Error();
    const seen = namespaces(host);
    const inside = namespaces('/proc/self');
    const executable = statSync(`${host}/exe`, { bigint: true });
    const own = statSync('/proc/self/exe', { bigint: true });
    // the host view must name this exact executing image and task namespaces, not an arbitrary node
    if (!executable.isFile() || executable.dev !== own.dev || executable.ino !== own.ino
      || namespaceNames.some(name => seen[name] !== inside[name])) throw new Error();
    const after = task(readFileSync(`${host}/stat`, 'utf8'));
    if (after.pid !== actual.pid || after.startTime !== actual.startTime || readlinkSync(`${hostProc}/self`) !== selected) throw new Error();
    return Object.freeze({ hostPid, namespacePid: process.pid, startTime: local.startTime, bootId, namespaces: seen,
      executable: Object.freeze({ device: String(executable.dev), inode: String(executable.ino) }) });
  } catch { throw new Error('Conductor host caller identity unavailable'); }
}
