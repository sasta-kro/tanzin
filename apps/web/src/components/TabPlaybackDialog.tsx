import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { preferPeer } from '../player/tabLink';
import { formatMs } from '../lib/format';

// The playback choice for a newly opened same-account tab. The prompt is
// modal and keyboard-operable: focus starts on the primary action, Tab
// wraps inside the dialog, and focus returns to the main region once the
// choice is made, so a new tab never keeps shared audio by accident.
export function TabPlaybackDialog() {
  const { t } = useTranslation();
  const peers = playerStore((state) => state.link.peers);
  const safeHandoff = playerStore((state) => state.link.safeHandoff);
  const dialogRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    primaryRef.current?.focus();
    return () => {
      // The choice unmounts the dialog: hand focus back to the main
      // region so keyboard users land somewhere useful, not on the body.
      const main = document.querySelector('main');
      if (main instanceof HTMLElement && !main.contains(document.activeElement)) {
        main.setAttribute('tabindex', '-1');
        main.focus({ preventScroll: true });
      }
    };
  }, []);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== 'Tab') return;
    // Keep focus inside the dialog while it is the only open surface.
    const focusable = dialogRef.current?.querySelectorAll<HTMLElement>('button');
    if (focusable == null || focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const peer = preferPeer(peers);
  const headingId = 'tab-playback-heading';
  const useSameHintId = 'tab-playback-use-same-hint';
  const playSeparateHintId = 'tab-playback-play-separate-hint';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        aria-label={t('tabPlayback.regionLabel')}
        className="panel w-full max-w-md p-6"
        data-testid="tab-playback-dialog"
        onKeyDown={onKeyDown}
      >
        <h2 id={headingId} className="display text-lg text-paper" data-testid="tab-playback-heading">
          {t('tabPlayback.heading')}
        </h2>
        <div className="mt-3 text-sm text-paper-dim">
          {peer != null && peer.trackTitle != null ? (
            <>
              <p className="font-semibold text-paper" data-testid="tab-playback-peer-track">
                {t('tabPlayback.peerTrackLine', { title: peer.trackTitle, artist: peer.trackArtist ?? '' })}
              </p>
              {peer.playing ? (
                <p data-testid="tab-playback-peer-state">
                  {t('tabPlayback.peerStatePlaying', { position: formatMs(peer.positionMs ?? 0) })}
                </p>
              ) : (
                <p data-testid="tab-playback-peer-state">
                  {t('tabPlayback.peerStatePaused', { position: formatMs(peer.positionMs ?? 0) })}
                </p>
              )}
            </>
          ) : (
            <p data-testid="tab-playback-peer-state">{t('tabPlayback.peerNoQueue')}</p>
          )}
        </div>
        {safeHandoff ? (
          <div className="mt-4 space-y-3 text-sm">
            <div>
              <button
                ref={primaryRef}
                type="button"
                className="btn btn-brass w-full sm:w-auto"
                data-testid="tab-playback-use-same"
                aria-describedby={useSameHintId}
                onClick={() => player.chooseSharedPlayback()}
              >
                {t('tabPlayback.useSame')}
              </button>
              <p id={useSameHintId} className="mt-1 text-paper-dim">
                {t('tabPlayback.useSameHint')}
              </p>
            </div>
            <div>
              <button
                type="button"
                className="btn btn-ghost w-full sm:w-auto"
                data-testid="tab-playback-separate"
                aria-describedby={playSeparateHintId}
                onClick={() => player.chooseSeparatePlayback()}
              >
                {t('tabPlayback.playSeparate')}
              </button>
              <p id={playSeparateHintId} className="mt-1 text-paper-dim">
                {t('tabPlayback.playSeparateHint')}
              </p>
            </div>
          </div>
        ) : (
          <div className="mt-4 text-sm">
            <p className="text-paper-dim" data-testid="tab-playback-unavailable">
              {t('tabPlayback.unavailable')}
            </p>
            <button
              ref={primaryRef}
              type="button"
              className="btn btn-ghost mt-4 w-full sm:w-auto"
              data-testid="tab-playback-separate"
              onClick={() => player.chooseSeparatePlayback()}
            >
              {t('tabPlayback.playSeparate')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
