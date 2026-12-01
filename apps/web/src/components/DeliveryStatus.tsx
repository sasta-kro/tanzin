import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { playerStore } from '../player/store';
import { trackDeliveryQuery } from '../api/queries';
import { supportedSourceFormats } from '../player/capabilities';

// The conversion indicator for the playing track. Direct deliveries render
// nothing, so the surface only speaks up when a source actually requires
// conversion. The seek hint explains the cold-conversion range limitation
// reported by the delivery decision.
export function DeliveryStatus({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  const queue = playerStore((state) => state.queue);
  const entry = queue.entries.find((candidate) => candidate.uid === queue.currentUid);
  const quality = playerStore((state) => state.quality);
  const delivery = useQuery({
    ...trackDeliveryQuery(entry?.track.id ?? '', quality, supportedSourceFormats()),
    enabled: entry != null,
  });

  if (entry == null || delivery.data == null) return null;
  const info = delivery.data;
  if (info.delivery !== 'converted' || info.outputFormat == null) return null;

  const format = info.outputFormat.toUpperCase();
  return (
    <div className={`space-y-1 ${className}`} data-testid="delivery-status">
      <p className="text-xs text-paper-dim" data-testid="delivery-badge">
        {t('player.convertedBadge', { format, kbps: info.outputBitRateKbps })}
      </p>
      {info.rangeSupport === 'cached' ? (
        <p className="text-xs text-paper-faint" data-testid="delivery-seek-hint">
          {t('player.seekHint')}
        </p>
      ) : null}
    </div>
  );
}
