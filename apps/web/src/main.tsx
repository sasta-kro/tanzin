import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { queryClient } from './queryClient';
import { router } from './router';
import { bindSessionClient, installUnauthorizedRecovery } from './session/session';
import { player } from './player/controller';
import { startPlaybackTelemetry } from './telemetry/playbackTelemetry';
import './styles.css';

bindSessionClient(queryClient);
installUnauthorizedRecovery();

// Mount the single audio controller with the app so playback survives every
// route change for the whole page lifetime.
player.ensureAudio();
startPlaybackTelemetry(player);

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
