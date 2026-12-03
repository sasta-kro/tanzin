import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { currentEntry } from '../player/queue';
import { spokenTime, formatMs } from '../lib/format';
import { Tooltip } from './Tooltip';
import {
  NextIcon,
  PauseIcon,
  PlayIcon,
  PreviousIcon,
  RepeatIcon,
  RepeatOneIcon,
  ShuffleIcon,
  VolumeIcon,
  VolumeMutedIcon,
} from './icons';

// The button keeps the full hit area for keyboard and touch; the visible
// filled circle is the inner disc, which the desktop dock draws slightly
// smaller than the target.
export function PlayPauseButton({ testid, size = 'md' }: { testid: string; size?: 'md' | 'lg' }) {
  const { t } = useTranslation();
  const status = playerStore((state) => state.status);
  const hasQueue = playerStore((state) => state.queue.entries.length > 0);
  // The shared audio is produced in another linked tab: the control offers
  // a genuine Play that moves the audio here, even while the mirrored
  // status already says playing.
  const audioElsewhere = playerStore(
    (state) => state.link.mode === 'linked' && state.link.remoteAudio,
  );
  const playing = status === 'playing' || status === 'loading' || status === 'buffering';
  const showsPause = playing && !audioElsewhere;
  const box = size === 'lg' ? 'h-14 w-14' : 'h-11 w-11';
  const glyph = size === 'lg' ? 24 : 20;
  const label = showsPause ? t('controls.pause') : audioElsewhere ? t('tabPlayback.playHere') : t('controls.play');
  return (
    <Tooltip label={label}>
      <button
        type="button"
        data-testid={testid}
        aria-label={label}
        disabled={!hasQueue}
        onClick={() => player.togglePlayPause()}
        className={`${box} play-pause`}
      >
        <span className="play-pause-disc">
          {showsPause ? <PauseIcon size={glyph} /> : <PlayIcon size={glyph} />}
        </span>
      </button>
    </Tooltip>
  );
}

// Seek rail with local scrub preview; commits on release so dragging does
// not hammer the audio element. The pending scrub carries the queue entry
// it started on: a track change while dragging (auto advance, queue reset,
// a linked-tab update) drops it, so a release can never seek the new track.
// Interrupted gestures (pointercancel, touchcancel) clear the preview
// without committing, instead of freezing it or leaking into a later
// release.
export function SeekBar({
  testid = 'seek',
  large = false,
  touch = false,
}: {
  testid?: string;
  large?: boolean;
  touch?: boolean;
}) {
  const { t } = useTranslation();
  const positionMs = playerStore((state) => state.positionMs);
  const durationMs = playerStore((state) => state.durationMs);
  const entryUid = playerStore((state) => currentEntry(state.queue)?.uid ?? null);
  const [scrub, setScrub] = useState<{ uid: string | null; ms: number } | null>(null);
  const gestureUid = useRef<string | null | undefined>(undefined);

  // A scrub from a superseded entry is never shown either: the value snaps
  // back to the live position the moment the entry changes.
  const pendingMs = scrub != null && scrub.uid === entryUid ? scrub.ms : null;
  const value = pendingMs ?? positionMs;
  const max = Math.max(durationMs, 1);
  const fill = `${Math.min(100, (value / max) * 100)}%`;

  const beginScrub = () => {
    // A touch produces both pointer and touch events. Keep the first entry
    // for the entire gesture, including movement after a track change.
    if (gestureUid.current === undefined) {
      gestureUid.current = currentEntry(playerStore.getState().queue)?.uid ?? null;
    }
  };
  const cancelScrub = () => {
    gestureUid.current = undefined;
    setScrub(null);
  };
  const commitScrub = () => {
    cancelScrub();
    if (scrub == null) return;
    // The live entry is read at release: a store update can land between
    // the last render and this event, still inside the same drag.
    const liveUid = currentEntry(playerStore.getState().queue)?.uid ?? null;
    if (scrub.uid !== liveUid) return;
    player.seekMs(scrub.ms);
  };

  return (
    <div className={`flex w-full items-center gap-3 ${large ? 'gap-4' : ''}`}>
      <span className="timecode w-10 text-right" data-testid={`${testid}-current`}>
        {formatMs(value)}
      </span>
      <input
        type="range"
        className={`rail flex-1 ${touch ? 'rail-touch' : ''}`}
        data-testid={testid}
        min={0}
        max={Math.max(durationMs, 1)}
        step={1000}
        value={Math.round(value)}
        aria-label={t('controls.seek')}
        aria-valuetext={t('controls.seekValue', { current: spokenTime(value), total: spokenTime(durationMs) })}
        style={{ ['--fill' as string]: fill }}
        onPointerDown={beginScrub}
        onTouchStart={beginScrub}
        onChange={(event) => {
          const uid = gestureUid.current === undefined ? entryUid : gestureUid.current;
          setScrub({ uid, ms: Number(event.target.value) });
        }}
        onPointerUp={commitScrub}
        onPointerCancel={cancelScrub}
        onKeyUp={(event) => {
          // Keyboard steps commit per press so arrow keys seek audibly.
          if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
            commitScrub();
          }
        }}
        onTouchEnd={commitScrub}
        onTouchCancel={cancelScrub}
      />
      <span className="timecode w-10" data-testid={`${testid}-duration`}>
        {formatMs(durationMs)}
      </span>
    </div>
  );
}

