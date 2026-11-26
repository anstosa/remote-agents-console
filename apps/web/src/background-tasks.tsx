import { useState } from 'react';
import { FlyoutPortal } from './flyout-portal.js';
import { useViewportFlyout } from './viewport-flyout.js';

/** A task a structured Agent left running in the background, as the dashboard reports it. */
export type BackgroundTask = { id: string; kind: 'agent' | 'shell' | 'other'; description: string; agentType?: string };

const nouns: Record<BackgroundTask['kind'], [string, string]> = { agent: ['agent', 'agents'], shell: ['shell', 'shells'], other: ['task', 'tasks'] };
const kindLabel: Record<BackgroundTask['kind'], string> = { agent: 'Agent', shell: 'Shell command', other: 'Task' };

/** How many of each kind run, as the status line counts them: "1 agent · 2 shells". */
export function backgroundSummary(tasks: readonly BackgroundTask[]): string {
  return (Object.keys(nouns) as BackgroundTask['kind'][]).flatMap(kind => {
    const count = tasks.filter(task => task.kind === kind).length;
    return count === 0 ? [] : [`${count} ${nouns[kind][count === 1 ? 0 : 1]}`];
  }).join(' · ');
}

/** The status line's count of background tasks, opening the list of them. */
export function BackgroundTasksButton({ tasks }: { tasks: readonly BackgroundTask[] }) {
  const [open, setOpen] = useState(false);
  const { anchorRef, flyoutRef, style } = useViewportFlyout<HTMLButtonElement>(open, { align: 'start' });
  return <>
    <button ref={anchorRef} type="button" className={`transcript-background${open ? ' active' : ''}`} aria-haspopup="dialog" aria-expanded={open} title="Background tasks still running" onClick={() => setOpen(value => !value)}>bg {backgroundSummary(tasks)}</button>
    {open && <FlyoutPortal onDismiss={() => setOpen(false)}><div ref={flyoutRef} className="watches-list" style={style} role="dialog" aria-label="Background tasks">
      <p className="watches-heading">Running in the background</p>
      {tasks.map(task => <div key={task.id} className="watch-row">
        <span><strong>{task.description || task.id}</strong><small>{kindLabel[task.kind]}{task.agentType === undefined ? '' : ` · ${task.agentType}`}</small></span>
      </div>)}
    </div></FlyoutPortal>}
  </>;
}
