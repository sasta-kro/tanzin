// Recent result selections: bounded, deduplicated device memory scoped per
// account and cleared wholesale by the session lifecycle.

import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  clearRecentSelections,
  getRecentSelections,
  recordRecentSelection,
  removeRecentSelection,
  useRecentSelections,
  type RecentSelection,
} from './recentSelections';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function recordAll(accountId: string, selections: RecentSelection[]): void {
  for (const selection of selections) recordRecentSelection(accountId, selection);
}

const trackA: RecentSelection = { kind: 'track', id: 'tr-a', title: 'Nightdrive', artist: 'Kesh Harbor' };
const trackB: RecentSelection = { kind: 'track', id: 'tr-b', title: 'Low Tide', artist: 'Marea' };
const albumA: RecentSelection = { kind: 'album', id: 'al-a', title: 'Café Lights', artist: 'Kesh Harbor' };
const artistA: RecentSelection = { kind: 'artist', id: 'ar-a', title: 'Kesh Harbor' };
const playlistA: RecentSelection = { kind: 'playlist', id: 'pl-a', title: 'Evening Mix', trackCount: 4 };

// Renders the real hook through a probe component because the plain
// createRoot harness has no renderHook helper.
function renderSelectionsProbe(initialAccount: string | null) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let latest: RecentSelection[] = [];
  function Probe({ accountId }: { accountId: string | null }) {
    latest = useRecentSelections(accountId);
    return null;
  }
  const root = createRoot(container);
  act(() => {
    root.render(<Probe accountId={initialAccount} />);
  });
  return {
    read: () => latest,
    setAccount: (accountId: string | null) => {
      act(() => {
        root.render(<Probe accountId={accountId} />);
      });
    },
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe('recent result selections', () => {
  it('keeps the newest selection first', () => {
    clearRecentSelections();
    recordAll('ac-1', [trackA, trackB, albumA]);
    expect(getRecentSelections('ac-1')).toEqual([albumA, trackB, trackA]);
  });

  it('moves a repeated selection to the front and refreshes its snapshot', () => {
    clearRecentSelections();
    recordAll('ac-1', [trackA, trackB]);
    const renamed: RecentSelection = { ...trackA, title: 'Nightdrive (Remaster)' };
    recordRecentSelection('ac-1', renamed);
    expect(getRecentSelections('ac-1')).toEqual([renamed, trackB]);
  });

  it('keeps the same id under different kinds as distinct entries', () => {
    clearRecentSelections();
    const artistOfTrack: RecentSelection = { kind: 'artist', id: 'tr-a', title: 'Same id' };
    recordAll('ac-1', [trackA, artistOfTrack]);
    expect(getRecentSelections('ac-1')).toEqual([artistOfTrack, trackA]);
  });

  it('rejects records without an id or title', () => {
    clearRecentSelections();
    recordRecentSelection('ac-1', { kind: 'track', id: '  ', title: 'No id' });
    recordRecentSelection('ac-1', { kind: 'track', id: 'tr-a', title: '  ' });
    expect(getRecentSelections('ac-1')).toEqual([]);
  });

  it('bounds the list and drops the oldest entries first', () => {
    clearRecentSelections();
    for (let index = 0; index < 10; index += 1) {
      recordRecentSelection('ac-1', { kind: 'track', id: `tr-${index}`, title: `Track ${index}` });
    }
    const entries = getRecentSelections('ac-1');
    expect(entries.length).toBe(8);
    expect(entries[0].id).toBe('tr-9');
    expect(entries[7].id).toBe('tr-2');
  });

  it('removes one entry by kind and id', () => {
    clearRecentSelections();
    recordAll('ac-1', [trackA, albumA, artistA, playlistA]);
    removeRecentSelection('ac-1', { kind: 'album', id: 'al-a' });
    expect(getRecentSelections('ac-1')).toEqual([playlistA, artistA, trackA]);
  });

  it('scopes entries per account and keeps other accounts intact on removal', () => {
    clearRecentSelections();
    recordAll('ac-1', [trackA, trackB]);
    recordAll('ac-2', [albumA]);
    expect(getRecentSelections('ac-1')).toEqual([trackB, trackA]);
    expect(getRecentSelections('ac-2')).toEqual([albumA]);
    removeRecentSelection('ac-1', { kind: 'track', id: 'tr-a' });
    expect(getRecentSelections('ac-1')).toEqual([trackB]);
    expect(getRecentSelections('ac-2')).toEqual([albumA]);
  });

  it('notifies the hook for the signed-in account only', () => {
    clearRecentSelections();
    const probe = renderSelectionsProbe('ac-1');
    expect(probe.read()).toEqual([]);
    act(() => {
      recordRecentSelection('ac-1', trackA);
    });
    expect(probe.read()).toEqual([trackA]);
    act(() => {
      recordRecentSelection('ac-2', albumA);
    });
    expect(probe.read()).toEqual([trackA]);
    probe.setAccount('ac-2');
    expect(probe.read()).toEqual([albumA]);
    probe.setAccount(null);
    expect(probe.read()).toEqual([]);
    probe.unmount();
  });

  it('clears every account wholesale', () => {
    clearRecentSelections();
    recordAll('ac-1', [trackA]);
    recordAll('ac-2', [albumA]);
    clearRecentSelections();
    expect(getRecentSelections('ac-1')).toEqual([]);
    expect(getRecentSelections('ac-2')).toEqual([]);
  });
});
