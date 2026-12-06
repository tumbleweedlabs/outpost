import { queryOptions, useQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { useDriveCapabilities } from '../drive/uploads';
import { deviceName } from '../settings/devices';

export type PushSubscriptionItem = components['schemas']['Subscription'];

export function pushSubscriptionsQueryKey(userID: string) {
  return ['settings', 'push-subscriptions', userID] as const;
}

export function pushSubscriptionsQuery(userID: string) {
  return queryOptions({
    queryKey: pushSubscriptionsQueryKey(userID),
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/push/subscriptions', { signal })),
  });
}

/** True when this browser supports Service Workers, PushManager, and Web Notifications. */
export function isWebPushSupported(): boolean {
  return (
    window.isSecureContext &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    typeof window.Notification?.requestPermission === 'function'
  );
}

/**
 * True when Web Push is enabled on the Instance and this browser session has
 * an active sign-up. While true, the service worker owns desktop notifications
 * so open tabs skip showing duplicate `new Notification(...)` popups.
 */
export function useHasActiveWebPush(userID: string): boolean {
  const { data: capabilities } = useDriveCapabilities(userID);
  const enabled = capabilities?.features.web_push === true;
  const { data } = useQuery({
    ...pushSubscriptionsQuery(userID),
    enabled,
  });
  return Boolean(enabled && data?.items?.some((item) => item.current));
}

export function urlBase64ToUint8Array(base64URL: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64URL.length % 4)) % 4);
  const base64 = (base64URL + padding).replace(/-/gu, '+').replace(/_/gu, '/');
  const raw = atob(base64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

export function arrayBufferToBase64URL(buffer: ArrayBuffer | null): string {
  if (!buffer) return '';
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

/** Registers Outpost's minimal push service worker and waits until it is active. */
export async function registerPushServiceWorker(): Promise<ServiceWorkerRegistration> {
  const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  if (registration.active) return registration;
  const worker = registration.installing ?? registration.waiting;
  if (!worker) {
    throw new Error('Service workers are blocked in this browser.');
  }
  await new Promise<void>((resolve, reject) => {
    const onStateChange = () => {
      if (worker.state === 'activated') {
        worker.removeEventListener('statechange', onStateChange);
        resolve();
      } else if (worker.state === 'redundant') {
        worker.removeEventListener('statechange', onStateChange);
        reject(new Error('Could not activate the notification service worker.'));
      }
    };
    worker.addEventListener('statechange', onStateChange);
    onStateChange();
  });
  return registration;
}

/**
 * Signs this browser up with the Instance's VAPID public key and stores the
 * PushSubscription on the server.
 */
export async function subscribeCurrentBrowser(): Promise<PushSubscriptionItem> {
  const vapid = requireData(await apiClient.GET('/api/v1/push/vapid-key'));
  if (!vapid.enabled || !vapid.public_key) {
    throw new Error('Background notifications are turned off by your administrator.');
  }
  const registration = await registerPushServiceWorker();
  let subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    const existingKey = arrayBufferToBase64URL(subscription.options?.applicationServerKey ?? null);
    if (existingKey && existingKey !== vapid.public_key) {
      await subscription.unsubscribe().catch(() => undefined);
      subscription = null;
    }
  }
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapid.public_key),
    });
  }
  const p256dh = arrayBufferToBase64URL(subscription.getKey('p256dh'));
  const auth = arrayBufferToBase64URL(subscription.getKey('auth'));
  if (!subscription.endpoint || !p256dh || !auth) {
    throw new Error('This browser did not return valid push encryption keys.');
  }
  return requireData(await apiClient.POST('/api/v1/push/subscriptions', {
    body: {
      endpoint: subscription.endpoint,
      p256dh,
      auth,
      device_label: deviceName(navigator.userAgent),
    },
  }));
}

/** Best-effort unsubscribe of this browser's PushManager subscription. */
export async function unsubscribeCurrentBrowser(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration('/');
  if (!registration?.pushManager) return;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    await subscription.unsubscribe();
  }
}
