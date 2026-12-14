import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { openContextMenu, type ContextMenuItem } from './context-menu.js';
import { preserveContextMenuPress } from './selection-context-menu.js';

type NoteListRowProps = {
  children: ReactNode;
  items: ContextMenuItem[];
  disabled?: boolean;
  className?: string;
};

const holdMilliseconds = 450;
const moveTolerance = 10;

// give each note row one action menu without changing normal activation
export function NoteListRow({ children, items, disabled = false, className = 'note-row' }: NoteListRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef(items);
  const menu = useRef<ReturnType<typeof openContextMenu> | undefined>(undefined);

  // refresh actions for the current note, including live lock and scope changes
  useLayoutEffect(() => {
    itemsRef.current = items;
    menu.current?.update();
  }, [items]);

  // listen only while the row can open its context menu
  useLayoutEffect(() => {
    const row = rowRef.current;
    // keep native text editing on the inline rename form
    if (row === null || disabled) return;
    const owner = row.ownerDocument;
    let hold: { timer: number; events: AbortController } | undefined;
    let release: AbortController | undefined;

    // disarm a pending hold and remove its temporary listeners
    const cancelHold = () => {
      // only a pending hold owns a timer and listeners
      if (hold === undefined) return;
      window.clearTimeout(hold.timer);
      hold.events.abort();
      hold = undefined;
    };

    // open the shared menu with freshly committed action callbacks
    const showMenu = (event: MouseEvent) => {
      menu.current = openContextMenu(event, {
        label: 'Note actions',
        // read the row's latest actions at selection time
        items: () => itemsRef.current
      });
    };

    // handle right click and native keyboard context menu events
    const contextMenu = (event: MouseEvent) => {
      // the timer owns touch gestures, even when the browser emits a native menu event
      if (hold !== undefined || ('pointerType' in event && event.pointerType === 'touch')) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      showMenu(event);
    };

    // prevent the held pointer's release from activating either portal or row
    const guardRelease = () => {
      release?.abort();
      const events = new AbortController();
      release = events;
      const options = { capture: true, signal: events.signal };
      owner.addEventListener('pointerdown', () => { /* allow a deliberate next press */ events.abort(); }, options);
      owner.addEventListener('click', event => {
        // leave keyboard and assistive activation alone
        if (event.detail === 0) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        events.abort();
      }, options);
      owner.addEventListener('contextmenu', event => {
        // preserve keyboard invocation even during a hold
        if (event.button === -1 || event.clientX === 0 && event.clientY === 0) return;
        event.preventDefault();
        event.stopImmediatePropagation();
      }, options);
    };

    // track one primary touch or pen without taking over scrolling
    const startHold = (event: PointerEvent) => {
      // mouse and secondary contacts do not arm the timer
      if (!event.isPrimary || event.button !== 0 || (event.pointerType !== 'touch' && event.pointerType !== 'pen')) return;
      cancelHold();
      const { pointerId, clientX, clientY } = event;
      const events = new AbortController();
      const options = { capture: true, signal: events.signal };
      // a completed hold positions the same menu at its initial contact
      const timer = window.setTimeout(() => {
        cancelHold();
        guardRelease();
        showMenu(new MouseEvent('contextmenu', { button: 2, clientX, clientY }));
      }, holdMilliseconds);
      hold = { timer, events };
      owner.addEventListener('pointermove', move => {
        // scrolling or dragging away cancels only the held pointer
        if (move.pointerId === pointerId && Math.hypot(move.clientX - clientX, move.clientY - clientY) > moveTolerance) cancelHold();
      }, options);
      // stop tracking when the held pointer ends
      const end = (next: PointerEvent) => {
        // a different pointer cannot finish this hold
        if (next.pointerId === pointerId) cancelHold();
      };
      owner.addEventListener('pointerup', end, options);
      owner.addEventListener('pointercancel', end, options);
      owner.addEventListener('pointerdown', next => {
        // a second contact cancels the pending gesture even outside this row
        if (next.pointerId !== pointerId && next.pointerType !== 'mouse') cancelHold();
      }, options);
      owner.addEventListener('scroll', cancelHold, options);
    };

    row.addEventListener('contextmenu', contextMenu);
    row.addEventListener('pointerdown', startHold);
    return () => {
      // leave no listeners or open menu owned by a disappeared row
      cancelHold();
      release?.abort();
      menu.current?.close();
      menu.current = undefined;
      row.removeEventListener('contextmenu', contextMenu);
      row.removeEventListener('pointerdown', startHold);
    };
  }, [disabled]);

  return <div ref={rowRef} className={className} style={disabled ? undefined : { userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none' }}
    onPointerDownCapture={disabled ? undefined : preserveContextMenuPress} onMouseDownCapture={disabled ? undefined : preserveContextMenuPress}>{children}</div>;
}
