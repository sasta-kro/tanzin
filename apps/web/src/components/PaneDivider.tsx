import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';

const KEYBOARD_STEP_PX = 24;

// A visible resize handle between two panes. Pointer drags report their
// movement as a width delta for the pane the handle controls; the arrow key
// named by growDirection widens that pane, the opposite arrow narrows it,
// and a double click restores the caller's default width. The handle stays
// in the tab order so keyboard users can resize too.
export function PaneDivider({
  label,
  growDirection,
  onWidthDelta,
  onReset,
  className = '',
}: {
  label: string;
  // Which horizontal arrow widens the controlled pane: the navigation pane
  // grows east (ArrowRight), the right lyrics pane grows west (ArrowLeft).
  growDirection: 'east' | 'west';
  onWidthDelta: (deltaPx: number) => void;
  onReset: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const lastXRef = useRef<number | null>(null);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const east = event.key === 'ArrowRight';
      const west = event.key === 'ArrowLeft';
      if (!east && !west) return;
      event.preventDefault();
      const widening = growDirection === 'east' ? east : west;
      onWidthDelta(widening ? KEYBOARD_STEP_PX : -KEYBOARD_STEP_PX);
    },
    [growDirection, onWidthDelta],
  );

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    lastXRef.current = event.clientX;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (lastXRef.current == null) return;
    const delta = event.clientX - lastXRef.current;
    lastXRef.current = event.clientX;
    if (delta !== 0) onWidthDelta(growDirection === 'east' ? delta : -delta);
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    lastXRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  // Losing focus mid-drag stops reporting movement from stale coordinates.
  const cancelTracking = () => {
    lastXRef.current = null;
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      title={t('shell.dividerHint')}
      tabIndex={0}
      data-testid={`divider-${growDirection}`}
      className={`pane-divider ${className}`}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={onReset}
      onBlur={cancelTracking}
    />
  );
}
