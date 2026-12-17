import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const refused = 'Codex Conductor Root artifact unavailable';
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const maxFiles = 2048;
const maxBytes = 96 * 1024 ** 2;

// preserve all file mutation identities around the bounded deployed-byte read
function stamp(info: BigIntStats): string {
  return [info.dev, info.ino, info.mode, info.uid, info.nlink, info.size, info.mtimeNs, info.ctimeNs].map(String).join(':');
}

// production always resolves the installed app root from its own compiled module, not an alleged source hash
export function captureCodexConductorRootArtifact(): string {
  return digestCodexConductorRootArtifact(dirname(dirname(fileURLToPath(import.meta.url))));
}

/** measure the actual built js tree with no filesystem alias or cwd feature selectors */
export function digestCodexConductorRootArtifact(root: string): string {
  if (realpathSync(root) !== root) throw new Error(refused);
  const tree: string[][] = [];
  let entries = 0;
  let bytes = 0;
  // retain the same path identities after the entire build manifest has been sampled
  const identities: Array<[string, string]> = [];
  const walk = (name: string, depth: number): void => {
    if (depth > 12 || realpathSync(name) !== name) throw new Error(refused);
    const directory = lstatSync(name, { bigint: true });
    if (!directory.isDirectory()) throw new Error(refused);
    identities.push([name, stamp(directory)]);
    const names: string[] = [];
    const stream = opendirSync(name, { bufferSize: 64 });
    try {
      // bound arbitrary directory trees without materializing an unbounded filename list
      for (let entry = stream.readSync(); entry !== null; entry = stream.readSync()) {
        if (++entries > maxFiles || !/^[A-Za-z0-9_.-]{1,200}$/u.test(entry.name)) throw new Error(refused);
        names.push(entry.name);
      }
    } finally { stream.closeSync(); }
    for (const leaf of names.sort()) {
      const path = join(name, leaf);
      const named = lstatSync(path, { bigint: true });
      // include all emitted executable modules but never follow a symlink inside the target artifact
      if (named.isDirectory()) { walk(path, depth + 1); continue; }
      if (!named.isFile()) throw new Error(refused);
      if (!leaf.endsWith('.js')) continue;
      const descriptor = openSync(path, flags);
      try {
        const opened = fstatSync(descriptor, { bigint: true });
        if (stamp(opened) !== stamp(named) || !opened.isFile() || opened.nlink !== 1n || opened.size < 1n
            || opened.size > BigInt(maxBytes - bytes) || (opened.mode & 0o022n) !== 0n) throw new Error(refused);
        const digest = createHash('sha256');
        const buffer = Buffer.alloc(Math.min(256 * 1024, Number(opened.size)));
        let count = 0;
        while (count < Number(opened.size)) {
          const copied = readSync(descriptor, buffer, 0, Math.min(buffer.length, Number(opened.size) - count), count);
          if (copied <= 0) throw new Error(refused);
          count += copied;
          digest.update(buffer.subarray(0, copied));
        }
        bytes += count;
        if (stamp(fstatSync(descriptor, { bigint: true })) !== stamp(opened)
            || stamp(lstatSync(path, { bigint: true })) !== stamp(opened)) throw new Error(refused);
        identities.push([path, stamp(named)]);
        tree.push([path.slice(root.length + 1), digest.digest('hex')]);
      } finally { closeSync(descriptor); }
    }
  };
  walk(root, 0);
  // both actual Root and transport code must be in the measured execution artifact
  if (!tree.some(([name]) => name === 'app.js') || !tree.some(([name]) => name === 'transports/codex-conductor-role-provider.js')
      || identities.some(([name, before]) => stamp(lstatSync(name, { bigint: true })) !== before)) throw new Error(refused);
  return createHash('sha256').update(JSON.stringify(['rac-conductor/qualification-root/v1', tree])).digest('hex');
}
