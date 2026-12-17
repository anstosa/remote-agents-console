import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../../../scripts/qualify-codex-conductor.py', import.meta.url));

// report a local refusal without exposing subprocess diagnostics or ambient configuration
function unavailable(reason: 'run_on_target_host' | 'qualification_unavailable'): number {
  process.stdout.write(JSON.stringify({
    schema: 'rac-codex-conductor-diagnostic/v1',
    scope: 'direct-host-synthetic-only',
    outcome: 'incomplete',
    canEnableConductor: false,
    reason
  }) + '\n');
  return 2;
}

// run the fixed diagnostic from the source or compiled target-host checkout
function main(args: string[]): number {
  // a container probe cannot qualify the configured host bridge
  if (process.env.RAC_HOST_TMUX_DIR !== undefined) return unavailable('run_on_target_host');
  const result = spawnSync('/usr/bin/python3', ['-I', '-B', script, ...args], {
    cwd: '/',
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    stdio: ['ignore', 'inherit', 'ignore'],
    shell: false,
    // cover metadata and all independent bounded fixture stages
    timeout: 350_000
  });
  // the python helper always exits with a no-go or incomplete status
  if (result.status !== 1 && result.status !== 2) return unavailable('qualification_unavailable');
  return result.status;
}

process.exitCode = main(process.argv.slice(2));
