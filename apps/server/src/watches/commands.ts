import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { AdapterConfigs, AgentKind } from '../adapters/types.js';
import { structuredAdapterFor } from '../adapters/registry.js';
import type { HolderRef, HolderStatus, HolderWindows } from '../transports/structured-agents.js';
import { connectHolder } from '../transports/structured.js';
import { hostPiRuntime } from '../adapters/pi-runtime.js';
import type { CommandWindows } from './service.js';
import { codexCommandWatchOpened, codexCommandWatchOrigin, codexCommandWatchRetirement, openCodexCommandWatch,
  type CodexCommandWatchProvider, type CodexCommandWatchWindows } from './codex-command.js';

// the sandboxed command runner beside this module: compiled in a build, its source under tsx otherwise
const runner = (): string[] => {
  const compiled = fileURLToPath(new URL('./sandboxed-command.js', import.meta.url));
  return existsSync(compiled) ? [compiled] : ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, compiled.replace(/\.js$/u, '.ts')];
};

// dispatch the protected lane through independent host proof rather than a tmux or pi holder socket
function codexWindows(provider: CodexCommandWatchProvider): CodexCommandWatchWindows {
  return {
    // reserve the exact durable attempt before the provider sees the native launch
    open: (request, reserve, current, commit) => openCodexCommandWatch(provider, request, reserve, current, commit),
    // unknown transport or unproved identity can never mean that a process is retired
    async status(attempt, resume) {
      try {
        const status = await (resume === undefined ? provider.status(attempt) : provider.status(attempt, resume));
        const outputEnd = 'outputEnd' in status ? status.outputEnd : undefined;
        const cleanup = 'cleanup' in status ? codexCommandWatchRetirement(status.cleanup, attempt) : undefined;
        // only the committed terminal origin can supply a bounded final stream position
        if (outputEnd !== undefined && (!Number.isSafeInteger(outputEnd) || outputEnd < 0 || attempt.origin === undefined)) return { kind: 'unknown' };
        // accept retirement only from the trusted provider for these exact coordinates
        if (status.kind === 'retired') {
          const { outputEnd: _outputEnd, ...receipt } = status;
          const retirement = codexCommandWatchRetirement(receipt, attempt);
          return retirement === undefined ? { kind: 'unknown' } : { ...retirement, ...(outputEnd === undefined ? {} : { outputEnd }) };
        }
        // no ordinary process absence or read error can authorize reconnect
        if (status.kind === 'unknown') return { kind: 'unknown', ...(cleanup?.origin === undefined ? {} : { cleanup }) };
        const opened = codexCommandWatchOpened(status.opened, attempt);
        // a related holder or stdout origin is not the exact watch
        if (opened === undefined) return { kind: 'unknown' };
        // exits use the same bounded native status contract as the dedicated runner
        if (status.kind === 'exited') return Number.isInteger(status.status) && status.status >= -2147483648 && status.status <= 2147483647
          ? { kind: 'exited', opened, status: status.status, ...(outputEnd === undefined ? {} : { outputEnd }),
            ...(cleanup?.origin === undefined ? {} : { cleanup }) } : { kind: 'unknown' };
        return status.kind === 'active' ? { kind: 'active', opened } : { kind: 'unknown' };
      } catch { return { kind: 'unknown' }; }
    },
    // expose only the dedicated read stream bound to the same stdout incarnation
    async connect(opened, from) {
      try {
        // invalid replay cursors cannot be repaired by rewinding to an earlier output origin
        if (!Number.isSafeInteger(from) || from < 0) return undefined;
        const reader = await provider.connect(opened, from);
        // let unknown readers hold the watch rather than falling back to a generic holder
        if (reader === undefined) return undefined;
        const origin = codexCommandWatchOrigin(reader.origin);
        // close only the rejected reader, never the native process or its controller
        if (!isDeepStrictEqual(origin, opened.origin) || !Number.isSafeInteger(reader.from) || reader.from < from
          || typeof reader.channel?.onLine !== 'function' || typeof reader.channel.onClose !== 'function' || typeof reader.channel.close !== 'function') {
          reader.channel?.close?.();
          return undefined;
        }
        const { channel } = reader;
        return Object.freeze({ from: reader.from, origin: opened.origin, channel: Object.freeze({
          // surface only read lifecycle operations, never a raw write or controller fd
          onLine: channel.onLine.bind(channel), onClose: channel.onClose.bind(channel), close: channel.close.bind(channel),
        }) });
      } catch { return undefined; }
    },
    // a successful request to retire is not itself exact native retirement evidence
    async retire(attempt) {
      try { return codexCommandWatchRetirement(await provider.retire(attempt), attempt); }
      catch { return undefined; }
    },
  };
}

