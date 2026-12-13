import { currentOutputLinkUrl } from './output-links.js';

type OutputLongPressOptions = {
  holdMilliseconds?: number;
  moveTolerance?: number;
  linksOnly?: boolean;
  linkUrl?: (target: EventTarget | null) => string | undefined;
};

// preserve native selection and expose URL actions when a browser omits touch context menus
export function preserveOutputLongPressSelection(
  element: HTMLElement,
  onLongPress: () => void,
  { holdMilliseconds = 350, moveTolerance = 10, linksOnly = false, linkUrl = currentOutputLinkUrl }: OutputLongPressOptions = {}
) {
  let timer: number | undefined;
  let pointer: { id: number; x: number; y: number; target: EventTarget | null; url: string | undefined } | undefined;
  let longPressTriggered = false;
  let consumeClick = false;
  const document = element.ownerDocument;

  // scope the release-click guard to this hold rather than the next deliberate menu tap
  const releaseContextClickGuard = () => {
    document.removeEventListener('click', consumeContextClick, true);
    document.removeEventListener('pointerdown', beginNextPointer, true);
  };
  // any later pointer press owns a new activation, including mouse and portal presses
  const beginNextPointer = () => {
    consumeClick = false;
    releaseContextClickGuard();
  };
  // a clamped portal may sit beneath the finger when the original touch ends
  const consumeContextClick = (event: MouseEvent) => {
    // keyboard and programmatic activation do not belong to the held pointer
    if (event.detail === 0) return;
    releaseContextClickGuard();
    click(event);
  };

  // release the pending hold and its document-wide multi-contact observer
  const resetGesture = () => {
    document.removeEventListener('pointerdown', cancelCompetingHold, true);
    // only an armed hold has a timer to clear
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
    pointer = undefined;
    longPressTriggered = false;
  };
  // a second contact invalidates a URL hold even outside this output surface
  const cancelCompetingHold = (event: PointerEvent) => {
    // ignore mouse compatibility presses and the original held pointer
    if (event.pointerType !== 'mouse' && pointer !== undefined && event.pointerId !== pointer.id) resetGesture();
  };
  // open the existing menu only for a still-current semantic URL
  const triggerLongPress = () => {
    // one gesture must not trigger twice
    if (longPressTriggered) return;
    document.removeEventListener('pointerdown', cancelCompetingHold, true);
    longPressTriggered = true;
    consumeClick = true;
    onLongPress();
    // validate the exact held target before ancestor menu handlers read its URL
    if (pointer?.target instanceof Element && pointer.url !== undefined && linkUrl(pointer.target) === pointer.url) {
      const contextEvent = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: pointer.x,
        clientY: pointer.y
      });
      pointer.target.dispatchEvent(contextEvent);
      // native-only contexts keep their own activation behavior
      if (contextEvent.defaultPrevented) {
        document.addEventListener('click', consumeContextClick, true);
        document.addEventListener('pointerdown', beginNextPointer, true);
      }
    }
  };
  // retain only the primary touch or pen while disarming stale flags for every new press
  const start = (event: PointerEvent) => {
    resetGesture();
    consumeClick = false;
    // mouse navigation and secondary contacts cannot start a touch hold
    if (event.pointerType === 'mouse' || !event.isPrimary) return;
    const url = linkUrl(event.target);
    // structured text selection and inline controls keep their native gestures
    if (linksOnly && url === undefined) return;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, target: event.target, url };
    // competing contacts matter only while a URL menu is waiting to open
    if (url !== undefined) document.addEventListener('pointerdown', cancelCompetingHold, true);
    timer = window.setTimeout(() => {
      timer = undefined;
      // ignore an ended or replaced gesture
      if (pointer?.id === event.pointerId) triggerLongPress();
    }, holdMilliseconds);
  };
  const move = (event: PointerEvent) => {
    if (pointer?.id !== event.pointerId) return;
    if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > moveTolerance) resetGesture();
  };
  const end = (event: PointerEvent) => {
    if (pointer?.id === event.pointerId) resetGesture();
  };
  // cancelled links cannot open actions after browser ownership changes
  const cancel = (event: PointerEvent) => {
    // only the currently held pointer can cancel this gesture
    if (pointer?.id !== event.pointerId) return;
    // retain the native text-selection handoff only for nonlink terminal holds
    if (pointer.url !== undefined) resetGesture();
    // Mobile browsers may cancel the pointer when they take ownership of a
    // long press to start native text selection. Keep the gesture timer and
    // click guard alive so that handoff cannot become an output-mode tap.
  };
  const selectionStart = () => {
    if (pointer !== undefined) triggerLongPress();
  };
  // suppress only the original compatibility click, never keyboard or assistive activation
  const click = (event: MouseEvent) => {
    // detail-zero activation belongs to a different input contract
    if (!consumeClick || event.detail === 0) return;
    consumeClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  // isolate terminal focus without blocking structured transcripts' React context menus
  const isolateXtermFocus = (event: MouseEvent | TouchEvent) => {
    // only xterm owns the native focus handlers this guard prevents
    if (window.matchMedia('(pointer: coarse)').matches && event.target instanceof Element && event.target.closest('.xterm') !== null) event.stopPropagation();
  };

  element.addEventListener('pointerdown', start);
  element.addEventListener('pointermove', move);
  element.addEventListener('pointerup', end);
  element.addEventListener('pointercancel', cancel);
  element.addEventListener('selectionstart', selectionStart);
  element.addEventListener('click', click, true);
  element.addEventListener('mousedown', isolateXtermFocus, true);
  element.addEventListener('touchstart', isolateXtermFocus, true);
  element.addEventListener('contextmenu', isolateXtermFocus, true);

  // release pending portal guards alongside the terminal listeners
  return () => {
    releaseContextClickGuard();
    resetGesture();
    consumeClick = false;
    element.removeEventListener('pointerdown', start);
    element.removeEventListener('pointermove', move);
    element.removeEventListener('pointerup', end);
    element.removeEventListener('pointercancel', cancel);
    element.removeEventListener('selectionstart', selectionStart);
    element.removeEventListener('click', click, true);
    element.removeEventListener('mousedown', isolateXtermFocus, true);
    element.removeEventListener('touchstart', isolateXtermFocus, true);
    element.removeEventListener('contextmenu', isolateXtermFocus, true);
  };
}
