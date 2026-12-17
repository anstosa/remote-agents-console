import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindCodexConductorBrowserAnswer, createCodexConductorBrowserAuthority, matchesCodexConductorBrowserIssuer,
  type CodexConductorBrowserAnswer } from '../src/auth/codex-conductor-answer.js';
import { ControlService } from '../src/auth/control.js';
import { CodexConductorAcceptedAnswers, codexConductorQuestionPresentation, type CodexConductorAnswerResolution } from '../src/transports/codex-conductor-accepted-answers.js';
import type { CodexServerRequest } from '../src/transports/codex.js';
import { testAuthService, testPassword } from './helpers/auth.js';

const roots: string[] = [];
const origin = new URL('https://agents.example.com');
const key = Buffer.alloc(32, 11);
const scope = { ownerAgentId: 'agent', projectId: 'project', placeId: 'project:/fixture', holderId: 'holder',
  generation: 'generation', native: { pid: 1234, startTime: '45678', bootId: '10bb98dc-dc57-4e79-accc-1eac26249ee7' } };
const display = { ...scope, epoch: 2, cut: 10, frame: 11 };
const answers = { color: 'Blue', explanation: 'synthetic secret' };
const expected = { host: origin.host, origin: origin.origin };
let auth: Awaited<ReturnType<typeof testAuthService>>;

// use actual login and cookie verification rather than a consenting boolean
beforeAll(async () => { auth = await testAuthService(); });
// retain only bounded temporary fixture state for each execution
afterEach(async () => {
  await Promise.all(roots.splice(0).map(async root => await rm(root, { recursive: true, force: true })));
});

// construct one bounded synthetic upstream question
function question(description = 'Blue option'): CodexServerRequest {
  return { kind: 'request', id: 42, method: 'item/tool/requestUserInput', params: { threadId: 'thread', turnId: 'turn',
    itemId: 'item', isBlocking: true, questions: [
      { id: 'color', header: 'Color', question: 'Pick a color', isOther: false, isSecret: false, options: [{ label: 'Blue', description }] },
      { id: 'explanation', header: 'Explanation', question: 'Explain', isOther: true, isSecret: true, options: [] },
    ] } };
}

// derive the same presentation identity an independently observed native callback supplies
function observation(request = question(), source = display) {
  return { ...source, questionId: codexConductorQuestionPresentation(source, request)! };
}

// use only the app server's actual resolution shape to settle a callback
function resolution(requestId = 42, threadId = 'thread', sequence = 30): CodexConductorAnswerResolution {
  return { sequence, message: { kind: 'notification', method: 'serverRequest/resolved', params: { threadId, requestId } } };
}

// create a private inode and reserve ownership for the real signed-in fixture
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-conductor-accepted-')));
  roots.push(root);
  const path = join(root, 'journal');
  await mkdir(path, { mode: 0o700 });
  const pinned = await stat(path, { bigint: true });
  const directory = { path, device: String(pinned.dev), inode: String(pinned.ino), uid: Number(pinned.uid) };
  const control = await ControlService.persisted(join(root, 'control.json'));
  const owner = (await auth.login(testPassword, auth.bootstrap()))!;
  await control.claimInitial(owner.id);
  const issuer = createCodexConductorBrowserAuthority(auth, control, origin);
  const proof = { ...expected, cookie: auth.sign(owner), csrf: owner.csrf };
  const journal = new CodexConductorAcceptedAnswers(directory, key, scope, issuer.authority);
  // bind one route authorization to the exact live display under test
  const bind = (observed = observation(), supplied = answers, current = () => true, from = issuer) => {
    const route = { agentId: scope.ownerAgentId, questionId: observed.questionId, answers: supplied };
    const cap = from.authorize(owner, proof, route);
    expect(bindCodexConductorBrowserAnswer(cap, route, scope.placeId, scope.projectId, current)).toBe(true);
    return cap!;
  };
  return { root, path, directory, control, owner, issuer, proof, journal, bind };
}

