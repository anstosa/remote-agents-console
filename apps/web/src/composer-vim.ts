/** Browser-local Vim-style editing, with no terminal input or model dispatch. */
export type ComposerVimMode = 'insert' | 'normal';
export type ComposerVimEdit = { value: string; cursor: number; mode: ComposerVimMode; pendingDelete?: true; consumed: boolean };

// clamp cursor movement to one editable character or the empty buffer
const clamp = (value: string, cursor: number): number => Math.max(0, Math.min(value.length, cursor));

// find editable line bounds without discarding newlines
const line = (value: string, cursor: number) => ({
  start: cursor === 0 ? 0 : value.lastIndexOf('\n', cursor - 1) + 1,
  end: value.indexOf('\n', cursor) < 0 ? value.length : value.indexOf('\n', cursor)
});

// move between lines while retaining the current character column
function vertical(value: string, cursor: number, direction: -1 | 1): number {
  const bounds = line(value, cursor);
  const column = cursor - bounds.start;
  if (direction < 0 && bounds.start > 0) {
    const prior = line(value, bounds.start - 1);
    return Math.min(prior.end, prior.start + column);
  }
  if (direction > 0 && bounds.end < value.length) {
    const next = line(value, bounds.end + 1);
    return Math.min(next.end, next.start + column);
  }
  return cursor;
}

// compute one bounded normal/insert-mode action without intercepting application shortcuts
export function composerVimEdit(value: string, cursor: number, key: string, mode: ComposerVimMode, pendingDelete = false): ComposerVimEdit {
  const pos = clamp(value, cursor);
  const unchanged = { value, cursor: pos, mode, consumed: false };
  // escape is the only insert-mode interception
  if (mode === 'insert') return key === 'Escape' ? { ...unchanged, mode: 'normal', consumed: true, cursor: Math.max(line(value, pos).start, pos - 1) } : unchanged;
  const result = { ...unchanged, consumed: true };
  const bounds = line(value, pos);
  const startInsert = (cursor: number): ComposerVimEdit => ({ ...result, cursor: clamp(value, cursor), mode: 'insert' });
  // double d deletes just the current draft line
  if (pendingDelete && key === 'd') {
    const end = bounds.end < value.length ? bounds.end + 1 : bounds.end;
    return { ...result, value: value.slice(0, bounds.start) + value.slice(end), cursor: bounds.start };
  }
  // ordinary normal-mode characters never insert or submit a prompt
  switch (key) {
    case 'Escape': return result;
    case 'i': return startInsert(pos);
    case 'a': return startInsert(Math.min(bounds.end, pos + 1));
    case 'I': return startInsert(bounds.start);
    case 'A': return startInsert(bounds.end);
    case 'h': case 'ArrowLeft': return { ...result, cursor: Math.max(bounds.start, pos - 1) };
    case 'l': case 'ArrowRight': return { ...result, cursor: Math.min(bounds.end, pos + 1) };
    case 'j': case 'ArrowDown': return { ...result, cursor: vertical(value, pos, 1) };
    case 'k': case 'ArrowUp': return { ...result, cursor: vertical(value, pos, -1) };
    case '0': case 'Home': return { ...result, cursor: bounds.start };
    case '$': case 'End': return { ...result, cursor: bounds.end };
    case 'w': {
      const next = /\s+\S/u.exec(value.slice(pos));
      return { ...result, cursor: next === null ? value.length : pos + next.index + next[0].length - 1 };
    }
    case 'b': {
      const prior = /\S+\s*$/u.exec(value.slice(0, pos));
      return { ...result, cursor: prior?.index ?? 0 };
    }
    case 'x': return pos >= bounds.end ? result : { ...result, value: value.slice(0, pos) + value.slice(pos + 1) };
    case 'd': return { ...result, pendingDelete: true };
    case 'o': return { ...result, value: value.slice(0, bounds.end) + '\n' + value.slice(bounds.end), cursor: bounds.end + 1, mode: 'insert' };
    // escape normal-mode Enter rather than submitting an unintended draft
    default: return key.length === 1 || key === 'Enter' || key === 'Backspace' || key === 'Delete' ? result : unchanged;
  }
}
