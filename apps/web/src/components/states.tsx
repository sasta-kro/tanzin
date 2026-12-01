import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ErrorIcon } from './icons';

export function SectionHeader({ title, action, id }: { title: string; action?: ReactNode; id?: string }) {
  return (
    <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h2 id={id} className="text-lg font-semibold text-paper sm:text-2xl">
        {title}
      </h2>
      {action}
    </div>
  );
}

export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="panel flex flex-col items-center gap-2 px-6 py-10 text-center">
      <p className="display text-lg text-paper-dim">{title}</p>
      {hint != null ? <p className="max-w-sm text-sm text-paper-faint">{hint}</p> : null}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="panel flex flex-col items-center gap-3 px-6 py-8 text-center" role="status">
      <span className="text-clay-400">
        <ErrorIcon size={26} />
      </span>
      <p className="max-w-md text-sm text-paper-dim">{message}</p>
      <button type="button" className="btn btn-ghost" onClick={onRetry}>
        {t('common.tryAgain')}
      </button>
    </div>
  );
}

export function SkeletonGrid({ count = 4 }: { count?: number }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5" aria-hidden>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="cover-card">
          <div className="skeleton aspect-square w-full rounded-[10px]" />
          <div className="skeleton mt-3 h-4 w-3/4" />
          <div className="skeleton mt-2 h-3 w-1/2" />
        </div>
      ))}
    </div>
  );
}

export function SkeletonRows({ count = 5 }: { count?: number }) {
  return (
    <div className="space-y-1" aria-hidden>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="flex items-center gap-3 px-2 py-2">
          <div className="skeleton h-4 w-4" />
          <div className="skeleton h-4 w-1/3" />
          <div className="skeleton h-4 w-1/4" />
          <div className="skeleton ml-auto h-4 w-10" />
        </div>
      ))}
    </div>
  );
}
