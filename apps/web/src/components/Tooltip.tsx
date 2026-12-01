import {
  cloneElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';

// Shared delayed tooltip for icon-only controls. It replaces the native
// title attribute, so a converted control never shows two tooltips: hover
// waits TOOLTIP_DELAY_MS, keyboard focus opens directly, pointer leave,
// blur and Escape dismiss, and the bubble repositions on viewport and
// scroll-region changes so it stays on screen. The bubble is decorative:
// the trigger keeps its own accessible name.
export const TOOLTIP_DELAY_MS = 500;

const VIEWPORT_MARGIN_PX = 8;

// Touch-primary devices focus controls on tap; a bubble after every tap
// would be noise, so focus opens only where a real pointer can hover.
// Environments without matchMedia, including the test DOM, allow it.
function touchPrimary(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover: none)').matches
  );
}

interface TriggerHandlers {
  onPointerEnter?: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: ReactPointerEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
  onBlur?: (event: FocusEvent<HTMLElement>) => void;
  ref?: (node: HTMLElement | null) => void;
}

export function Tooltip({ label, enabled = true, children }: { label: string; enabled?: boolean; children: ReactElement }) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const visible = enabled && open;

  const clearTimer = () => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const dismiss = () => {
    clearTimer();
    setOpen(false);
  };

  useEffect(() => clearTimer, []);

  useEffect(() => {
    if (!enabled) dismiss();
  }, [enabled]);

  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [visible]);

  // Measure after the bubble mounts but before paint, then keep the
  // placement true while the trigger moves under viewport or scroll
  // changes. capture: true catches scrolling inside regions like the
  // main surface, whose scroll events do not reach window otherwise.
  useLayoutEffect(() => {
    if (!visible) {
      setPlacement(null);
      return;
    }
    const place = () => {
      const trigger = triggerRef.current;
      const bubble = bubbleRef.current;
      if (trigger == null || bubble == null) return;
      const rect = trigger.getBoundingClientRect();
      const bubbleWidth = bubble.offsetWidth;
      const bubbleHeight = bubble.offsetHeight;
      const left = Math.min(
        Math.max(rect.left + rect.width / 2 - bubbleWidth / 2, VIEWPORT_MARGIN_PX),
        Math.max(VIEWPORT_MARGIN_PX, window.innerWidth - bubbleWidth - VIEWPORT_MARGIN_PX),
      );
      let top = rect.top - bubbleHeight - VIEWPORT_MARGIN_PX;
      if (top < VIEWPORT_MARGIN_PX) {
        top = Math.min(
          rect.bottom + VIEWPORT_MARGIN_PX,
          Math.max(VIEWPORT_MARGIN_PX, window.innerHeight - bubbleHeight - VIEWPORT_MARGIN_PX),
        );
      }
      setPlacement({ left, top });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [visible, label]);

  const handlePointerEnter = (event: ReactPointerEvent<HTMLElement>) => {
    if (!enabled || event.pointerType === 'touch') return;
    clearTimer();
    timerRef.current = window.setTimeout(() => setOpen(true), TOOLTIP_DELAY_MS);
  };

  const handleFocus = () => {
    if (!enabled || touchPrimary()) return;
    clearTimer();
    setOpen(true);
  };

  const child = children as ReactElement<TriggerHandlers>;
  const trigger = cloneElement(child, {
    ref: (node: HTMLElement | null) => {
      triggerRef.current = node;
    },
    onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => {
      child.props.onPointerEnter?.(event);
      handlePointerEnter(event);
    },
    onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => {
      child.props.onPointerLeave?.(event);
      dismiss();
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      child.props.onFocus?.(event);
      handleFocus();
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      child.props.onBlur?.(event);
      dismiss();
    },
  });

  const bubble = visible
    ? createPortal(
        <div
          ref={bubbleRef}
          role="tooltip"
          aria-hidden="true"
          data-testid="tooltip"
          className="tooltip-bubble"
          style={{
            left: `${placement?.left ?? 0}px`,
            top: `${placement?.top ?? 0}px`,
            visibility: placement == null ? 'hidden' : 'visible',
          }}
        >
          {label}
        </div>,
        document.body,
      )
    : null;

  return (
    <>
      {trigger}
      {bubble}
    </>
  );
}