describe('Codex Conductor parent answer acceptance', () => {
  // aggregate recovery must preserve acceptance uncertainty until the actual native callback resolves
  it('reconciles only complete signed physical decisions within the authenticated native cut', async () => {
    const { path, journal, bind } = await fixture();
    expect(journal.reconcileCut(2, 10, () => true)).toMatchObject({ decisions: 0, unsettled: 0 });
    const request = question();
    const observed = observation(request);
    expect(await journal.acceptAndDispatch(bind(observed), observed, request, answers, () => true, () => undefined)).toBe(true);
    expect(journal.reconcileCut(2, 10, () => true)).toBeUndefined();
    expect(journal.reconcileCut(2, 11, () => true)).toMatchObject({ decisions: 1, unsettled: 1 });
    expect(journal.resolve(observed, request, resolution(), () => true)).toBe(true);
    expect(journal.reconcileCut(3, 29, () => true)).toBeUndefined();
    const cut = journal.reconcileCut(3, 30, () => true)!;
    expect(cut).toMatchObject({ epoch: 3, cut: 30, decisions: 1, unsettled: 0 });
    expect(cut.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(journal.reconcileCut(3, 30, () => true)).toEqual(cut);
    expect(journal.reconcileCut(3, 30, () => false)).toBeUndefined();
    const resolved = (await readdir(path)).find(name => name.endsWith('.resolved'))!;
    await writeFile(join(path, resolved), '{}', { mode: 0o600 });
    expect(journal.reconcileCut(3, 30, () => true)).toBeUndefined();
  });

  // incomplete or foreign files must not be normalized into no pending operator decisions
  it('refuses an aggregate answer cut containing orphaned or foreign evidence', async () => {
    const { path, journal } = await fixture();
    await writeFile(join(path, '0'.repeat(64) + '.dispatch-unknown'), '{}', { mode: 0o600 });
    expect(journal.reconcileCut(2, 10, () => true)).toBeUndefined();
  });

  // prove both authorization layers and verify durable parent state before the only writer
  it('requires the real app browser authority and durably spends one exact explicit reply', async () => {
    const { path, directory, control, owner, issuer, proof, journal, bind } = await fixture();
    const request = question();
    const observed = observation(request);
    const route = { agentId: scope.ownerAgentId, questionId: observed.questionId, answers };
    const host = new CodexConductorAcceptedAnswers(directory, key, scope);
    const writer = vi.fn(() => {
      expect(readdirSync(path).map(name => name.split('.')[1]).sort()).toEqual(['accepted', 'dispatch-unknown']);
      expect(host.verifyDispatch(observed, request, answers)).toMatchObject({ row: { binding: { ...observed, callback: { requestId: 42 } } } });
      expect(host.consumeDispatch(observed, request, { ...answers, explanation: 'substituted' }, () => true)).toBe(false);
      expect(host.consumeDispatch(observed, request, answers, () => true)).toBe(true);
      expect(host.consumeDispatch(observed, request, answers, () => true)).toBe(false);
      return undefined;
    });
    expect(issuer.authorize(owner, { ...proof, csrf: 'wrong' }, route)).toBeUndefined();
    expect(issuer.authorize(owner, { ...proof, origin: 'https://elsewhere.invalid' }, route)).toBeUndefined();
    expect(issuer.authorize(owner, { ...proof, host: 'elsewhere.invalid' }, route)).toBeUndefined();
    expect(issuer.authorize(owner, { ...proof, cookie: 'forged' }, route)).toBeUndefined();
    const foreign = createCodexConductorBrowserAuthority(auth, control, origin);
    expect(matchesCodexConductorBrowserIssuer(issuer, auth, new ControlService(), origin)).toBe(false);
    expect(matchesCodexConductorBrowserIssuer({ ...issuer }, auth, control, origin)).toBe(false);
    await expect(journal.acceptAndDispatch({} as CodexConductorBrowserAnswer, observed, request, answers, () => true, writer)).resolves.toBe(false);
    await expect(journal.acceptAndDispatch(bind(observed, answers, () => true, foreign), observed, request, answers, () => true, writer)).resolves.toBe(false);
    await expect(host.acceptAndDispatch(bind(observed), observed, request, answers, () => true, writer)).resolves.toBe(false);
    await expect(journal.acceptAndDispatch(bind(observed), observed, request, answers, () => true, writer)).resolves.toBe(true);
    await expect(journal.acceptAndDispatch(bind(observed), observed, request, answers, () => true, writer)).resolves.toBe(false);
    expect(writer).toHaveBeenCalledTimes(1);
    expect(host.verifyDispatch(observed, request, answers)).toBeUndefined();
    const accepted = (await readdir(path)).find(name => name.endsWith('.accepted'))!;
    const content = await readFile(join(path, accepted), 'utf8');
    expect((await stat(join(path, accepted))).mode & 0o777).toBe(0o600);
    expect(content).not.toContain(answers.explanation);
    expect(content).not.toContain(answers.color);
    expect(content).not.toContain(owner.id);
    expect(content).not.toContain(proof.cookie);
    expect(journal.resolve(observed, request, resolution(41), () => true)).toBe(false);
    expect(journal.resolve(observed, request, resolution(42, 'outside'), () => true)).toBe(false);
    expect(journal.resolve(observed, request, resolution(42, 'thread', display.frame), () => true)).toBe(false);
    expect(journal.resolve(observed, request, { sequence: 30, message: { kind: 'notification', method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn' } } } }, () => true)).toBe(false);
    expect(journal.resolve(observed, request, resolution(), () => true)).toBe(true);
    expect(journal.resolve(observed, request, resolution(), () => true)).toBe(true);
    expect((await readdir(path)).map(name => name.split('.')[1]).sort()).toEqual(['accepted', 'dispatch-unknown', 'resolved', 'spent']);
  });

  // in-flight durable ownership handoffs beat late commits even if the initial reservation looked current
  it('rechecks the exact reservation after a queued durable takeover and rejects a regained old generation', async () => {
    const { control, owner, path, journal, bind } = await fixture();
    const other = (await auth.login(testPassword, auth.bootstrap()))!;
    const observed = observation();
    const capability = bind(observed);
    const takeover = control.take(other.id);
    const write = vi.fn(() => undefined);
    await expect(journal.acceptAndDispatch(capability, observed, question(), answers, () => true, write)).resolves.toBe(false);
    await takeover;
    await control.take(owner.id);
    await expect(journal.acceptAndDispatch(capability, observed, question(), answers, () => true, write)).resolves.toBe(false);
    expect(await readdir(path)).toEqual([]);
    expect(write).not.toHaveBeenCalled();
  });

  // do not sign stale presentations, partial answer sets or replaced live connections
  it('rejects changed display fields, partial answers and a display revoked after the final wait', async () => {
    const { path, journal, bind } = await fixture();
    const request = question();
    const changed = question('different description');
    const observed = observation(request);
    const write = vi.fn(() => undefined);
    expect(observation(changed).questionId).not.toEqual(observed.questionId);
    await expect(journal.acceptAndDispatch(bind(observed), observed, changed, answers, () => true, write)).resolves.toBe(false);
    const incomplete = { color: 'Blue' } as typeof answers;
    await expect(journal.acceptAndDispatch(bind(observed, incomplete), observed, request, incomplete, () => true, write)).resolves.toBe(false);
    let live = true;
    const unsettled = journal.acceptAndDispatch(bind(observed, answers, () => live), observed, request, answers, () => true, write);
    live = false;
    await expect(unsettled).resolves.toBe(false);
    expect(await readdir(path)).toEqual([]);
    expect(write).not.toHaveBeenCalled();
  });

  // a failed or interrupted enqueue remains unknown across restart and epoch changes
  it('retains unknown writes, rejects another epoch or answer for the same callback, and settles only on native resolution', async () => {
    const { root, path, directory, control, owner, proof, journal, bind } = await fixture();
    const request = question();
    const observed = observation(request);
    const writer = vi.fn(() => { throw new Error('uncertain socket enqueue'); });
    await expect(journal.acceptAndDispatch(bind(observed), observed, request, answers, () => true, writer)).resolves.toBe(false);
    expect(writer).toHaveBeenCalledTimes(1);
    journal.close();
    const restartedControl = await ControlService.persisted(join(root, 'control.json'));
    expect(restartedControl.connect(owner.id)).toBe(true);
    expect(restartedControl.reservationGeneration(owner.id)).not.toBe(control.reservationGeneration(owner.id));
    const restartedIssuer = createCodexConductorBrowserAuthority(auth, restartedControl, origin);
    const restarted = new CodexConductorAcceptedAnswers(directory, key, scope, restartedIssuer.authority);
    const changed = question('new description');
    const afterReattach = observation(changed, { ...display, epoch: 3, cut: 25 });
    const newAnswer = { ...answers, explanation: 'different value' };
    const route = { agentId: scope.ownerAgentId, questionId: afterReattach.questionId, answers: newAnswer };
    const afterRestart = restartedIssuer.authorize(owner, proof, route);
    expect(bindCodexConductorBrowserAnswer(afterRestart, route, scope.placeId, scope.projectId, () => true)).toBe(true);
    await expect(restarted.acceptAndDispatch(afterRestart!, afterReattach, changed, newAnswer, () => true, writer)).resolves.toBe(false);
    expect(restarted.verifyDispatch(afterReattach, changed, newAnswer)).toBeUndefined();
    expect(restarted.resolve(afterReattach, changed, resolution(), () => true)).toBe(true);
    expect((await readdir(path)).map(name => name.split('.')[1]).sort()).toEqual(['accepted', 'dispatch-unknown', 'resolved']);
    expect(writer).toHaveBeenCalledTimes(1);
  });

  // host spending must not reopen after a late revocation or trust documents signed with a different key
  it('rejects a different verifier key and retains a spent decision if host authority changes before write', async () => {
    const { path, directory, journal, bind } = await fixture();
    const request = question();
    const observed = observation(request);
    await expect(journal.acceptAndDispatch(bind(observed), observed, request, answers, () => true, () => undefined)).resolves.toBe(true);
    const wrong = new CodexConductorAcceptedAnswers(directory, Buffer.alloc(32, 9), scope);
    const host = new CodexConductorAcceptedAnswers(directory, key, scope);
    expect(wrong.verifyDispatch(observed, request, answers)).toBeUndefined();
    expect(wrong.consumeDispatch(observed, request, answers, () => true)).toBe(false);
    expect(host.consumeDispatch(observed, request, answers, () => !readdirSync(path).some(file => file.endsWith('.spent')))).toBe(false);
    expect(host.consumeDispatch(observed, request, answers, () => true)).toBe(false);
    expect(journal.resolve(observed, request, resolution(), () => true)).toBe(true);
  });

  // never turn acceptance-only or partially written evidence into an authorization to retry
  it('retains a revoked accepted row and holds on a partial record or substituted directory', async () => {
    const { root, path, directory, issuer, journal, bind } = await fixture();
    const observed = observation();
    const writer = vi.fn(() => undefined);
    const cancelled = { ...question(), id: 43 };
    expect(journal.resolve(observation(cancelled), cancelled, resolution(43), () => true)).toBe(true);
    await expect(journal.acceptAndDispatch(bind(observed), observed, question(), answers,
      () => !readdirSync(path).some(file => file.endsWith('.accepted')), writer)).resolves.toBe(false);
    expect(journal.verifyDispatch(observed, question(), answers)).toBeUndefined();
    const rows = await readdir(path);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(/\.accepted$/u);
    const restarted = new CodexConductorAcceptedAnswers(directory, key, scope, issuer.authority);
    await expect(restarted.acceptAndDispatch(bind(observed), observed, question(), answers, () => true, writer)).resolves.toBe(false);
    await writeFile(join(path, rows[0]!), '{', { mode: 0o600 });
    expect(restarted.resolve(observed, question(), resolution(), () => true)).toBe(false);
    await expect(restarted.acceptAndDispatch(bind(observed), observed, question(), answers, () => true, writer)).resolves.toBe(false);
    await rename(path, join(root, 'previous'));
    await mkdir(path, { mode: 0o700 });
    await expect(restarted.acceptAndDispatch(bind(observed), observed, question(), answers, () => true, writer)).resolves.toBe(false);
    expect(writer).not.toHaveBeenCalled();
    expect(await readdir(path)).toEqual([]);
  });
});
