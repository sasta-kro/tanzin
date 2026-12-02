import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { player } from '../player/controller';
import type { TrackMeta } from '../player/queue';
import { useAddToPlaylistOpener } from './AddToPlaylistDialog';
import { MoreIcon, PlayNextIcon, PlaylistPlusIcon, PlusIcon } from './icons';
import type { Track } from '../api/client/types.gen';

const VIEWPORT_MARGIN_PX = 8;

interface MenuItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  activate: () => void;
}

// Compact overflow for the narrow track-row controls: play next, add to
// queue and add to playlist move behind one trigger so a 320px row keeps a
// readable title. The popover portals like the shared tooltip, closes on
// Escape, outside pointerdown, scroll or resize, and walks with the arrow
// keys; activating an item returns focus to the trigger.
export function TrackRowMenu({ track, meta }: { track: Track; meta: TrackMeta }) {
  const { t } = useTranslation();
  const openChooser = useAddToPlaylistOpener();
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const items: MenuItem[] = [
    {
      key: 'play-next',
      label: t('tracks.playNextTitle'),
      icon: <PlayNextIcon size={16} />,
      activate: () => player.queueTrackNext(meta),
    },
    {
      key: 'add-to-queue',
      label: t('tracks.addToQueueTitle'),
      icon: <PlusIcon size={16} />,
      activate: () => player.queueTrackLast(meta),
    },
    {
      key: 'add-to-playlist',
      label: t('tracks.addToPlaylistTitle'),
      icon: <PlaylistPlusIcon size={16} />,
      activate: () => openChooser(track),
    },
  ];

  const dismiss = (refocus = false) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  // The trigger position the current placement was computed from. Scroll
  // events that do not move the trigger (the scroll that brought it into
  // view can deliver its event after the menu opens) must not close the
  // menu; only a trigger that actually drifted does.
  const placedTriggerRef = useRef<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null);
      placedTriggerRef.current = null;
      return;
    }
    const place = () => {
      const trigger = triggerRef.current;
      const list = listRef.current;
      if (trigger == null || list == null) return;
      const rect = trigger.getBoundingClientRect();
      const listWidth = list.offsetWidth;
      const listHeight = list.offsetHeight;
      const left = Math.min(
        Math.max(rect.right - listWidth, VIEWPORT_MARGIN_PX),
        Math.max(VIEWPORT_MARGIN_PX, window.innerWidth - listWidth - VIEWPORT_MARGIN_PX),
      );
      let top = rect.bottom + 4;
      if (top + listHeight > window.innerHeight - VIEWPORT_MARGIN_PX) {
        top = Math.max(VIEWPORT_MARGIN_PX, rect.top - listHeight - 4);
      }
      placedTriggerRef.current = { top: rect.top, left: rect.left };
      setPlacement({ left, top });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  // Focus enters the menu once placement has made the list visible: a
  // hidden element silently refuses focus in real browsers.
  const menuFocusedRef = useRef(false);
  useEffect(() => {
    if (!open) {
      menuFocusedRef.current = false;
      return;
    }
    if (menuFocusedRef.current || placement == null) return;
    listRef.current?.querySelector<HTMLElement>('button')?.focus();
    menuFocusedRef.current = true;
  }, [open, placement]);

  useEffect(() => {
    if (!open) return;
    // Key handling and dismissal stay scoped to this menu's own surface:
    // the trigger and the open list. Keys pressed elsewhere in the page
    // never move or close this menu.
    const ownsTarget = (target: EventTarget | null): boolean =>
      listRef.current?.contains(target as Node) === true || triggerRef.current?.contains(target as Node) === true;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!ownsTarget(event.target)) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        dismiss(true);
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const buttons = [...(listRef.current?.querySelectorAll<HTMLElement>('button') ?? [])];
      if (buttons.length === 0) return;
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement as HTMLElement);
      const next = event.key === 'ArrowDown' ? (index + 1) % buttons.length : (index - 1 + buttons.length) % buttons.length;
      buttons[next]?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (listRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      dismiss();
    };
    // Tab or any other focus handoff leaving the trigger and the list
    // closes the menu without stealing focus back, so the menu cannot stay
    // open behind the page.
    const onFocusOut = (event: FocusEvent) => {
      if (ownsTarget(event.relatedTarget)) return;
      dismiss();
    };
    // The popover is fixed-position: scrolling the page or a region leaves
    // the trigger, so the menu closes instead of drifting. A scroll that
    // has not moved the trigger since placement is a stale notification of
    // the scroll that opened the menu, not a drift.
    const onScroll = () => {
      const placed = placedTriggerRef.current;
      const trigger = triggerRef.current;
      if (placed == null || trigger == null) {
        dismiss();
        return;
      }
      const rect = trigger.getBoundingClientRect();
      if (Math.abs(rect.top - placed.top) > 1 || Math.abs(rect.left - placed.left) > 1) {
        dismiss();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="icon-btn md-hide shrink-0"
        aria-label={t('tracks.moreActions')}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="track-row-menu"
        onClick={() => setOpen((value) => !value)}
      >
        <MoreIcon size={20} />
      </button>
      {open
        ? createPortal(
            <div
              ref={listRef}
              role="menu"
              aria-label={t('tracks.moreActions')}
              data-testid="track-row-menu-list"
              className="panel fixed z-50 min-w-48 p-1.5"
              style={{
                left: `${placement?.left ?? 0}px`,
                top: `${placement?.top ?? 0}px`,
                visibility: placement == null ? 'hidden' : 'visible',
              }}
            >
              {items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="menuitem"
                  className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm text-paper transition hover:bg-white/5"
                  data-testid={`track-row-menu-${item.key}`}
                  onClick={() => {
                    dismiss(true);
                    item.activate();
                  }}
                >
                  <span className="text-paper-faint">{item.icon}</span>
                  {item.label}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
