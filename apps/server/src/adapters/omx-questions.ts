import { readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { FileChangeCache } from './file-change-cache.js';
import { inlineQuestionId } from './inline-questions.js';
import { rendererChoiceKeys } from './omx-renderer.js';
import type { InlineQuestion } from './types.js';

/**
 * OMX's structured Inline questions (ADR 0005). Besides the numbered choice list
 * the Codex TUI can draw (parsed in `codex-questions.ts`), OMX writes a question
 * file under the workspace's `.omx/state` addressed at a pane; it is normalised to
 * the same {@link InlineQuestion} shape so the console can render and answer
 * it while distinguishing authored requests with identical displayed choices.
 */

type OmxRecord = { multi_select?: unknown; type?: unknown; kind?: unknown; question_id?: unknown; status?: unknown; question?: unknown; options?: unknown; questions?: unknown; renderer?: { target?: unknown; return_target?: unknown } };
const omxQuestionId = /^question-[A-Za-z0-9_.-]+$/u;
// read one OMX question file addressed at this pane into the unified shape
const readOmxQuestion = (raw: OmxRecord, paneId: string): InlineQuestion | undefined => {
  if (raw.kind !== 'omx.question/v1' || (raw.status !== 'pending' && raw.status !== 'prompting') || raw.renderer?.return_target !== paneId || typeof raw.renderer.target !== 'string' || !/^%\d+$/u.test(raw.renderer.target) || typeof raw.question_id !== 'string' || !omxQuestionId.test(raw.question_id)) return undefined;
  const first = Array.isArray(raw.questions) ? raw.questions[0] as { question?: unknown; options?: unknown } : undefined;
  const text = typeof first?.question === 'string' ? first.question : typeof raw.question === 'string' ? raw.question : undefined;
  const options = Array.isArray(first?.options) ? first.options : Array.isArray(raw.options) ? raw.options : [];
  const choices = options.map(option => option && typeof option === 'object' && typeof (option as { label?: unknown }).label === 'string' ? (option as { label: string }).label : undefined).filter((value): value is string => value !== undefined);
  // unsupported counts stay in the native terminal without failing answer buttons
  return text && choices.length >= 2 && choices.length <= rendererChoiceKeys.length
    ? { id: inlineQuestionId(text, choices, `omx:${raw.question_id}`), text, choices, source: 'structured', pane: { targetPaneId: raw.renderer.target } }
    : undefined;
};

// index the pane address with each stable parsed question rather than the raw json
const questionFiles = new FileChangeCache(async (path: string) => {
  const contents = await readFile(path, 'utf8');
  let parsed: unknown;
  // malformed in-progress writes remain unavailable until the file changes
  try { parsed = JSON.parse(contents) as unknown; } catch { return undefined; }
  // only structured records can address a pane
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const raw = parsed as OmxRecord;
  const paneId = raw.renderer?.return_target;
  // never index a malformed return address
  if (typeof paneId !== 'string') return undefined;
  const question = readOmxQuestion(raw, paneId);
  // question ids are used only as private pending-record selectors
  if (question === undefined || typeof raw.question_id !== 'string') return undefined;
  const entries = Array.isArray(raw.questions) ? raw.questions : [];
  const entry = entries.length === 0 ? raw : entries[0] as { options?: unknown; multi_select?: unknown; type?: unknown };
  // only single-answer records with exact option numbering admit direct numeric keys
  const directChoice = entries.length <= 1 && entry !== undefined && entry !== null && entry.multi_select !== true
    && (entry.type === undefined || entry.type === 'single-answerable')
    && Array.isArray(entry.options) && entry.options.length === question.choices.length;
  return { paneId, recordId: raw.question_id, question, directChoice };
}, { maxEntries: 1_024 });

const workspaceScans = new Map<string, Promise<Map<string, string[]>>>();

// rebuild inventory each scan so new and removed sessions are immediately visible
async function scanWorkspace(workspace: string): Promise<Map<string, string[]>> {
  const questions = new Map<string, string[]>();
  const root = join(workspace, '.omx', 'state');
  const directories = [join(root, 'questions')];
  const sessions = await readdir(join(root, 'sessions'), { withFileTypes: true }).catch(() => []);
  // retain root-before-session precedence
  for (const session of sessions) if (session.isDirectory()) directories.push(join(root, 'sessions', session.name, 'questions'));
  // share one directory walk and file lookup across every pane in this workspace
  for (const directory of directories) for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    // ignore non-question entries as before
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const path = join(directory, entry.name);
    const indexed = await questionFiles.get(path).catch(() => undefined);
    // keep every valid candidate in precedence order for post-scan revalidation
    if (indexed === undefined) continue;
    const candidates = questions.get(indexed.paneId) ?? [];
    candidates.push(path);
    questions.set(indexed.paneId, candidates);
  }
  return questions;
}

// coalesce concurrent pane lookups without delaying subsequent answer validation
async function pendingOmxRecord(workspace: string, paneId: string): Promise<{ path: string; recordId: string; question: InlineQuestion; directChoice: boolean } | undefined> {
  const key = resolve(workspace);
  let scan = workspaceScans.get(key);
  // completed scans are never reused without checking the current inventory
  if (scan === undefined) {
    scan = scanWorkspace(key).finally(() => { workspaceScans.delete(key); });
    workspaceScans.set(key, scan);
  }
  // resolved candidates must neither return nor hide a still-pending successor
  for (const path of (await scan).get(paneId) ?? []) {
    const indexed = await questionFiles.get(path).catch(() => undefined);
    // skip candidates answered, removed or retargeted while other files were scanned
    if (indexed?.paneId !== paneId) continue;
    const question = indexed.question;
    // keep callers from mutating the retained parsed question
    return { path, recordId: indexed.recordId, directChoice: indexed.directChoice, question: { ...question, choices: [...question.choices] } };
  }
  return undefined;
}

// publish the original inline question without leaking the private state path
export async function pendingOmxQuestion(workspace: string, paneId: string): Promise<InlineQuestion | undefined> {
  return (await pendingOmxRecord(workspace, paneId))?.question;
}

// resolve a verified renderer's exact selector, rejecting state symlinks outside the workspace
export async function pendingOmxRendererRecord(workspace: string, paneId: string): Promise<Awaited<ReturnType<typeof pendingOmxRecord>>> {
  const current = await pendingOmxRecord(workspace, paneId);
  // a disappeared or answered question grants no input
  if (current === undefined) return undefined;
  const [canonicalWorkspace, path] = await Promise.all([realpath(workspace), realpath(current.path)]).catch(() => []);
  // map only a canonical workspace root, not a symlink in the question tree
  if (canonicalWorkspace === undefined || path === undefined) return undefined;
  const within = relative(resolve(workspace), current.path);
  return within.startsWith('.omx/state/') && !isAbsolute(within) && path === join(canonicalWorkspace, within)
    ? { ...current, path } : undefined;
}
