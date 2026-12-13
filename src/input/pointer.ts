// Pointer input: one code path for mouse, touch and pen (Pointer Events).
// Translates raw events into chart intents. Every listener is registered with
// an AbortSignal, so destroy() removes all of them in one call.
//
// Mouse: drag = pan, wheel = zoom, Shift+drag = range stats, double-click = back to live.
// Touch: one-finger drag = pan, two-finger pinch = zoom, long-press = crosshair,
//        long-press then drag = range stats, double-tap = back to live.

export interface InputHandlers {
  pan(dx: number): void;
  zoom(x: number, factor: number): void;
  crosshair(pos: { x: number; y: number } | null): void;
  select(x0: number, x1: number | null): void; // x1 null = clear
  reset(): void;
}

export function attachPointer(el: HTMLElement, h: InputHandlers, signal: AbortSignal): void {
  const pts = new Map<number, { x: number; y: number }>();
  let mode: 'none' | 'pan' | 'pinch' | 'select' | 'inspect' = 'none';
  let lastX = 0;
  let pinchDist = 0;
  let selectStart = 0;
  let longPress: ReturnType<typeof setTimeout> | undefined;
  let downAt = { x: 0, y: 0 };
  let lastTap = 0;

  const local = (e: PointerEvent | WheelEvent | MouseEvent) => {
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const clearLongPress = () => {
    if (longPress) clearTimeout(longPress);
    longPress = undefined;
  };
  signal.addEventListener('abort', clearLongPress);

  el.addEventListener(
    'pointerdown',
    (e) => {
      el.setPointerCapture(e.pointerId);
      const p = local(e);
      pts.set(e.pointerId, p);
      downAt = p;
      if (pts.size === 2) {
        clearLongPress();
        mode = 'pinch';
        const [a, b] = [...pts.values()];
        pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
        return;
      }
      if (e.pointerType === 'mouse') {
        if (e.shiftKey) {
          mode = 'select';
          selectStart = p.x;
          h.select(p.x, p.x);
        } else {
          mode = 'pan';
          lastX = p.x;
          h.select(0, null);
        }
        return;
      }
      // Touch / pen
      const now = performance.now();
      if (now - lastTap < 300) {
        h.reset();
        lastTap = 0;
        return;
      }
      lastTap = now;
      mode = 'pan';
      lastX = p.x;
      h.crosshair(null);
      clearLongPress();
      longPress = setTimeout(() => {
        mode = 'inspect';
        selectStart = p.x;
        h.crosshair(p);
      }, 450);
    },
    { signal },
  );

  el.addEventListener(
    'pointermove',
    (e) => {
      const p = local(e);
      if (!pts.has(e.pointerId)) {
        if (e.pointerType === 'mouse') h.crosshair(p); // hover
        return;
      }
      pts.set(e.pointerId, p);
      if (mode === 'pinch' && pts.size >= 2) {
        const [a, b] = [...pts.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinchDist > 0 && d > 0) h.zoom((a.x + b.x) / 2, d / pinchDist);
        pinchDist = d;
      } else if (mode === 'pan') {
        if (Math.hypot(p.x - downAt.x, p.y - downAt.y) > 6) clearLongPress();
        h.pan(p.x - lastX);
        lastX = p.x;
        if (e.pointerType === 'mouse') h.crosshair(p);
      } else if (mode === 'select') {
        h.select(selectStart, p.x);
        h.crosshair(p);
      } else if (mode === 'inspect') {
        h.crosshair(p);
        if (Math.abs(p.x - selectStart) > 12) h.select(selectStart, p.x);
      }
    },
    { signal },
  );

  const end = (e: PointerEvent) => {
    pts.delete(e.pointerId);
    clearLongPress();
    if (pts.size === 1 && mode === 'pinch') {
      mode = 'pan';
      lastX = [...pts.values()][0].x;
      return;
    }
    if (pts.size === 0) {
      if (e.pointerType !== 'mouse' && mode === 'inspect') {
        // keep crosshair and selection visible after lifting the finger
      }
      mode = 'none';
    }
  };
  el.addEventListener('pointerup', end, { signal });
  el.addEventListener('pointercancel', end, { signal });
  el.addEventListener(
    'pointerleave',
    (e) => {
      if (e.pointerType === 'mouse' && pts.size === 0) h.crosshair(null);
    },
    { signal },
  );

  el.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const p = local(e);
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        h.pan(-e.deltaX);
      } else {
        const unit = e.deltaMode === 1 ? 30 : 1; // lines vs pixels
        h.zoom(p.x, Math.exp((-e.deltaY * unit) / 600));
      }
    },
    { signal, passive: false },
  );

  el.addEventListener('dblclick', () => h.reset(), { signal });
}
