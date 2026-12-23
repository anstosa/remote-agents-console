import { useCallback, useEffect, useRef, useState } from 'react';
import { isFilePreview, type FilePreviewView } from './code-panel/comparison.js';

type PreviewRequest = (url: string, init?: RequestInit) => Promise<Response>;
type PreviewOptions = { body?: unknown; source?: 'files' | 'notes'; onReturn?: () => void; onEdit?: () => void; onDownload?: () => Promise<void> };
export type HolderPreviewView = { source: 'holder' } & ({ state: 'loading' | 'error' } | { state: 'ready'; pane: string; text: string });
type PreviewView = (FilePreviewView & { onEdit?: () => void }) | HolderPreviewView;

// own transient previews independently of git comparisons
export function useFilePreview(scope: string | undefined, request: PreviewRequest, onOpen?: () => void) {
  const [view, setView] = useState<PreviewView>();
  const generation = useRef(0);
  const destination = useRef(0);
  const pending = useRef<AbortController | undefined>(undefined);
  const retry = useRef<(() => void) | undefined>(undefined);

  // order editor destinations without cancelling the visible preview read
  const beginFileAction = useCallback(() => {
    const id = ++destination.current;
    return () => destination.current === id;
  }, []);

  // invalidate reads when their workspace closes or changes
  const close = useCallback(() => {
    generation.current += 1;
    destination.current += 1;
    pending.current?.abort();
    retry.current = undefined;
    setView(undefined);
  }, []);
  // release workspace-owned content and in-flight reads
  useEffect(() => {
    close();
    return () => { generation.current += 1; destination.current += 1; pending.current?.abort(); };
  }, [scope, close]);

  // give each preview request and retry the same cancellation boundary
  const loadPreview = useCallback((loading: PreviewView, read: (signal: AbortSignal) => Promise<PreviewView>) => {
    const id = ++generation.current;
    destination.current += 1;
    pending.current?.abort();
    const abort = new AbortController();
    pending.current = abort;
    retry.current = () => loadPreview(loading, read);
    setView(loading);
    onOpen?.();
    // settle only the latest surviving workspace request
    void (async () => {
      try {
        const loaded = await read(abort.signal);
        // a closed or superseded preview cannot reopen itself
        if (id !== generation.current) return;
        setView(loaded);
      } catch {
        // aborted requests leave the new preview untouched
        if (id === generation.current) setView({ ...loading, state: 'error' });
      }
    })();
  }, [onOpen]);

  // fetch only through the existing authenticated scoped preview routes
  const openFilePreview = useCallback((path: string, url: string, options?: PreviewOptions) => {
    const origin = { source: options?.source, onReturn: options?.onReturn, onEdit: options?.onEdit, onDownload: options?.onDownload };
    // preserve file actions and source navigation through a retry
    loadPreview({ path, state: 'loading', ...origin }, async signal => {
      const response = await request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(options?.body ?? { path }), signal });
      // rejected responses never become file content
      if (!response.ok) throw new Error('preview unavailable');
      const payload: unknown = await response.json();
      // validate text and bounded raster envelopes before rendering
      if (!isFilePreview(payload)) throw new Error('invalid preview');
      return { path: payload.path, state: 'ready', preview: payload, ...origin };
    });
  }, [request, loadPreview]);

  // read the selected agent's holder snapshot without attaching a terminal
  const openHolderPreview = useCallback((agentId: string) => {
    // keep holder content separate from file paths and editor actions
    loadPreview({ source: 'holder', state: 'loading' }, async signal => {
      const response = await request(`/api/agents/${encodeURIComponent(agentId)}/holder-window`, { signal });
      // an unavailable holder has no snapshot to display
      if (!response.ok) throw new Error('holder window unavailable');
      const payload = await response.json() as { pane?: unknown; text?: unknown } | null;
      // render only the expected pane label and plain output
      if (typeof payload?.pane !== 'string' || typeof payload.text !== 'string') throw new Error('invalid holder snapshot');
      return { source: 'holder', state: 'ready', pane: payload.pane, text: payload.text };
    });
  }, [request, loadPreview]);

  // preview already-redacted settings bytes without another host read
  const openContentPreview = useCallback((path: string, content: string) => {
    close();
    setView({ path, state: 'ready', source: 'settings', preview: { path, size: new TextEncoder().encode(content).byteLength, truncated: false, binary: false, content } });
    onOpen?.();
  }, [close, onOpen]);
  // retry the original capability rather than reconstructing a host path
  const refresh = useCallback(() => { retry.current?.(); }, []);
  return { open: view !== undefined, view, beginFileAction, openFilePreview, openHolderPreview, openContentPreview, close, refresh };
}

export type FilePreviewController = ReturnType<typeof useFilePreview>;
