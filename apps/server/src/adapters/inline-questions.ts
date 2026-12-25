import { createHash } from 'node:crypto';
import type { InlineQuestion, ShapedQuestion } from './types.js';

/**
 * The identity every Inline question transport agrees on, shared by the three
 * Adapters that produce one: the Codex numbered list parsed off the pane
 * (`codex-questions.ts`), OMX's structured question files (`omx-questions.ts`),
 * and the Claude question the Agent reports through its pane (`claude-questions.ts`).
 *
 * The operator answers the question they saw, and a re-derive at answer time
 * refuses a stale id. Pane captures retain their NUL-joined text/choices
 * identity so the same dialog at two widths yields the same ID. A structured
 * source with an authored record ID additionally scopes the question to
 * that record, even when its successor repeats the same text and choices.
 */
export function inlineQuestionId(text: string, choices: readonly string[], authoredScope?: string): string {
  // preserve the existing unscoped digest and frame structured question fields unambiguously
  const payload = authoredScope === undefined ? [text, ...choices].join('\0') : JSON.stringify([authoredScope, text, choices]);
  return createHash('sha256').update(payload).digest('base64url').slice(0, 22);
}

/** A pane question with its Transport-neutral answer field: one of its choices. */
export function withQuestionShape(question: InlineQuestion): ShapedQuestion {
  const { choices, descriptions } = question;
  return { ...question, field: { kind: 'choice', choices, ...(descriptions === undefined ? {} : { descriptions }) } };
}
