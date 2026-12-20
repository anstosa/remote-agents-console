import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import type { WorktreeInventory, WorktreeInventoryEvent } from '../discovery/service.js';
import { gitEnv } from '../tmux/command.js';
import type { AnalyticsGap } from './events.js';

const tickMs = 60_000;
const inventoryMs = 120_000;
const jobsPerTick = 16;
const concurrency = 2;
const capacity = 64;
const jobMs = 5_000;
const outputCap = 64 * 1024;
const candidateCap = 200;
const fullHash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const unsafePath = /[\u0000-\u001f\u007f]/u;

type Project = WorktreeInventory['projects'][number];
type Target = { id: string; path: string; project: string; repository: string };
type Cursor = { repository: string; incarnation: string; baseline: string; head: string };
type Check = { cursor: Cursor; candidates: readonly string[]; baseline: boolean; gap?: 'incarnation' | 'enumeration' };
type Problem = 'inventory' | 'missed' | 'capacity' | 'poll' | 'retired';
type Slot = { target: Target; cursor?: Cursor; due: number; success?: number; problem?: Problem; authority: number; rebaseline?: boolean; needsCheckpoint?: boolean };
type Pending = { slot: Slot; token: number };
type CoverageTransition = { worktree?: string; at: number; reason: Problem };

// only opaque local keys and scalar observations may cross into storage
export type GitObservation =
  | { type: 'observation'; worktree: string; at: number; checkpoint: string; candidates: readonly { global: string; worktree: string }[]; baseline: boolean; gap?: 'incarnation' | 'enumeration'; recover?: false }
  | ({ type: 'gap' } & CoverageTransition)
  | ({ type: 'recovered' } & CoverageTransition);

// the sink decides both ledgers and commits each accepted observation atomically
export type GitObservationOptions = {
  project: (domain: string, ...parts: string[]) => string | undefined;
  record: (frame: GitObservation, authorized?: () => boolean) => Promise<boolean>;
  refresh: () => Promise<unknown>;
  coverage?: () => readonly AnalyticsGap[];
  now?: () => number;
  probe?: (target: Target, cursor?: Cursor) => Promise<Check | undefined>;
};

export type GitAnalyticsDiagnostics = {
  inventoryAt?: number;
  overflow: number;
  worktrees: Array<{ id: string; status: 'fresh' | 'warming' | Problem; lastSuccess?: number; due?: number }>;
};

// duration includes a complete fair rotation and one tick of completion slack
export const gitPollFreshness = (admitted: number): number => (Math.ceil(admitted / jobsPerTick) + 1) * tickMs;

