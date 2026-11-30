// API access: same-origin generated client plus a shared unauthorized hook.
// The session cookie rides on same-origin requests, so no token handling
// happens anywhere in the client.

import { client } from './client/client.gen';

// The app is always served from the API origin; relative URLs keep the
// binding independent of host or port.
client.setConfig({ baseUrl: '' });

type UnauthorizedListener = () => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

client.interceptors.response.use((response) => {
  if (response.status === 401) {
    unauthorizedListeners.forEach((listener) => listener());
  }
  return response;
});

export * from './client';
export type { Problem } from './client/types.gen';
