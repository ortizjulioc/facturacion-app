"use client";

import { useSyncExternalStore } from "react";

/**
 * El minuto actual (ms desde 1970, redondeado al minuto), que se actualiza solo. En el servidor es null: lo que dependa
 * de la hora se pinta al hidratar, sin desajustes.
 */
export function useNowMinute(): number | null {
  return useSyncExternalStore(subscribeMinute, currentMinute, () => null);
}

const currentMinute = () => Math.floor(Date.now() / 60_000) * 60_000;

function subscribeMinute(onChange: () => void) {
  const id = setInterval(onChange, 15_000);
  return () => clearInterval(id);
}

/** La pantalla es angosta (teléfono). En el servidor, false. */
export function useNarrowScreen(): boolean {
  return useSyncExternalStore(subscribeNarrow, () => window.matchMedia(NARROW).matches, () => false);
}

const NARROW = "(max-width: 767px)";

function subscribeNarrow(onChange: () => void) {
  const mq = window.matchMedia(NARROW);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

/** El origen de la página ("https://salon.example"). En el servidor, cadena vacía. */
export function useOrigin(): string {
  return useSyncExternalStore(noSubscribe, () => window.location.origin, () => "");
}

const noSubscribe = () => () => {};
