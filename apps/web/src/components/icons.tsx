// Inline SVG icon set. Stroke-based, currentColor, no external assets.

interface IconProps {
  size?: number;
  className?: string;
}

function base(size: number | undefined, className: string | undefined) {
  return {
    width: size ?? 18,
    height: size ?? 18,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className,
    'aria-hidden': true,
  };
}

export function PlayIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)} fill="currentColor" stroke="none">
      <path d="M8 5.5v13a.6.6 0 0 0 .92.5l10-6.5a.6.6 0 0 0 0-1L8.92 5A.6.6 0 0 0 8 5.5Z" />
    </svg>
  );
}

export function PauseIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)} fill="currentColor" stroke="none">
      <rect x="7" y="5" width="3.6" height="14" rx="1.2" />
      <rect x="13.4" y="5" width="3.6" height="14" rx="1.2" />
    </svg>
  );
}

export function PreviousIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)} fill="currentColor" stroke="none">
      <rect x="5" y="5.5" width="2.6" height="13" rx="1.1" />
      <path d="M19 6.7v10.6a.6.6 0 0 1-.93.5l-8-5.3a.6.6 0 0 1 0-1l8-5.3a.6.6 0 0 1 .93.5Z" />
    </svg>
  );
}

export function NextIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)} fill="currentColor" stroke="none">
      <path d="M5 6.7v10.6a.6.6 0 0 0 .93.5l8-5.3a.6.6 0 0 0 0-1l-8-5.3A.6.6 0 0 0 5 6.7Z" />
      <rect x="16.4" y="5.5" width="2.6" height="13" rx="1.1" />
    </svg>
  );
}

export function ShuffleIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M3 6h3.5c1.3 0 2.5.6 3.2 1.7l4.6 6.6c.7 1.1 1.9 1.7 3.2 1.7H21" />
      <path d="M3 16h3.5c1.3 0 2.5-.6 3.2-1.7l.9-1.3" />
      <path d="M13.4 8.9l.9-1.2c.7-1.1 1.9-1.7 3.2-1.7H21" />
      <path d="M18 3l3 3-3 3" />
      <path d="M18 13l3 3-3 3" />
    </svg>
  );
}

export function RepeatIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 9.5A3.5 3.5 0 0 1 7.5 6H18l-2.5-2.5" />
      <path d="M20 14.5a3.5 3.5 0 0 1-3.5 3.5H6l2.5 2.5" />
    </svg>
  );
}

export function RepeatOneIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 9.5A3.5 3.5 0 0 1 7.5 6H18l-2.5-2.5" />
      <path d="M20 14.5a3.5 3.5 0 0 1-3.5 3.5H6l2.5 2.5" />
      <path d="M12.2 9.5l1.4-.9V14" />
    </svg>
  );
}

export function VolumeIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 9.5v5h3l4 3.5V6L7 9.5H4Z" fill="currentColor" stroke="none" />
      <path d="M14.5 9a4.2 4.2 0 0 1 0 6" />
      <path d="M16.8 6.6a7.5 7.5 0 0 1 0 10.8" />
    </svg>
  );
}

export function VolumeMutedIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 9.5v5h3l4 3.5V6L7 9.5H4Z" fill="currentColor" stroke="none" />
      <path d="M15 9.5l5 5" />
      <path d="M20 9.5l-5 5" />
    </svg>
  );
}

export function QueueIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 6h16" />
      <path d="M4 12h10" />
      <path d="M4 18h10" />
      <circle cx="18.5" cy="16.5" r="2.6" />
      <path d="M21.1 16.5V9l-2.6 1" />
    </svg>
  );
}

export function SearchIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="10.5" cy="10.5" r="6.2" />
      <path d="M15.2 15.2 20 20" />
    </svg>
  );
}

export function LibraryIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M5 4v16" />
      <path d="M10 4v16" />
      <path d="M14.6 5l3.8 14.4" />
    </svg>
  );
}

export function LogoutIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M14 4h4.5A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5H14" />
      <path d="M10 8l-4 4 4 4" />
      <path d="M6 12h10" />
    </svg>
  );
}

export function PlusIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  );
}

export function PlayNextIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 6h12" />
      <path d="M4 12h9" />
      <path d="M4 18h9" />
      <path d="M18 8v10" />
      <path d="M18 18l3.5-2.5L18 13" />
    </svg>
  );
}

export function RemoveIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M5 12h14" />
    </svg>
  );
}

export function ChevronUpIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M6 14.5 12 9l6 5.5" />
    </svg>
  );
}

export function ChevronDownIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M6 9.5 12 15l6-5.5" />
    </svg>
  );
}

export function ErrorIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 8v4.5" />
      <path d="M12 15.8v.2" />
    </svg>
  );
}

