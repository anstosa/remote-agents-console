import { createPortal } from 'react-dom';
import { useEffect } from 'react';
import type { FilesController } from './files-panel/controller.js';
import type { FileEntry } from './files-panel/contracts.js';
import { PanelIcon, panelIcons } from './panel-header.js';

// identify directories without following unsupported special objects
function mentionDirectory(entry: FileEntry): boolean {
  return entry.kind === 'directory' || entry.kind === 'symlink' && entry.symlinkTargetKind === 'directory';
}

// identify prompt-addressable files without reading their contents
function mentionFile(entry: FileEntry): boolean {
  return entry.kind === 'file' || entry.kind === 'symlink' && entry.symlinkTargetKind === 'file';
}

// retain only lexical paths beneath the selected agent workspace
function workspaceRelativePath(rootPath: string, hostPath: string): string | undefined {
  const root = rootPath === '/' ? '' : rootPath.replace(/\/+$/u, '');
  // reject the workspace directory itself and every sibling path
  if (!hostPath.startsWith(`${root}/`)) return undefined;
  const relative = hostPath.slice(root.length + 1);
  // reject malformed path components even though the host listing already validates paths
  if (relative.length === 0 || relative.split('/').some(part => part.length === 0 || part === '.' || part === '..')) return undefined;
  return relative;
}

// choose one host-listed workspace file for an explicit prompt mention
export function WorkspaceMentionDialog({ controller, rootPath, onMention, onClose }: { controller: FilesController; rootPath: string; onMention: (relativePath: string) => void; onClose: () => void }) {
  // begin each chooser at the selected agent's workspace boundary
  useEffect(() => { void controller.navigate(rootPath); }, [controller.navigate, rootPath]);
  const listingPath = controller.listing?.path;
  const listingInsideWorkspace = listingPath === rootPath || listingPath !== undefined && workspaceRelativePath(rootPath, listingPath) !== undefined;
  const parent = listingInsideWorkspace && listingPath !== rootPath ? controller.listing?.parent : undefined;
  // navigate only through the same capability-backed Files controller
  const activate = (entry: FileEntry) => {
    if (mentionDirectory(entry)) { void controller.navigate(entry.hostPath); return; }
    const relative = mentionFile(entry) ? workspaceRelativePath(rootPath, entry.hostPath) : undefined;
    // unsupported or out-of-workspace objects cannot enter a prompt
    if (relative === undefined) return;
    onMention(relative);
  };
  return createPortal(<div className="dialog workspace-mention-dialog" role="dialog" aria-modal="true" aria-labelledby="workspace-mention-title" onKeyDown={event => { /* dismiss without altering the prompt */ if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}><div>
    <header><div><small>WORKSPACE FILES</small><h2 id="workspace-mention-title">Mention a file</h2></div><button type="button" aria-label="Close file mention chooser" onClick={onClose}><PanelIcon path={panelIcons.close} /></button></header>
    <div className="workspace-mention-location"><button type="button" disabled={controller.loading || parent === undefined} onClick={() => { /* stay inside the selected workspace */ if (parent !== undefined) void controller.navigate(parent); }}>Back</button><code>{listingInsideWorkspace ? listingPath ?? rootPath : rootPath}</code></div>
    {controller.error !== undefined ? <p role="alert">{controller.error.message}</p> : controller.loading ? <p role="status">Loading workspace files…</p> : !listingInsideWorkspace ? <p role="alert">This folder is outside the selected workspace.</p> : <ul aria-label="Workspace files">
      {/* render only exact host-listed objects */}
      {controller.entries.map(entry => {
        const directory = mentionDirectory(entry);
        const relative = workspaceRelativePath(rootPath, entry.hostPath);
        const enabled = directory || mentionFile(entry) && relative !== undefined;
        return <li key={entry.objectToken}><button type="button" disabled={!enabled} onClick={() => activate(entry)}><span aria-hidden="true">{directory ? '▸' : '·'}</span><span>{entry.name}</span>{!directory && relative !== undefined && <small>{relative}</small>}</button></li>;
      })}
    </ul>}
    <footer><span>Selecting a file adds its workspace-relative path to the prompt. File contents are not uploaded.</span><button type="button" onClick={onClose}>Cancel</button></footer>
  </div></div>, document.body);
}
