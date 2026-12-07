"use client";

import { useState, type FormEvent } from "react";
import { Button, ErrorNote, Field, Input } from "@/components/ui";
import { api, errorMessage, expectOk } from "@/lib/api";

/** PIN de 4 a 6 dígitos con el que la persona se identifica en la caja registradora. */
export function PinForm({ who, onDone }: { who: { userId: string; self: boolean }; onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    const pin = String(new FormData(e.currentTarget).get("pin") ?? "").trim();
    try {
      await expectOk(
        who.self
          ? await api.v1.pins.me.$put({ json: { pin } })
          : await api.v1.pins[":userId"].$put({ param: { userId: who.userId }, json: { pin } }),
      );
      onDone();
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  }
  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <Field label="PIN (4 a 6 dígitos)" hint="Sin repetir el mismo dígito ni secuencias como 1234.">
        <Input name="pin" type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{4,6}" maxLength={6} required autoFocus />
      </Field>
      <ErrorNote message={error} />
      <div className="flex justify-end">
        <Button disabled={saving}>{saving ? "Guardando…" : "Guardar PIN"}</Button>
      </div>
    </form>
  );
}
