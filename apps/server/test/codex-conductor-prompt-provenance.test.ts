import { lstat, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ControlService } from '../src/auth/control.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { createCodexConductorBrowserPromptIssuer, openCodexConductorPromptProvenance,
  readCodexConductorOperatorAuthored } from '../src/transports/codex-conductor-prompt-provenance.js';
import { codexConductorHistoricalSource } from '../src/transports/codex-conductor-history.js';
import type { CodexConductorRuntimeReceiptOptions } from '../src/transports/codex-conductor-runtime-receipts.js';
import { testAuthService, testPassword } from './helpers/auth.js';

const key = Buffer.alloc(32, 11);
const secret = Buffer.alloc(32, 8).toString('base64url');
const origin = 'https://example.test';
const browser = { agentId: 'agent-owner', placeId: 'project:/workspace', cwd: '/workspace' };
const fields = { ...browser, promptId: '1'.repeat(24), text: 'Exact browser prompt' };
const cleanups: Array<() => Promise<void>> = [];
// clean only suite-owned storage
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

// real private disk custody can be reopened by the same physical role after a console restart
async function fixture() {
  const path = await mkdtemp('/tmp/cc-operator-prompts-');
  cleanups.push(async () => { await rm(path, { recursive: true, force: true }); });
  const info = await lstat(path, { bigint: true });
  const directory = { path, device: String(info.dev), inode: String(info.ino), uid: Number(info.uid) };
  const hash = '3'.repeat(64);
  const options: CodexConductorRuntimeReceiptOptions = { directory, key, scope: { instanceId: 'fixture', ownerAgentId: browser.agentId,
    placeId: browser.placeId, projectId: 'project', holderId: 'holder', generation: 'birth', descriptorSha256: hash, evidenceSha256: hash,
    policySha256: hash, accountDigest: hash, catalogSha256: hash, selectionSha256: hash, selection: { method: 'thread/start' } } };
  return { path, options };
}

// preserve native client item spelling and full content as received from the selected app-server
function user(clientId: string, text = fields.text, itemId = 'native-user') {
  return { id: itemId, type: 'userMessage', clientId, content: [{ type: 'text', text }] };
}
function turn(item: unknown, id = 'native-turn') { return { id, status: 'completed', items: [item] }; }

// authority follows the actual browser reservation at durable enqueue, not a flag on restored queue prose
it('preserves only an exact accepted browser proof through queue durability and detects withdrawal, edits and cross-place reuse', async () => {
  const f = await fixture();
  const issuer = createCodexConductorBrowserPromptIssuer(secret, origin);
  const auth = await testAuthService();
  const browserSession = (await auth.login(testPassword, auth.bootstrap()))!;
  const signedCookie = auth.sign(browserSession);
  let cookie: string | undefined = signedCookie;
  const control = new ControlService();
  await control.take(browserSession.id);
  const generation = control.reservationGeneration(browserSession.id);
  const draft = () => issuer.origin(fields.agentId, fields.text, browserSession.id,
    () => auth.get(auth.unsign(cookie))?.id === browserSession.id && control.ownerSessionId() === browserSession.id
      && control.reservationGeneration(browserSession.id) === generation);
  const queuePath = join(f.path, 'queue.json');
  const queue = new QueuedPromptService(queuePath);
  const scope = 'agent:' + fields.agentId;
  const accepted = await queue.enqueue(scope, fields.text, [], { home: fields.cwd, placeId: fields.placeId }, {}, undefined, draft());
  expect(accepted).toBeDefined();
  expect(accepted).not.toHaveProperty('browserProof');
  const saved = JSON.parse(await readFile(queuePath, 'utf8'))[scope][0];
  const actual = { ...fields, promptId: saved.id };
  expect(issuer.verify(actual, saved.browserProof)).toBe(true);
  expect(issuer.verify({ ...actual, placeId: 'elsewhere' }, saved.browserProof)).toBe(false);
  expect(issuer.verify({ ...actual, promptId: 's'.repeat(24) }, saved.browserProof)).toBe(false);
  const withdrawn = draft();
  const reopened = new QueuedPromptService(queuePath);
  cookie = undefined;
  await reopened.enqueue(scope, fields.text, [], { home: fields.cwd, placeId: fields.placeId }, {}, undefined, withdrawn);
  cookie = signedCookie;
  const displaced = draft();
  await control.take('replacement-browser');
  await reopened.enqueue(scope, fields.text, [], { home: fields.cwd, placeId: fields.placeId }, {}, undefined, displaced);
  await reopened.enqueue(scope, fields.text, [], { home: fields.cwd, placeId: fields.placeId });
  const altered = 'Edited browser prompt';
  await reopened.update(scope, saved.id, altered);
  const final = JSON.parse(await readFile(queuePath, 'utf8'))[scope];
  expect(final[0]).toMatchObject({ text: altered });
  expect(final.every((item: Record<string, unknown>) => item.browserProof === undefined)).toBe(true);
  expect(issuer.verify({ ...actual, text: altered }, saved.browserProof)).toBe(false);
  issuer.close();
  expect(issuer.verify(actual, saved.browserProof)).toBe(false);
  // an exact queue proof is rooted in durable accepted bytes, not whether its tab is still open
  expect(createCodexConductorBrowserPromptIssuer(secret, origin).verify(actual, saved.browserProof)).toBe(true);
});

