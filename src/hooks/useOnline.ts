"use client";

import { useSyncExternalStore } from "react";
import { isOnline } from "@/lib/image/composer";

function subscribe(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

// navigator.onLine, kept current by the online/offline events. The server
// render assumes online so nothing is disabled before hydration.
export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, isOnline, () => true);
}