// Shared step controls so the dock transport and the song hero drive the
// same queue actions with the same accessible names.
export function PreviousTrackButton({
  size = 20,
  className = 'icon-btn',
  testid = 'previous',
}: {
  size?: number;
  className?: string;
  testid?: string;
}) {
  const { t } = useTranslation();
  const label = t('controls.previousTrack');
  return (
    <Tooltip label={label}>
      <button type="button" className={className} data-testid={testid} aria-label={label} onClick={() => player.previous()}>
        <PreviousIcon size={size} />
      </button>
    </Tooltip>
  );
}

export function NextTrackButton({
  size = 20,
  className = 'icon-btn',
  testid = 'next',
}: {
  size?: number;
  className?: string;
  testid?: string;
}) {
  const { t } = useTranslation();
  const label = t('controls.nextTrack');
  return (
    <Tooltip label={label}>
      <button type="button" className={className} data-testid={testid} aria-label={label} onClick={() => player.next()}>
        <NextIcon size={size} />
      </button>
    </Tooltip>
  );
}

export function TransportControls({ size = 'md' }: { size?: 'md' | 'lg' }) {
  const { t } = useTranslation();
  const shuffle = playerStore((state) => state.queue.shuffle);
  const repeat = playerStore((state) => state.queue.repeat);
  const iconSize = size === 'lg' ? 22 : 18;
  const shuffleLabel = shuffle ? t('controls.shuffleOn') : t('controls.shuffleOff');
  const repeatLabel =
    repeat === 'off' ? t('controls.repeatOff') : repeat === 'one' ? t('controls.repeatOne') : t('controls.repeatAll');
  return (
    <div className="flex items-center gap-1 sm:gap-2">
      <Tooltip label={shuffleLabel}>
        <button
          type="button"
          className="icon-btn"
          data-testid="shuffle"
          aria-pressed={shuffle}
          aria-label={shuffleLabel}
          onClick={() => player.toggleShuffle()}
        >
          <ShuffleIcon size={iconSize} />
        </button>
      </Tooltip>
      <PreviousTrackButton size={iconSize + 2} />
      <PlayPauseButton testid={size === 'lg' ? 'play-pause-lg' : 'play-pause'} size={size} />
      <NextTrackButton size={iconSize + 2} />
      <Tooltip label={repeatLabel}>
        <button
          type="button"
          className="icon-btn"
          data-testid="repeat"
          aria-pressed={repeat !== 'off'}
          aria-label={repeatLabel}
          onClick={() => player.cycleRepeat()}
        >
          {repeat === 'one' ? <RepeatOneIcon size={iconSize} /> : <RepeatIcon size={iconSize} />}
        </button>
      </Tooltip>
    </div>
  );
}

// Volume rides on the audio element; browsers that ignore element volume
// simply keep their device-level control.
export function VolumeControl() {
  const { t } = useTranslation();
  const volume = playerStore((state) => state.volume);
  const muted = playerStore((state) => state.muted);
  const effective = muted ? 0 : volume;
  const muteLabel = muted ? t('controls.unmute') : t('controls.mute');
  return (
    <div className="flex items-center gap-2">
      <Tooltip label={muteLabel}>
        <button
          type="button"
          className="icon-btn"
          data-testid="mute"
          aria-pressed={muted}
          aria-label={muteLabel}
          onClick={() => player.toggleMute()}
        >
          {muted || volume === 0 ? <VolumeMutedIcon size={20} /> : <VolumeIcon size={20} />}
        </button>
      </Tooltip>
      <input
        type="range"
        className="rail volume-rail w-24"
        data-testid="volume"
        min={0}
        max={1}
        step={0.05}
        value={effective}
        aria-label={t('controls.volume')}
        aria-valuetext={t('controls.volumeValue', { count: Math.round(effective * 100) })}
        style={{ ['--fill' as string]: `${effective * 100}%` }}
        onChange={(event) => player.setVolume(Number(event.target.value))}
      />
    </div>
  );
}

export function PlayingIndicator() {
  return (
    <span className="eq" aria-hidden>
      <span />
      <span />
      <span />
    </span>
  );
}
