import { describe, expect, it, vi } from 'vitest';
import { parseManagedOmxArguments, runManagedOmxPreparation } from '../src/commands/prepare-managed-omx.js';

const job = '0123456789abcdef01234567';
const request = { root: '/private/bundles', candidateDirectory: '/private/candidate', node: '/private/node', minimumVersion: '1.2.3' };

// simulate only durable supervisor receipts without running candidate code
function fixture() {
  const output = JSON.stringify({ schema: 'rac-managed-omx-prepared/v1', state: 'activation_pending', job, version: '1.3.0', manifestSha256: 'a'.repeat(64) });
  const installer = { prepareLock: vi.fn(async () => '1:2'), prepareManagedOmx: vi.fn(async () => undefined),
    observe: vi.fn(async () => ({ code: 0, output, confirmed: true as const })) };
  return { installer, output };
}

describe('managed omx preparation command', () => {
  // version floors follow semver rather than a release-number allowlist
  it('accepts large stable release numbers in arguments and completed receipts', async () => {
    const minimumVersion = '1000000000.0.0';
    const selected = { ...request, minimumVersion };
    expect(parseManagedOmxArguments(['--root', selected.root, '--candidate', selected.candidateDirectory,
      '--node', selected.node, '--minimum-version', minimumVersion])).toEqual({ observe: false, request: selected });
    const f = fixture();
    f.installer.observe.mockResolvedValue({ code: 0, confirmed: true,
      output: JSON.stringify({ ...JSON.parse(f.output), version: '1000000001.0.0' }) });
    expect(await runManagedOmxPreparation(f.installer, job, selected)).toMatchObject({ state: 'activation_pending', version: '1000000001.0.0' });
  });

  // a command must select either complete preparation inputs or read-only recovery
  it('rejects ambiguous or missing inputs before constructing an installer', () => {
    expect(parseManagedOmxArguments(['--observe', '--job', job])).toEqual({ observe: true, job });
    expect(() => parseManagedOmxArguments(['--root', '/'])).toThrow();
    expect(() => parseManagedOmxArguments(['--observe', '--job', job, '--root', '/private'])).toThrow();
    expect(() => parseManagedOmxArguments(['--observe', '--job', '../bad'])).toThrow();
    expect(() => parseManagedOmxArguments(['--activate', '--job', job])).toThrow();
    const inputs = ['--root', request.root, '--candidate', request.candidateDirectory, '--node', request.node, '--minimum-version', request.minimumVersion];
    expect(parseManagedOmxArguments(inputs)).toEqual({ observe: false, request });
    expect(() => parseManagedOmxArguments([...inputs, '--job', job])).toThrow();
    expect(() => parseManagedOmxArguments([...inputs.slice(0, -1), '1.2.3-beta.1'])).toThrow();
  });

  // package publication is not native usability or worker activation
  it('reports only activation pending for a verified finished preparation', async () => {
    const f = fixture();
    expect(await runManagedOmxPreparation(f.installer, job, request)).toMatchObject({ state: 'activation_pending', job, version: '1.3.0' });
    expect(f.installer.prepareLock).toHaveBeenCalledOnce();
    expect(f.installer.prepareManagedOmx).toHaveBeenCalledOnce();
  });

  // recovery observes the exact original job without replaying setup or publication
  it('never dispatches a preparation while observing an uncertain original job', async () => {
    const f = fixture();
    f.installer.observe.mockResolvedValue(undefined as never);
    expect(await runManagedOmxPreparation(f.installer, job)).toEqual({ state: 'uncertain', job });
    expect(f.installer.prepareLock).not.toHaveBeenCalled();
    expect(f.installer.prepareManagedOmx).not.toHaveBeenCalled();
  });

  // a late publication failure is not proof that no managed selector changed
  it('preserves uncertainty after a confirmed nonzero helper exit', async () => {
    const f = fixture();
    f.installer.observe.mockResolvedValue({ code: 75, output: '', confirmed: true } as never);
    expect(await runManagedOmxPreparation(f.installer, job, request)).toEqual({ state: 'uncertain', job });
    expect(f.installer.prepareManagedOmx).toHaveBeenCalledOnce();
  });

  // malformed and misleading successful output cannot become a usable update
  it.each(['complete', 'wrong-job', 'old-version', 'unconfirmed'])('fails closed for %s', async mode => {
    const f = fixture();
    const receipt = JSON.parse(f.output);
    // alter one independent piece of the private supervisor receipt
    if (mode === 'complete') receipt.state = 'complete';
    if (mode === 'wrong-job') receipt.job = 'f'.repeat(24);
    if (mode === 'old-version') receipt.version = '1.2.2';
    f.installer.observe.mockResolvedValue({ code: 0, output: JSON.stringify(receipt), ...(mode === 'unconfirmed' ? {} : { confirmed: true as const }) } as never);
    expect(await runManagedOmxPreparation(f.installer, job, request)).toEqual({ state: 'uncertain', job });
  });
});
