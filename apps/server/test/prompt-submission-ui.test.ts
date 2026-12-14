import { describe, expect, it, vi } from 'vitest';
import { PromptSubmissionTracker } from '../../web/src/prompt-submission.js';

// exercise committed evidence independently of network and react scheduling
describe('prompt submission presentation', () => {
  // acceptance cannot release the loading indicator before presentation evidence
  it('requires the exact queue receipt and ignores stale or unrelated queue counts', () => {
    const tracker = new PromptSubmissionTracker();
    const complete = vi.fn();
    tracker.observe('agent', 'queue', [{ id: 'old', text: 'Repeat' }]);
    const submission = tracker.begin('agent', 'Repeat', false, true, complete);
    submission.accept('new');
    tracker.observe('agent', 'queue', [{ id: 'old', text: 'Repeat' }, { id: 'unrelated', text: 'Repeat' }]);
    expect(complete).not.toHaveBeenCalled();
    tracker.observe('agent', 'queue', [{ id: 'old', text: 'Repeat' }, { id: 'new', text: 'Repeat' }]);
    tracker.observe('agent', 'queue', [{ id: 'new', text: 'Repeat' }]);
    expect(complete).toHaveBeenCalledOnce();
  });

  // a rendered receipt may race ahead of the successful post response
  it('retains evidence that committed before acceptance', () => {
    const tracker = new PromptSubmissionTracker();
    const complete = vi.fn();
    const submission = tracker.begin('agent', 'Prompt', false, true, complete);
    tracker.observe('agent', 'transcript', [{ id: 'message', promptId: 'receipt', text: 'Prompt' }]);
    expect(complete).not.toHaveBeenCalled();
    submission.accept('receipt');
    expect(complete).toHaveBeenCalledOnce();
  });

  // a saved prompt is not proof that a native transcript has rendered its user row
  it('requires the structured user receipt rather than fresh rac history', () => {
    const tracker = new PromptSubmissionTracker();
    const complete = vi.fn();
    const submission = tracker.begin('agent', 'Prompt', false, true, complete);
    submission.accept('receipt');
    tracker.observe('agent', 'history', [{ id: 'history', text: 'Prompt' }]);
    tracker.observe('agent', 'transcript', [{ id: 'other', promptId: 'unrelated', text: 'Prompt' }]);
    expect(complete).not.toHaveBeenCalled();
    tracker.observe('agent', 'transcript', [{ id: 'actual', promptId: 'receipt', text: '$typed-skill' }]);
    expect(complete).toHaveBeenCalledOnce();
  });

  // terminal history can confirm only a newly committed matching entry
  it('ignores older identical terminal history and unrelated new entries', () => {
    const tracker = new PromptSubmissionTracker();
    const complete = vi.fn();
    tracker.observe('agent', 'history', [{ id: 'old', text: 'Prompt' }]);
    const submission = tracker.begin('agent', 'Prompt', false, false, complete);
    submission.accept('receipt');
    tracker.observe('agent', 'history', [{ id: 'old', text: 'Prompt' }, { id: 'other', text: 'Other' }]);
    expect(complete).not.toHaveBeenCalled();
    tracker.observe('agent', 'history', [{ id: 'actual', promptId: 'receipt', text: 'Prompt' }]);
    expect(complete).toHaveBeenCalledOnce();
  });

  // staging changes the recorded text but never the queue receipt identity
  it('accepts staged attachment history including attachment-only submissions', () => {
    const tracker = new PromptSubmissionTracker();
    const complete = vi.fn();
    const submission = tracker.begin('agent', '', true, false, complete);
    submission.accept('receipt');
    tracker.observe('agent', 'history', [{ id: 'actual', promptId: 'receipt', text: 'Attached files:\n@.rac-attachments/file.png' }]);
    expect(complete).toHaveBeenCalledOnce();
  });

  // cancellation cannot let late responses finish an unrelated successor
  it('isolates canceled submissions and separate agents', () => {
    const tracker = new PromptSubmissionTracker();
    const canceled = vi.fn();
    const complete = vi.fn();
    const first = tracker.begin('agent', 'Prompt', false, true, canceled);
    first.cancel();
    const second = tracker.begin('agent', 'Prompt', false, true, complete);
    second.accept('second');
    first.cancel();
    tracker.observe('other-agent', 'transcript', [{ id: 'other', text: 'Prompt', promptId: 'second' }]);
    tracker.observe('agent', 'transcript', [{ id: 'first', text: 'Prompt', promptId: 'first' }]);
    expect(complete).not.toHaveBeenCalled();
    tracker.observe('agent', 'transcript', [{ id: 'second', text: 'Prompt', promptId: 'second' }]);
    expect(canceled).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledOnce();
  });

  // replacing a mounted viewer does not discard pending delivery ownership
  it('keeps confirmation pending across empty remounted surfaces', () => {
    const tracker = new PromptSubmissionTracker();
    const complete = vi.fn();
    const submission = tracker.begin('agent', 'Prompt', false, true, complete);
    submission.accept('receipt');
    tracker.observe('agent', 'queue', []);
    tracker.observe('agent', 'transcript', []);
    expect(complete).not.toHaveBeenCalled();
    tracker.observe('agent', 'transcript', [{ id: 'actual', promptId: 'receipt', text: 'Prompt' }]);
    expect(complete).toHaveBeenCalledOnce();
  });

  // accepted confirmation failures stay distinct from rejected submissions
  it('reports a bounded confirmation error without depending on a mounted viewer', () => {
    vi.useFakeTimers();
    try {
      const tracker = new PromptSubmissionTracker(60_000);
      const complete = vi.fn();
      const unconfirmed = vi.fn();
      const submission = tracker.begin('agent', 'Prompt', false, true, complete, unconfirmed);
      vi.advanceTimersByTime(120_000);
      expect(complete).not.toHaveBeenCalled();
      submission.accept('receipt');
      vi.advanceTimersByTime(59_999);
      expect(complete).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(complete).toHaveBeenCalledOnce();
      expect(unconfirmed).toHaveBeenCalledOnce();
      tracker.observe('agent', 'transcript', [{ id: 'late', promptId: 'receipt', text: 'Prompt' }]);
      expect(complete).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  // older servers can confirm only new matching rows without exact receipt headers
  it('supports fresh matching rows from legacy servers without releasing on duplicates', () => {
    const tracker = new PromptSubmissionTracker();
    const complete = vi.fn();
    tracker.observe('agent', 'transcript', [{ id: 'old', text: 'Prompt' }]);
    const submission = tracker.begin('agent', 'Prompt', false, true, complete);
    submission.accept();
    tracker.observe('agent', 'transcript', [{ id: 'old', text: 'Prompt' }]);
    expect(complete).not.toHaveBeenCalled();
    tracker.observe('agent', 'transcript', [{ id: 'new', text: ' Prompt ' }]);
    expect(complete).toHaveBeenCalledOnce();
  });
});
