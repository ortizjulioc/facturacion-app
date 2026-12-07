"use client";

import { useState } from "react";
import { MODULES, MODULE_INFO, type ModuleKey } from "@facturacion/core";
import { useDialogs } from "@/components/dialogs";
import { usePanel } from "@/components/panel-context";
import { Button, Checkbox, ErrorNote, PageHeader } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";

/** Solo el súper admin: qué partes del sistema usa este cliente. Lo apagado desaparece del menú y de la API. */
export function ModulosView() {
  const { hasModule, reloadAccess } = usePanel();
  const { toast } = useDialogs();
  const [selected, setSelected] = useState<Set<ModuleKey>>(() => new Set(MODULES.filter((m) => hasModule(m))));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save() {
    setError(null);
    setSaving(true);
    try {
      await unwrap(await api.v1.instance.modules.$put({ json: { modules: MODULES.filter((m) => selected.has(m)) } }));
      reloadAccess();
      toast("Módulos guardados");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Módulos"
        description="Enciende solo lo que este cliente usa. Lo apagado desaparece del menú para todos y la API lo rechaza; los datos no se borran."
      />
      <div className="space-y-4 rounded-xl border border-zinc-200 bg-surface shadow-card p-6 dark:border-zinc-800">
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Facturación, productos, clientes, sucursales, configuración fiscal, reportes y usuarios están siempre activos.
        </p>
        {MODULES.map((m) => (
          <div key={m}>
            <Checkbox
              label={MODULE_INFO[m].label}
              checked={selected.has(m)}
              onChange={(e) =>
                setSelected((prev) => {
                  const next = new Set(prev);
                  if (e.target.checked) next.add(m);
                  else next.delete(m);
                  return next;
                })
              }
            />
            <p className="ml-6 text-xs text-zinc-500">{MODULE_INFO[m].description}</p>
          </div>
        ))}
        <ErrorNote message={error} />
        <div className="flex justify-end">
          <Button onClick={save} disabled={saving}>
            {saving ? "Guardando…" : "Guardar módulos"}
          </Button>
        </div>
      </div>
    </>
  );
}
