"use client";

import { useState, type FocusEvent } from "react";
import { api } from "@/lib/api";

type Hint = { tone: "ok" | "warn" | "muted"; text: string } | null;

/**
 * Consulta el padrón de la DGII al salir del campo del RNC/cédula de un formulario: si el contribuyente existe, completa
 * el nombre (si está vacío) y muestra su estado; si no aparece, lo avisa. El formulario debe tener los campos
 * `documentType` y `name`. Si el padrón no está cargado, simplemente no dice nada.
 */
export function useRncLookup() {
  const [hint, setHint] = useState<Hint>(null);

  async function onBlur(e: FocusEvent<HTMLInputElement>) {
    const form = e.currentTarget.form;
    const type = (form?.elements.namedItem("documentType") as HTMLSelectElement | null)?.value;
    const digits = e.currentTarget.value.replace(/\D/g, "");
    if ((type !== "RNC" && type !== "CEDULA") || !/^(\d{9}|\d{11})$/.test(digits)) {
      setHint(null);
      return;
    }
    try {
      const res = await api.v1.rnc[":rnc"].$get({ param: { rnc: digits } });
      if (res.status === 404) {
        setHint({ tone: "warn", text: "No aparece en el padrón de contribuyentes de la DGII: revisa el número." });
        return;
      }
      if (!res.ok) {
        setHint(null);
        return;
      }
      const { data } = (await res.json()) as { data: { name: string; status: string | null; active: boolean } };
      const name = form?.elements.namedItem("name") as HTMLInputElement | null;
      if (name && !name.value.trim()) name.value = data.name;
      setHint(
        data.active
          ? { tone: "ok", text: `Padrón DGII: ${data.name}` }
          : { tone: "warn", text: `Padrón DGII: ${data.name} · estado ${data.status ?? "desconocido"}` },
      );
    } catch {
      setHint(null);
    }
  }

  const hintNode = hint ? (
    <p className={`mt-1 text-xs ${hint.tone === "warn" ? "text-amber-700 dark:text-amber-400" : hint.tone === "ok" ? "text-emerald-700 dark:text-emerald-400" : "text-zinc-500"}`}>
      {hint.text}
    </p>
  ) : null;

  return { onBlur, hint: hintNode };
}
