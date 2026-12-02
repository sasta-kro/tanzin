// Recent committed searches: bounded, deduplicated, keystroke-coalescing
// device memory scoped per account and cleared wholesale by the session
// lifecycle.

import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  clearRecentSearches,
  commitRecentSearch,
  getRecentSearches,
  removeRecentSearch,
  useRecentSearches,
} from './recentSearches';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function commitAll(accountId: string, queries: string[]): void {
  for (const query of queries) commitRecentSearch(accountId, query);
}

// Renders the real hook through a probe component because the plain
// createRoot harness has no renderHook helper.
function renderRecentsProbe(initialAccount: string | null) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let latest: string[] = [];
  function Probe({ accountId }: { accountId: string | null }) {
    latest = useRecentSearches(accountId);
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

describe('recent committed searches', () => {
  it('keeps the newest committed search first', () => {
    clearRecentSearches();
    commitAll('ac-1', ['justin', 'aurora']);
    expect(getRecentSearches('ac-1')).toEqual(['aurora', 'justin']);
  });

  it('deduplicates by case-folded text and moves the match to the front', () => {
    clearRecentSearches();
    commitAll('ac-1', ['justin', 'aurora', 'Justin']);
    expect(getRecentSearches('ac-1')).toEqual(['Justin', 'aurora']);
  });

  it('replaces the newest entry when the commit extends it, so typing steps stay one entry', () => {
    clearRecentSearches();
    commitRecentSearch('ac-1', 'just');
    commitRecentSearch('ac-1', 'justin', 'just');
    commitRecentSearch('ac-1', 'justin bieber', 'justin');
    expect(getRecentSearches('ac-1')).toEqual(['justin bieber']);
  });

  it('keeps distinct queries as separate entries even when one is a prefix', () => {
    clearRecentSearches();
    commitAll('ac-1', ['just', 'justin bieber']);
    expect(getRecentSearches('ac-1')).toEqual(['justin bieber', 'just']);
  });

  it('bounds the list and drops the oldest entries first', () => {
    clearRecentSearches();
    commitAll('ac-1', ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9']);
    expect(getRecentSearches('ac-1')).toEqual(['q9', 'q8', 'q7', 'q6', 'q5', 'q4', 'q3', 'q2']);
  });

  it('removes one entry by folded text', () => {
    clearRecentSearches();
    commitAll('ac-1', ['justin', 'aurora']);
    removeRecentSearch('ac-1', 'JUSTIN ');
    expect(getRecentSearches('ac-1')).toEqual(['aurora']);
  });

  it('keeps accounts isolated', () => {
    clearRecentSearches();
    commitAll('ac-1', ['justin']);
    commitAll('ac-2', ['aurora']);
    expect(getRecentSearches('ac-1')).toEqual(['justin']);
    expect(getRecentSearches('ac-2')).toEqual(['aurora']);
  });

  it('clears every account at once for the session lifecycle', () => {
    commitAll('ac-1', ['justin']);
    commitAll('ac-2', ['aurora']);
    clearRecentSearches();
    expect(getRecentSearches('ac-1')).toEqual([]);
    expect(getRecentSearches('ac-2')).toEqual([]);
  });

  it('ignores blank commits', () => {
    clearRecentSearches();
    commitAll('ac-1', ['   ']);
    expect(getRecentSearches('ac-1')).toEqual([]);
  });

  it('publishes commits and removals through the hook snapshot', () => {
    clearRecentSearches();
    const probe = renderRecentsProbe('ac-1');
    expect(probe.read()).toEqual([]);
    act(() => {
      commitRecentSearch('ac-1', 'justin');
    });
    expect(probe.read()).toEqual(['justin']);
    act(() => {
      removeRecentSearch('ac-1', 'justin');
    });
    expect(probe.read()).toEqual([]);
    probe.unmount();
  });

  it('answers an empty snapshot without a bound account', () => {
    clearRecentSearches();
    commitAll('ac-1', ['justin']);
    const probe = renderRecentsProbe(null);
    expect(probe.read()).toEqual([]);
    probe.setAccount('ac-1');
    expect(probe.read()).toEqual(['justin']);
    probe.unmount();
  });
});