/**
 * Command Watches' windows (ADR 0019): each runs its command under the holder (ADR 0016) in a
 * window of the Place's Workspace session, sandboxed as its owner's kind sandboxes the model's
 * commands by default. A trusted explicit Conductor opt-out selects a different launcher, not a
 * fallback when sandbox startup fails.
 */
export function commandWindows(windows: HolderWindows & { holderStatus(holder: HolderRef): Promise<HolderStatus | undefined> }, configs: AdapterConfigs,
  files: (kind: AgentKind) => Promise<Record<string, string> | undefined>, provider?: CodexCommandWatchProvider): CommandWindows {
  return {
    // the service selects this isolated lane before touching any legacy window operation
    ...(provider === undefined ? {} : { codexConductor: codexWindows(provider) }),
    // only the owner resolver may select the explicit unsandboxed conductor route
    async open(place, watchId, command, kind, ownerAgentId, options) {
      const adapter = structuredAdapterFor(kind);
      const env = configs[kind]?.env ?? {};
      // direct shell launch is never available for an ordinary agent or protected codex
      if (options?.sandboxed === false) {
        // require an exact owner identity and a supported legacy conductor kind
        if (!ownerAgentId || kind !== 'pi' && kind !== 'claude') return undefined;
        return await windows.openHolderWindow(place, watchId, {
          kind, program: '/bin/bash', args: ['--noprofile', '--norc', '-c', command],
          env: { ...env, BASH_ENV: '', ENV: '' }
        });
      }
      const policy = (await files(kind))?.['sandbox.json'];
      if (adapter?.sandbox !== true || policy === undefined) return undefined;
      // command Watches use the same verified host build and state as their owner
      const host = hostPiRuntime();
      return await windows.openHolderWindow(place, watchId, { program: host?.node ?? process.execPath, args: [...(host === undefined ? runner() : [host.command]), command], env: { ...env, ...(host === undefined ? {} : { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR! }), RAC_SANDBOX_POLICY: policy } });
    },
    async connect(holder, from) {
      const connected = await connectHolder(holder.socket, { from });
      return connected === undefined ? undefined : { channel: connected.channel, from: connected.hello.from };
    },
    // an off-mode holder has no sandbox policy generation
    async status(holder, options) {
      // old bridged command policies must not survive a console security update
      if (options?.sandboxed !== false && (holder.host === true || process.env.RAC_HOST_TMUX_DIR !== undefined)) {
        const generation = await windows.holderGeneration?.('pi').catch(() => undefined);
        // closing the exact old window makes the Watch reopen under the new policy
        if (generation === undefined || generation !== holder.sandboxGeneration) { await windows.closeHolder(holder); return undefined; }
      }
      return await windows.holderStatus(holder);
    },
    // use kernel ancestry to select the previous process before switching its mode
    async prepareModeRetirement(holder) {
      // a socket hello supplies the child birth, never the authority to retire it
      if (windows.prepareConductorRetirement === undefined || (await windows.holderStatus(holder))?.dead !== false) return undefined;
      const connected = await connectHolder(holder.socket, { attempts: 1 });
      // no exact live child can be selected from an unsuccessful read
      if (connected === undefined) return undefined;
      const { pid, startTime } = connected.hello;
      connected.channel.close();
      // absence of a birth must not be accepted as evidence of retirement
      if (startTime === undefined) return undefined;
      const proof = await windows.prepareConductorRetirement({ ...holder, pid, startTime });
      return proof === undefined ? undefined : { pid, startTime, proof };
    },
    // the same proof can be retried after an ambiguous stop or service restart
    async retireModeHolder(holder, retirement) {
      return await windows.retireConductor?.({ ...holder, pid: retirement.pid, startTime: retirement.startTime }, retirement.proof) === true;
    },
    close: holder => windows.closeHolder(holder)
  };
}
