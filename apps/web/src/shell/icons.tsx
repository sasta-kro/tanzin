import type { ReactNode } from 'react';

function ShellIcon({ size = 20, children }: { size?: number; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export function HomeIcon() {
  return <ShellIcon><path d="m3 10 9-7 9 7v10h-6v-6H9v6H3z" /></ShellIcon>;
}

export function SettingsIcon() {
  return <ShellIcon><path d="M4 6h7m4 0h5M4 12h2m4 0h10M4 18h10m4 0h2" /><path d="M11 3.5v5M6 9.5v5m8 1v5" /></ShellIcon>;
}

export function SunIcon({ size }: { size?: number }) {
  return <ShellIcon size={size}><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M19 5l-1.5 1.5m-11 11L5 19" /></ShellIcon>;
}

export function MoonIcon({ size }: { size?: number }) {
  return <ShellIcon size={size}><path d="M20.7 14.3A8.9 8.9 0 0 1 9.7 3.3a9 9 0 1 0 11 11Z" /></ShellIcon>;
}

export function BackIcon() {
  return <ShellIcon><path d="m14.5 5-7 7 7 7" /></ShellIcon>;
}
