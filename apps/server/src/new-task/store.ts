import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { NewTaskWindow } from '../launch/service.js';
import { serverCheckout } from '../workspaces/server-checkout.js';

const identifier = z.string().min(1).max(512).refine(value => !value.includes('\0'));
const socket = z.object({ fingerprint: identifier, path: identifier, device: z.number().int().nonnegative(), inode: z.number().int().nonnegative() }).strict();
const window = z.object({ pane: identifier, socket, session: identifier, cwd: identifier, placeId: identifier, operationId: identifier, taskFingerprint: z.string().regex(/^[a-f0-9]{64}$/u) }).strict();
const operation = z.object({
  operationId: identifier,
  agentId: identifier,
  processGeneration: z.number().int().nonnegative(),
  holderPid: z.number().int().positive(),
  holderStartTime: z.string().regex(/^\d+$/u),
  placeId: identifier,
  worktreeId: identifier,
  taskFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  taskId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u),
  state: z.enum(['prepared', 'task-started', 'complete']),
  window: window.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
}).strict().superRefine((value, context) => {
  // require a verified task window after preparation
  if (value.state !== 'prepared' && value.window === undefined) context.addIssue({ code: 'custom', message: 'task window missing' });
  // bind every stored window to its owning operation
  if (value.window !== undefined && (value.window.operationId !== value.operationId || value.window.placeId !== value.placeId || value.window.taskFingerprint !== value.taskFingerprint)) context.addIssue({ code: 'custom', message: 'task window identity mismatch' });
});
const document = z.object({ version: z.literal(1), operations: z.array(operation).max(100) }).strict();

export type NewTaskOperation = z.infer<typeof operation>;
type NewTaskDocument = z.infer<typeof document>;

export class NewTaskOperationStore {
  private serialization = Promise.resolve();

  // keep task recovery in private console state by default
  constructor(private readonly file = join(serverCheckout(), '.data/new-task-operations.json'), private readonly now = () => new Date()) {}

  // return one immutable operation by its server id
  async get(operationId: string): Promise<NewTaskOperation | undefined> {
    return await this.serialized(async () => structuredClone((await this.read()).operations.find(candidate => candidate.operationId === operationId)));
  }

  // detect a conflicting unfinished fence before accepting changed task configuration
  async unfinished(agentId: string): Promise<NewTaskOperation | undefined> {
    return await this.serialized(async () => structuredClone((await this.read()).operations.find(candidate => candidate.agentId === agentId && candidate.state !== 'complete')));
  }

  // persist the operation fence before opening its task window
  async create(input: Omit<NewTaskOperation, 'state' | 'createdAt' | 'updatedAt' | 'window'>): Promise<NewTaskOperation> {
    return await this.serialized(async () => {
      const value = await this.read();
      const existing = value.operations.find(candidate => candidate.operationId === input.operationId);
      // make an exact duplicate preparation idempotent
      if (existing !== undefined) return structuredClone(existing);
      const at = this.now().toISOString();
      const created: NewTaskOperation = { ...input, state: 'prepared', createdAt: at, updatedAt: at };
      value.operations.push(created);
      // retain all unfinished recovery fences and the newest completed history
      while (value.operations.length > 100) {
        const completed = value.operations.findIndex(candidate => candidate.state === 'complete');
        // refuse to discard unfinished ownership state
        if (completed < 0) throw new Error('new task operation storage is full');
        value.operations.splice(completed, 1);
      }
      await this.write(value);
      return structuredClone(created);
    });
  }

  // record the exact verified task window before attempting holder close
  async taskStarted(operationId: string, taskWindow: NewTaskWindow): Promise<NewTaskOperation | undefined> {
    return await this.update(operationId, current => current.state === 'complete' ? current : { ...current, state: 'task-started', window: taskWindow });
  }

  // retain completion so repeated requests never start another task
  async complete(operationId: string): Promise<NewTaskOperation | undefined> {
    return await this.update(operationId, current => current.window === undefined ? current : { ...current, state: 'complete' });
  }

  // serialize and atomically publish one bounded operation transition
  private async update(operationId: string, mutate: (current: NewTaskOperation) => NewTaskOperation): Promise<NewTaskOperation | undefined> {
    return await this.serialized(async () => {
      const value = await this.read();
      const index = value.operations.findIndex(candidate => candidate.operationId === operationId);
      // leave unknown operation ids untouched
      if (index < 0) return undefined;
      const changed = { ...mutate(value.operations[index]!), updatedAt: this.now().toISOString() };
      value.operations[index] = operation.parse(changed);
      await this.write(value);
      return structuredClone(value.operations[index]);
    });
  }

  // run one read-modify-write sequence at a time
  private async serialized<T>(effect: () => Promise<T>): Promise<T> {
    const result = this.serialization.then(effect, effect);
    this.serialization = result.then(() => undefined, () => undefined);
    return await result;
  }

  // load only the strict current schema; a corrupt fence must fail closed
  private async read(): Promise<NewTaskDocument> {
    try {
      return document.parse(JSON.parse(await readFile(this.file, 'utf8')));
    } catch (error) {
      // initialize only a genuinely absent journal
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, operations: [] };
      throw error;
    }
  }

  // replace the owner-private journal atomically
  private async write(value: NewTaskDocument): Promise<void> {
    const parsed = document.parse(value);
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const next = `${this.file}.next`;
    await writeFile(next, JSON.stringify(parsed), { mode: 0o600 });
    await rename(next, this.file);
  }
}
