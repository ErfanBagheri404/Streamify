import { useEffect, useRef } from "react";
import { AppState } from "react-native";
import { useAuth } from "../hooks/useAuth";
import { useSettings } from "../contexts/SettingsContext";
import { refreshStoredLibraryMetadata } from "../lib/cloud-library-sync";
import {
  clearMobileLibrarySyncSession,
  initializeMobileLibrarySync,
  isMobileLibraryProjectionEventActive,
  subscribeMobileLibrarySyncProjection,
  syncMobileLibraryNow,
} from "../lib/library-sync-runtime";
import { subscribeToLibraryUpdates } from "../utils/storage";
import { debounce } from "../utils/formatters";

const AUTO_PUSH_DEBOUNCE_MS = 800;
const PULL_FALLBACK_INTERVAL_MS = 45000;

export function CloudLibraryBridge() {
  const { user, isConfigured, isLoading } = useAuth();
  const { settings } = useSettings();
  const autoSync = settings.autoSyncLibrary;
  const initializedUserIdRef = useRef<string | null>(null);
  const syncInFlightRef = useRef(false);

  // Initialize the server-authoritative operation sync for the signed-in user.
  useEffect(() => {
    if (isLoading || !isConfigured) return;
    const userId = user?.id?.trim() || null;
    if (!userId) {
      initializedUserIdRef.current = null;
      void clearMobileLibrarySyncSession().catch(() => {});
      return;
    }
    if (initializedUserIdRef.current === userId) return;
    initializedUserIdRef.current = userId;
    void initializeMobileLibrarySync(userId).catch(() => {
      if (initializedUserIdRef.current === userId) {
        initializedUserIdRef.current = null;
      }
    });
  }, [isConfigured, isLoading, user?.id]);

  // Refresh placeholder track metadata after server mutations are projected.
  useEffect(() => {
    let cancelled = false;
    const refresh = debounce(() => {
      if (cancelled) return;
      void refreshStoredLibraryMetadata().catch(() => {});
    }, 600);
    const unsubscribe = subscribeMobileLibrarySyncProjection(() => {
      refresh();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  // Push durable outbox changes after local edits; Realtime/poll are just nudges.
  useEffect(() => {
    if (!autoSync || !isConfigured || !user?.id) return;

    const runSync = () => {
      if (syncInFlightRef.current) return;
      syncInFlightRef.current = true;
      void syncMobileLibraryNow()
        .catch(() => {})
        .finally(() => {
          syncInFlightRef.current = false;
        });
    };
    const debouncedSync = debounce(runSync, AUTO_PUSH_DEBOUNCE_MS);
    const unsubscribe = subscribeToLibraryUpdates(() => {
      // Projection of server state emits the same local event; never re-sync in a loop.
      if (isMobileLibraryProjectionEventActive()) return;
      debouncedSync();
    });
    const interval = setInterval(runSync, PULL_FALLBACK_INTERVAL_MS);
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") runSync();
    });
    return () => {
      unsubscribe();
      clearInterval(interval);
      subscription.remove();
    };
  }, [autoSync, isConfigured, user?.id]);

  return null;
}
