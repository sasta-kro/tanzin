import { useEffect, useState } from 'react';
import { artworkUrl } from '../api/queries';

interface ArtworkProps {
  opaqueId: string | undefined;
  alt: string;
  size?: number;
  className?: string;
}

// Catalog artwork through the authorized same-origin route. Absent or
// failing artwork falls back to an inline placeholder, never a hotlink.
export function Artwork({ opaqueId, alt, size = 300, className }: ArtworkProps) {
  const [failed, setFailed] = useState(false);
  const url = artworkUrl(opaqueId, size);

  useEffect(() => {
    setFailed(false);
  }, [opaqueId]);

  if (url == null || failed) {
    return (
      <div className={`flex items-center justify-center bg-ink-800 ${className ?? ''}`} aria-hidden>
        <ArtworkFallbackGlyph />
      </div>
    );
  }
  return (
    <img
      src={url}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className={className}
    />
  );
}

function ArtworkFallbackGlyph() {
  return (
    <svg width="42%" height="42%" viewBox="0 0 24 24" fill="none" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="3" stroke="rgba(244,239,228,0.18)" />
      <circle cx="9.5" cy="14.5" r="1.8" fill="rgba(227,178,105,0.7)" />
      <path d="M11.3 14.5V8.2l5.2-1.2v6" stroke="rgba(227,178,105,0.7)" strokeWidth="1.4" />
      <circle cx="16.5" cy="13" r="1.6" fill="rgba(227,178,105,0.7)" />
    </svg>
  );
}
