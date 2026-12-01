import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { preferPeer } from '../player/tabLink';
import { formatMs } from '../lib/format';

// The playback choice for a newly opened same-account tab. The prompt is
// modal and keyboard-operable: focus starts on the primary action, Tab
// wraps inside the dialog and the choice is explicit, so a new tab never
// keeps shared audio by accident.
export function TabPlaybackDialog() {
  const { t } = useTranslation();
  const peers = playerStore((state) => state.link.peers);
  const safeHandoff = playerStore((state) => state.link.safeHandoff);
  const dialogRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    primaryRef.current?.focus();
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
          <dl className="mt-4 space-y-3 text-sm">
            <div>
              <dt className="font-semibold text-paper">{t('tabPlayback.useSame')}</dt>
              <dd className="text-paper-dim">{t('tabPlayback.useSameHint')}</dd>
            </div>
            <div>
              <dt className="font-semibold text-paper">{t('tabPlayback.playSeparate')}</dt>
              <dd className="text-paper-dim">{t('tabPlayback.playSeparateHint')}</dd>
            </div>
          </dl>
        ) : (
          <p className="mt-4 text-sm text-paper-dim" data-testid="tab-playback-unavailable">
            {t('tabPlayback.unavailable')}
          </p>
        )}
        <div className="mt-5 flex flex-col gap-2 sm:flex-row-reverse">
          {safeHandoff ? (
            <button
              ref={primaryRef}
              type="button"
              className="btn btn-brass"
              data-testid="tab-playback-use-same"
              onClick={() => player.chooseSharedPlayback()}
            >
              {t('tabPlayback.useSame')}
            </button>
          ) : null}
          <button
            ref={safeHandoff ? undefined : primaryRef}
            type="button"
            className="btn btn-ghost"
            data-testid="tab-playback-separate"
            onClick={() => player.chooseSeparatePlayback()}
          >
            {t('tabPlayback.playSeparate')}
          </button>
        </div>
      </div>
    </div>
  );
}