// only two authentic phase receipts plus the exact retained native item can change a history classification
it('retains native correlation across reopen and rejects replay, altered native rows and corruption', async () => {
  const f = await fixture();
  const issuer = createCodexConductorBrowserPromptIssuer(secret, origin);
  const proof = issuer.origin(fields.agentId, fields.text, 'browser-session', () => true).sign(fields)!;
  const provenance = openCodexConductorPromptProvenance(f.options, (text, supplied) =>
    issuer.verify({ ...browser, promptId: supplied.promptId, text }, supplied.proof), () => true);
  const approved = provenance.plan('thread', fields.text, { promptId: fields.promptId, proof })!.reserve();
  const item = user(approved.clientId);
  const history = (turns: readonly unknown[], options = f.options) => [...readCodexConductorOperatorAuthored(options, 'thread', turns)];
  // reservation alone, lost reply and a new same-id dispatch never produce operator history
  expect(history([turn(item)])).toEqual([]);
  expect(() => provenance.plan('thread', fields.text, { promptId: fields.promptId, proof })!.reserve()).toThrow('provenance unavailable');
  expect(approved.commit('native-turn', user(approved.clientId, 'substitution'))).toBe(false);
  expect(approved.commit('native-turn', item)).toBe(true);
  expect(approved.commit('native-turn', item)).toBe(false);
  const observed = history([turn(item)]);
  expect(observed).toHaveLength(1);
  const historical = codexConductorHistoricalSource({ turns: [turn(item)], previousCheckpoint: null, operatorAuthored: new Set(observed) });
  expect(historical.input.records).toMatchObject([{ kind: 'operator-message', text: fields.text }]);
  expect(history([turn(user('x'.repeat(43)))])).toEqual([]);
  expect(history([turn({ ...item, id: 'other-item' })])).toEqual([]);
  expect(history([turn(item, 'other-turn')])).toEqual([]);
  expect(history([turn(item), turn({ ...item, content: [{ type: 'image', url: 'ignored' }] }, 'repeat')])).toEqual([]);
  expect(history([turn(item)], { ...f.options, scope: { ...f.options.scope, placeId: 'foreign' } })).toEqual([]);
  const commit = (await readdir(f.path)).find(name => name.startsWith('prompt-committed'))!;
  const bytes = await readFile(join(f.path, commit), 'utf8');
  expect(bytes).not.toContain(fields.text);
  await writeFile(join(f.path, commit), bytes.replace('native-turn', 'forged-turn'));
  expect(history([turn(item, 'forged-turn')])).toEqual([]);
});

// unproved reservations count toward the finite one-generation ledger and are never trimmed to open a slot
it('holds the 2048-dispatch proof budget without removing unknown reservations', async () => {
  const f = await fixture();
  for (let number = 1; number <= 2048; number++) {
    const client = number.toString(36).padStart(43, '0');
    await writeFile(join(f.path, `prompt-reserved-${client}.json`), '', { flag: 'wx', mode: 0o600 });
  }
  const issuer = createCodexConductorBrowserPromptIssuer(secret, origin);
  const proof = issuer.origin(fields.agentId, fields.text, 'browser-session', () => true).sign(fields)!;
  const session = openCodexConductorPromptProvenance(f.options, (text, supplied) =>
    issuer.verify({ ...browser, promptId: supplied.promptId, text }, supplied.proof), () => true);
  const planned = session.plan('thread', fields.text, { promptId: fields.promptId, proof });
  expect(planned).toBeDefined();
  expect(() => planned?.reserve()).toThrow('provenance unavailable');
  expect(await readdir(f.path)).toHaveLength(2048);
});
