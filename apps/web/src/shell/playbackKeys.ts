import { useEffect } from 'react';
import { player } from '../player/controller';

// Global space toggles playback when focus rests on the browsing surface,
// never while typing, on interactive controls that own the key, in the
// lyrics view, or while a modal dialog owns the keyboard. The dialog check
// runs against the document rather than the event target so a focus that
// fell back to the body through a removed control cannot toggle playback
// underneath an open dialog.
export function useGlobalPlaybackKeys() {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      const tagName = target?.tagName ?? '';
      const interactive = ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(tagName);
      if (interactive || target?.isContentEditable || target?.closest('.lyrics-scroll')) return;
      if (document.querySelector('[role="dialog"]') != null) return;
      event.preventDefault();
      player.togglePlayPause();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