// wait for the child to close even after cancelling it so its slot is never reused early
function readGit(path: string, args: string[], budget: { deadline: number; output: number }): Promise<string | undefined> {
  const remaining = Math.floor(budget.deadline - performance.now());
  // decline new processes once the shared job budget expires
  if (remaining <= 0 || budget.output <= 0) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const child = spawn('/usr/bin/git', ['-C', path, ...args], {
      shell: false,
      env: { ...gitEnv(), GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const output: Buffer[] = [];
    let stopped = false;
    // stop a timed out or oversized read without releasing its slot
    const stop = () => { stopped = true; child.kill('SIGKILL'); };
    const timer = setTimeout(stop, remaining);
    child.stdout?.on('data', (data: Buffer) => {
      budget.output -= data.length;
      // reject the entire job rather than truncating evidence
      if (budget.output < 0) { stop(); return; }
      // ignore chunks delivered during cancellation
      if (!stopped) output.push(data);
    });
    // close also follows spawn errors, preserving one terminal path
    child.once('error', () => { stopped = true; });
    child.once('close', code => {
      clearTimeout(timer);
      resolve(!stopped && code === 0 && performance.now() <= budget.deadline ? Buffer.concat(output).toString('utf8') : undefined);
    });
  });
}

// use birth time when available to distinguish a recreated inode from a retained checkout
async function directoryIdentity(path: string): Promise<string | undefined> {
  const info = await lstat(path, { bigint: true });
  return info.isDirectory() && info.birthtimeNs > 0n ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : undefined;
}

// verify git resolved exactly the discovered checkout and repository
async function location(target: Target, budget: { deadline: number; output: number }): Promise<{ repository: string; incarnation: string } | undefined> {
  const output = await readGit(target.path, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir', '--is-shallow-repository'], budget);
  const lines = output?.replace(/\n$/u, '').split('\n');
  // malformed paths and shallow histories cannot establish bounded reachability
  if (lines === undefined || lines.length !== 4 || lines[3] !== 'false' || lines.slice(0, 3).some(path => unsafePath.test(path))) return undefined;
  const [root, metadata, common] = await Promise.all([realpath(lines[0]!), realpath(lines[1]!), realpath(lines[2]!)]);
  // don't follow git upward into a surrounding repository or to a different project
  if (root !== target.path || common !== target.repository) return undefined;
  const [tree, git, repository] = await Promise.all([directoryIdentity(root), directoryIdentity(metadata), directoryIdentity(common)]);
  // unproved physical identity cannot link two observations
  if (tree === undefined || git === undefined || repository === undefined) return undefined;
  return { repository: JSON.stringify([common, repository]), incarnation: JSON.stringify([root, tree, metadata, git]) };
}

// read a full head without branch names or user supplied revision expressions
async function readHead(path: string, budget: { deadline: number; output: number }): Promise<string | undefined> {
  const head = (await readGit(path, ['rev-parse', '--verify', 'HEAD^{commit}'], budget))?.trim();
  return head !== undefined && fullHash.test(head) ? head : undefined;
}

// collect newly reachable commits without traversing or storing authorship
export async function probeGitWorktree(target: Target, previous?: Cursor): Promise<Check | undefined> {
  const budget = { deadline: performance.now() + jobMs, output: outputCap };
  try {
    // reject ambiguous path framing before invoking git
    if (unsafePath.test(target.path) || unsafePath.test(target.repository)) return undefined;
    const head = await readHead(target.path, budget);
    const where = await location(target, budget);
    // avoid creating even a baseline with unknown identity
    if (head === undefined || where === undefined || await realpath(target.path) !== target.path) return undefined;
    const continuous = previous !== undefined && where.repository === previous.repository && where.incarnation === previous.incarnation;
    let cursor: Cursor = { ...where, baseline: continuous ? previous.baseline : head, head };
    let baseline = !continuous;
    let gap: Check['gap'] = !continuous && previous !== undefined ? 'incarnation' : undefined;
    let candidates: string[] = [];
    // skip unchanged heads and reject all malformed or over-cap enumerations
    if (continuous && previous.head !== head) {
      const output = await readGit(target.path, ['rev-list', `--max-count=${candidateCap + 1}`, head, `^${previous.head}`, `^${previous.baseline}`, '--'], budget);
      candidates = output === undefined || output === '' ? [] : output.trimEnd().split('\n');
      // a failed traversal must not silently advance to a newer head
      if (output === undefined || candidates.length > candidateCap || candidates.some(hash => hash.length !== head.length || !fullHash.test(hash))) {
        // a revalidated baseline may resume after a failed traversal but never without a gap
        cursor = { ...where, baseline: head, head };
        candidates = [];
        baseline = true;
        gap = 'enumeration';
      }
    }
    const current = await location(target, budget);
    const currentHead = await readHead(target.path, budget);
    // fence checkout replacement and head changes during enumeration
    if (current?.incarnation !== where.incarnation || current.repository !== where.repository || currentHead !== head || performance.now() > budget.deadline) return undefined;
    return { cursor, candidates, baseline, ...(gap === undefined ? {} : { gap }) };
  } catch { return undefined; }
}

export class GitAnalyticsObserver {
  private readonly slots = new Map<string, Slot>();
  private readonly parked = new Map<string, Slot>();
  private projects = new Map<string, Project>();
  private targets = new Map<string, Target>();
  private revision = -1;
  private inventoryAt?: number;
  private pending: Pending[] = [];
  private active = 0;
  private tickToken = 0;
  private inflightRefresh?: Promise<unknown>;
  private interval?: ReturnType<typeof setInterval>;
  private closed = false;
  private readonly inFlight = new Set<string>();
  private readonly globalGaps = new Map<Problem, symbol>();
  private readonly recovering = new Set<string>();
  private readonly now: () => number;
  private readonly probe: NonNullable<GitObservationOptions['probe']>;

  // keep timing and probe seams local to the observer
  constructor(private readonly options: GitObservationOptions) {
    this.now = options.now ?? Date.now;
    this.probe = options.probe ?? probeGitWorktree;
  }

  // start a single loop without coupling metadata refresh to request handling
  start(): void {
    // a closed observer cannot reclaim old poll results
    if (this.closed || this.interval !== undefined) return;
    this.tick();
    this.interval = setInterval(() => { /* keep one bounded cadence */ this.tick(); }, tickMs);
    this.interval.unref();
  }

  // withdraw all authority and let already bounded children release their slots
  close(): void {
    this.closed = true;
    this.pending = [];
    clearInterval(this.interval);
  }

  // only newest accepted inventory can authorize scans or retirement
  inventory(event: WorktreeInventoryEvent): void {
    // ignore notifications arriving after shutdown
    if (this.closed) return;
    // invalidation is not a completed inventory or a retirement
    if (event.type === 'invalidated') {
      this.inventoryAt = undefined;
      this.pending = [];
      // invalidate active poll authority even if the same checkout promptly reappears
      for (const slot of this.slots.values()) slot.authority += 1;
      return;
    }
    const snapshot = event.inventory;
    // never replace a newer accepted view with a superseded reply
    if (snapshot.revision <= this.revision) return;
    this.revision = snapshot.revision;
    this.inventoryAt = snapshot.at;
    this.projects = new Map(snapshot.projects.map(project => { /* index exact project authority */ return [project.id, project]; }));
    this.targets = new Map();
    // ignore absence claims from incomplete projects
    for (const project of snapshot.projects) {
      // only a complete project contributes scan targets
      if (!project.complete) continue;
      // carry exactly the private path and project identities
      for (const target of project.worktrees) this.targets.set(target.id, { ...target, project: project.id, repository: project.repository });
    }
    this.reconcile();
  }

  // compare current authority and coordinate one bounded scheduling tick
  tick(): void {
    // stop cleanly and never stack refresh requests
    if (this.closed) return;
    this.reconcile();
    const now = this.now();
    // only genuine deadline misses count as per-worktree poll gaps
    for (const slot of this.slots.values()) {
      // inventory gaps are distinguished from a healthy but slow rotation
      if (this.current(slot) && now > slot.due) this.report(slot, 'missed');
    }
    const token = ++this.tickToken;
    this.pending = [];
    // move scheduled entries to the back to keep rotation fair under slow jobs
    for (const slot of this.slots.values()) {
      // select before rotation so map reinsertion cannot repeat a job in the batch
      if (this.pending.length === jobsPerTick) break;
      // pending old work must neither be queued twice nor consume today's start budget
      if (!this.inFlight.has(slot.target.id) && this.current(slot)) this.pending.push({ slot, token });
    }
    // reinsert only this bounded batch in its selected order
    for (const { slot } of this.pending) {
      this.slots.delete(slot.target.id);
      this.slots.set(slot.target.id, slot);
    }
    this.pump();
    // request coalesced discovery without waiting or allowing concurrent refreshes
    if (this.inflightRefresh === undefined) {
      const task = Promise.resolve().then(() => {
        // close may run before the deferred tick callback
        return this.closed ? undefined : this.options.refresh();
      }).catch(() => undefined);
      this.inflightRefresh = task;
      void task.finally(() => {
        // don't clear a newer refresh owner
        if (this.inflightRefresh === task) this.inflightRefresh = undefined;
      });
    }
  }

  // expose only projected freshness diagnostics for admitted targets
  diagnostics(): GitAnalyticsDiagnostics {
    const now = this.now();
    const fresh = this.inventoryFresh();
    const worktrees: GitAnalyticsDiagnostics['worktrees'] = [];
    // return only opaque aliases and observation timestamps
    for (const slot of [...this.slots.values(), ...this.parked.values()]) {
      const id = this.options.project('worktree', slot.target.id);
      // not having a ready store identity cannot imply metric coverage
      if (id === undefined) continue;
      let status: GitAnalyticsDiagnostics['worktrees'][number]['status'] = slot.problem ?? (slot.success === undefined ? 'warming' : 'fresh');
      // distinguish an exceeded poll deadline from a source or admission outage
      if (!this.current(slot)) status = fresh && this.targets.has(slot.target.id) ? 'capacity' : 'inventory';
      else if (now > slot.due) status = 'missed';
      worktrees.push({ id, status, lastSuccess: slot.success, due: slot.due });
    }
    // give a bounded preview of excess fresh targets without scheduling them
    if (fresh) {
      // prefer surfacing overflow over omitting it from per-worktree diagnostics
      for (const id of this.targets.keys()) {
        // the total overflow count remains exact even when the preview fills
        if (worktrees.length >= capacity * 3) break;
        // retained rows already include their current status
        if (this.slots.has(id) || this.parked.has(id)) continue;
        const projected = this.options.project('worktree', id);
        // do not surface any unprojected identity
        if (projected !== undefined) worktrees.push({ id: projected, status: 'capacity' });
      }
    }
    return { inventoryAt: this.inventoryAt, overflow: this.overflow(), worktrees };
  }

  // count unsupported capacity separately from stale inventory
  private overflow(): number {
    return Math.max(0, this.targets.size - capacity);
  }

  // use only a fresh accepted publication to authorize a read
  private inventoryFresh(): boolean {
    const now = this.now();
    return this.inventoryAt !== undefined && now >= this.inventoryAt && now - this.inventoryAt <= inventoryMs;
  }

  // an unchanged exact identity may continue under a newer complete publication
  private current(slot: Slot): boolean {
    const target = this.targets.get(slot.target.id);
    return !this.closed && this.inventoryFresh() && this.slots.get(slot.target.id) === slot && target !== undefined && target.path === slot.target.path && target.project === slot.target.project && target.repository === slot.target.repository;
  }

  // maintain sticky bounded admissions and avoid retiring on failed scans
  private reconcile(): void {
    const fresh = this.inventoryFresh();
    const complete = fresh && [...this.projects.values()].every(project => { /* distinguish failed project lists */ return project.complete; });
    // first publication establishes inventory coverage, not a startup outage
    if (this.revision >= 0) this.globalGap('inventory', !complete);
    // suspect inventory cannot certify that an existing overflow has cleared
    if (complete || fresh && this.overflow() > 0) this.globalGap('capacity', this.overflow() > 0);
    // only complete inventory can reconcile durable absences after restart
    if (complete) this.reconcileCoverage();
    const now = this.now();
    // preserve incomplete projects and retire only on fresh complete evidence
    for (const [id, slot] of [...this.slots, ...this.parked]) {
      const project = this.projects.get(slot.target.project);
      const target = this.targets.get(id);
      // only a complete accepted inventory can omit an entire project or worktree
      if (complete && target === undefined) {
        this.report(slot, 'retired');
        this.slots.delete(id);
        this.parked.delete(id);
        continue;
      }
      // unavailable or partly omitted inventories park rather than retire known entities
      if (!fresh || !project?.complete || target === undefined) {
        this.report(slot, 'inventory');
        // an already parked slot has no authority to withdraw
        if (this.slots.get(id) === slot) {
          slot.authority += 1;
          this.slots.delete(id);
          this.parked.set(id, slot);
        }
        continue;
      }
      // a changed target cannot reuse in-flight authority or assume checkout continuity
      if (target.path !== slot.target.path || target.repository !== slot.target.repository || target.project !== slot.target.project) {
        slot.authority += 1;
        slot.target = target;
        slot.cursor = undefined;
        slot.rebaseline = true;
        slot.success = undefined;
        this.report(slot, 'retired');
      }
    }
    // lost inventory already has an explicit gap before bounded cursor eviction
    while (this.parked.size > capacity) this.parked.delete(this.parked.keys().next().value!);
    // stale inventories preserve only the last view for diagnostics
    if (!fresh) return;
    const due = now + gitPollFreshness(Math.min(capacity, this.targets.size));
    const keys = [...this.targets.keys()].sort();
    // fill only free capacity in deterministic order
    for (const id of keys) {
      // cap all admitted working state and disallow duplicate admissions
      if (this.slots.size === capacity) break;
      // existing rows retain their place and due deadline
      if (this.slots.has(id)) continue;
      const target = this.targets.get(id)!;
      const prior = this.parked.get(id);
      this.parked.delete(id);
      // re-admission starts a new due period only after a recorded inventory gap
      this.slots.set(id, prior === undefined ? { target, due, authority: 0 } : { ...prior, target, due });
    }
  }

  // reconcile projected durable coverage under the exact fresh inventory revision
  private reconcileCoverage(): void {
    const gaps = this.options.coverage?.();
    // skip the projection pass when there is no durable outage to reconcile
    if (!gaps?.length) return;
    const present = new Set<string>();
    // every target must be projected before absence has exact authority
    for (const id of this.targets.keys()) {
      const projected = this.options.project('worktree', id);
      // missing identity is not evidence of omission
      if (projected === undefined) return;
      present.add(projected);
    }
    const revision = this.revision;
    // invalidation or a superseding revision revokes queued recovery
    const authorized = () => !this.closed && this.revision === revision
      && this.inventoryFresh() && [...this.projects.values()].every((project) => project.complete);
    // keep recovery work bounded independently from the inventory size
    for (const gap of gaps) {
      // let subsequent ticks drain any remaining durable scopes
      if (this.recovering.size === capacity) break;
      const worktree = gap.worktree;
      const reason = worktree !== undefined ? 'retired'
        : gap.reason === 'inventory' ? 'inventory' : gap.reason === 'capacity' && this.overflow() === 0 ? 'capacity' : undefined;
      // retained scopes close only after a successful actual poll
      if (reason === undefined || worktree !== undefined && present.has(worktree)) continue;
      const identity = worktree ?? reason;
      // avoid double writing an in-process global transition
      if (this.recovering.has(identity) || worktree === undefined && this.globalGaps.has(reason)) continue;
      this.recovering.add(identity);
      void this.record({ type: 'recovered', at: this.now(), worktree, reason }, authorized).finally(() => {
        this.recovering.delete(identity);
      });
    }
  }

  // start no more than two children even if a killed child has not closed
  private pump(): void {
    // skip stale pending jobs rather than carrying them across ticks
    while (!this.closed && this.active < concurrency && this.pending.length > 0) {
      const next = this.pending.shift()!;
      const id = next.slot.target.id;
      // revalidate immediately before starting so cached rows cannot start a poll
      if (next.token !== this.tickToken || !this.current(next.slot) || this.inFlight.has(id)) continue;
      this.active += 1;
      this.inFlight.add(id);
      void this.scan(next.slot).finally(() => {
        this.active -= 1;
        this.inFlight.delete(id);
        this.pump();
      });
    }
  }

  // commit the projected candidate frame before advancing any source checkpoint
  private async scan(slot: Slot): Promise<void> {
    const authority = slot.authority;
    const cursor = slot.cursor;
    const target = slot.target;
    // retain exact slot and cursor identity through the native read and write
    const current = () => this.current(slot) && slot.authority === authority && slot.cursor === cursor && slot.target === target;
    try {
      const result = await this.probe(target, cursor);
      // authority is rechecked after private filesystem identity verification
      if (!current()) return;
      // a failed scan never establishes a zero or advances the cursor
      if (result === undefined) { this.report(slot, 'poll'); return; }
      const at = this.now();
      const gap = result.gap ?? (slot.rebaseline ? 'incarnation' : undefined);
      const projected = this.project(target.id, result, at, gap);
      const complete = [...this.projects.values()].every((project) => project.complete);
      // reject evidence when the analytics identity store is unavailable
      if (projected === undefined || !current()) { this.report(slot, 'poll'); return; }
      // don't create redundant durable cursor frames for unchanged successful polls
      if (cursor === undefined || result.baseline || result.cursor.head !== cursor.head || slot.problem !== undefined || complete && slot.needsCheckpoint) {
        const revision = this.revision;
        // the writer checks this again at append rather than trusting queued evidence
        const authorized = () => current() && this.revision === revision;
        const accepted = await this.record(complete ? projected : { ...projected, recover: false }, authorized);
        // no source checkpoint can advance on a rejected journal operation
        if (!accepted) {
          // distinguish a stale admission from a failure under current authority
          if (authorized()) this.report(slot, 'poll');
          return;
        }
      }
      // stale completions do not update a retired or unavailable slot
      if (!current()) return;
      slot.cursor = result.cursor;
      slot.success = at;
      slot.problem = undefined;
      slot.rebaseline = false;
      // a subsequent successful scan closes the uncertainty opened by rebaselining
      slot.needsCheckpoint = gap !== undefined || !complete;
      slot.due = at + gitPollFreshness(this.slots.size);
    } catch {
      // reporter failures cannot cross an authority change
      if (current()) this.report(slot, 'poll');
    }
  }

  // derive opaque keys before a candidate can leave the observer
  private project(id: string, result: Check, at: number, gap?: Check['gap']): Extract<GitObservation, { type: 'observation' }> | undefined {
    const worktree = this.options.project('worktree', id);
    const checkpoint = this.options.project('git-checkpoint', id, result.cursor.repository, result.cursor.incarnation, result.cursor.baseline, result.cursor.head);
    // no raw identity is valid at the journal boundary
    if (worktree === undefined || checkpoint === undefined) return undefined;
    const candidates = [];
    // derive separate global repository and per-worktree ledgers
    for (const hash of result.candidates) {
      const global = this.options.project('git-commit', result.cursor.repository, hash);
      const scoped = this.options.project('git-worktree-commit', result.cursor.repository, id, hash);
      // all-or-nothing projection keeps the checkpoint and both ledgers aligned
      if (global === undefined || scoped === undefined) return undefined;
      candidates.push({ global, worktree: scoped });
    }
    return { type: 'observation', at, worktree, checkpoint, candidates, baseline: result.baseline, ...(gap === undefined ? {} : { gap }) };
  }

  // record a scoped coverage transition without retrying on every healthy tick
  private report(slot: Slot, reason: Problem): void {
    // retired former slots may report only their retirement
    if (this.closed || slot.problem === reason || reason !== 'retired' && this.slots.get(slot.target.id) !== slot && this.parked.get(slot.target.id) !== slot) return;
    const worktree = this.options.project('worktree', slot.target.id);
    slot.problem = reason;
    // unavailable projection cannot accidentally create a global observation
    if (worktree === undefined) return;
    void this.record({ type: 'gap', worktree, at: this.now(), reason }).then(accepted => {
      // permit retry of a coverage gap the journal could not accept
      if (!accepted && slot.problem === reason) slot.problem = undefined;
    });
  }

  // emit only changes in global coverage for boundedness
  private globalGap(reason: Problem, open: boolean): void {
    const active = this.globalGaps.get(reason);
    // publish recovery only when the underlying inventory now proves it
    if (!open) {
      // there is nothing to close before a real outage
      if (active === undefined) return;
      this.globalGaps.delete(reason);
      this.recovering.add(reason);
      const revision = this.revision;
      // queued global recoveries have no authority after stale or incomplete inventory
      const authorized = () => !this.closed && this.revision === revision && this.inventoryFresh() &&
        [...this.projects.values()].every((project) => project.complete) &&
        (reason !== 'capacity' || this.overflow() === 0);
      void this.record({ type: 'recovered', at: this.now(), reason }, authorized).then(accepted => {
        this.recovering.delete(reason);
        // retry a rejected close without undoing a newer outage
        if (!accepted && !this.globalGaps.has(reason)) this.globalGaps.set(reason, active);
      });
      return;
    }
    // a repeated symptom remains one coverage transition
    if (active !== undefined) return;
    const token = Symbol();
    this.globalGaps.set(reason, token);
    void this.record({ type: 'gap', at: this.now(), reason }).then(accepted => {
      // retry on later ticks if the sink rejected this transition
      if (!accepted && this.globalGaps.get(reason) === token) this.globalGaps.delete(reason);
    });
  }

  // analytics failures remain invisible to the core console call path
  private async record(frame: GitObservation, authorized?: () => boolean): Promise<boolean> {
    try { return !this.closed && await this.options.record(frame, authorized); } catch { return false; }
  }
}
