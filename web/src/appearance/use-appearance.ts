import { useEffect } from 'react';
import { syncDocumentFavicon } from './favicon';
import { appearanceKey, bootstrapAppearance, schemeQuery, themeIDs, type Appearance } from './theme';

let currentValue: string | null = null;

function applyCurrentAppearance() {
  bootstrapAppearance(document.documentElement, () => currentValue, matchMedia(schemeQuery).matches, themeIDs);
  syncDocumentFavicon(document.documentElement);
}

export function readAppliedAppearance(): Appearance {
  let raw = currentValue;
  try {
    const stored = localStorage.getItem(appearanceKey);
    if (stored !== null) raw = stored;
  } catch {
    // Keep the in-memory preference when storage is inaccessible.
  }
  return bootstrapAppearance({ dataset: {} }, () => raw, false, themeIDs);
}

export function applyAppearance(appearance: Record<keyof Appearance, string>) {
  currentValue = JSON.stringify(appearance);
  try {
    localStorage.setItem(appearanceKey, currentValue);
  } catch {
    // Apply the current preference even when caching is disabled.
  }
  applyCurrentAppearance();
}

export function useAppearance() {
  useEffect(() => {
    const scheme = matchMedia(schemeQuery);
    function readCache() {
      try {
        currentValue = localStorage.getItem(appearanceKey);
      } catch {
        // Keep the current preference when storage is inaccessible.
      }
      applyCurrentAppearance();
    }
    function onStorageChange(event: StorageEvent) {
      if (event.key === null || event.key === appearanceKey) readCache();
    }
    scheme.addEventListener('change', applyCurrentAppearance);
    window.addEventListener('storage', onStorageChange);
    readCache();
    return () => {
      scheme.removeEventListener('change', applyCurrentAppearance);
      window.removeEventListener('storage', onStorageChange);
    };
  }, []);
}