// Provisional music note used across both palettes.
export function BrandGlyph({ size = 26, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" className={className} aria-hidden>
      <rect width="64" height="64" rx="20" fill="var(--chrome-progress)" />
      <g stroke="var(--on-primary)" strokeWidth="4.2" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <path d="M32 21v22M32 21l11 4" />
      </g>
      <circle cx="26" cy="43" r="7.5" fill="var(--on-primary)" />
    </svg>
  );
}

export function HeartIcon({ size, className, filled = false }: IconProps & { filled?: boolean }) {
  return (
    <svg {...base(size, className)} fill={filled ? 'currentColor' : 'none'}>
      <path d="M12 19.5c-.3 0-4.6-2.7-6.8-5.4C3.6 12.1 3.7 9.2 5.6 7.6c1.7-1.4 4.1-1.1 5.6.6l.8 1 .8-1c1.5-1.7 3.9-2 5.6-.6 1.9 1.6 2 4.5.4 6.5-2.2 2.7-6.5 5.4-6.8 5.4Z" />
    </svg>
  );
}

export function HomeIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4.5 10.5 12 4l7.5 6.5" />
      <path d="M6.5 9.5V20h11V9.5" />
      <path d="M10 20v-5.5h4V20" />
    </svg>
  );
}

export function HistoryIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </svg>
  );
}

export function PlaylistIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 6h12" />
      <path d="M4 11h12" />
      <path d="M4 16h8" />
      <circle cx="17.5" cy="16.5" r="2.8" />
      <path d="M20.3 16.5V8.5l1.7.7" />
    </svg>
  );
}

export function TagIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 5h7l9 9-7 7-9-9V5Z" />
      <circle cx="8.2" cy="9.2" r="1.2" />
    </svg>
  );
}

export function ShieldIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M12 3.5 5 6v5.5c0 4.4 3 7.6 7 9 4-1.4 7-4.6 7-9V6l-7-2.5Z" />
    </svg>
  );
}

export function TrashIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M5 7h14" />
      <path d="M9 7V5h6v2" />
      <path d="M7 7v12.5h10V7" />
      <path d="M10.5 10.5v6" />
      <path d="M13.5 10.5v6" />
    </svg>
  );
}

export function PencilIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="m5 19 .8-3.2L16.6 5a1.4 1.4 0 0 1 2 0l.4.4a1.4 1.4 0 0 1 0 2L8.2 18.2 5 19Z" />
      <path d="m14.8 6.8 2.4 2.4" />
    </svg>
  );
}

export function LyricsIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 5.5h16v10.5H10l-4.5 3.2v-3.2H4Z" />
      <path d="M7.5 9h9" />
      <path d="M7.5 12h6" />
    </svg>
  );
}

export function CloseIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="m6 6 12 12" />
      <path d="m18 6-12 12" />
    </svg>
  );
}

export function ChevronsLeftIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="m11.5 7.5-4.5 4.5 4.5 4.5" />
      <path d="m17.5 7.5-4.5 4.5 4.5 4.5" />
    </svg>
  );
}

export function ChevronsRightIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="m12.5 7.5 4.5 4.5-4.5 4.5" />
      <path d="m6.5 7.5 4.5 4.5-4.5 4.5" />
    </svg>
  );
}

export function PlaylistPlusIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M4 6h12" />
      <path d="M4 11h12" />
      <path d="M4 16h6" />
      <path d="M17 14v6" />
      <path d="M14 17h6" />
    </svg>
  );
}

export function MoreIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)} fill="currentColor" stroke="none">
      <circle cx="5" cy="12" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="19" cy="12" r="1.6" />
    </svg>
  );
}

export function GridIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="4" y="4" width="7" height="7" rx="1.5" />
      <rect x="13" y="4" width="7" height="7" rx="1.5" />
      <rect x="4" y="13" width="7" height="7" rx="1.5" />
      <rect x="13" y="13" width="7" height="7" rx="1.5" />
    </svg>
  );
}

export function ListIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <rect x="4" y="5" width="5" height="5" rx="1" />
      <path d="M12.5 6.5H20" />
      <path d="M12.5 8.5H17" />
      <rect x="4" y="14" width="5" height="5" rx="1" />
      <path d="M12.5 15.5H20" />
      <path d="M12.5 17.5H17" />
    </svg>
  );
}

export function SortIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M8 19.5v-15" />
      <path d="M4.5 8 8 4.5 11.5 8" />
      <path d="M16 4.5v15" />
      <path d="M12.5 16 16 19.5 19.5 16" />
    </svg>
  );
}

export function CheckIcon({ size, className }: IconProps) {
  return (
    <svg {...base(size, className)}>
      <path d="M5 12.5 10 17.5 19 7" />
    </svg>
  );
}
