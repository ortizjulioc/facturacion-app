"use client";

import { useState } from "react";
import type { NcfSeries } from "@facturacion/core";
import { ErrorNote } from "@/components/ui";
import { useDialogs } from "@/components/dialogs";
import { api, errorMessage, unwrap } from "@/lib/api";
import { cx } from "@/lib/styles";

type Company = NonNullable<Awaited<ReturnType<Awaited<ReturnType<typeof api.v1.company.$get>>["json"]>>["data"]>;

const OPTIONS: { value: NcfSeries; title: string; text: string }[] = [
  {
    value: "B",
    title: "Comprobantes en papel (NCF serie B)",
    text: "B01 crédito fiscal, B02 consumo y B04 notas de crédito, con las secuencias que te autorizó la DGII. No se firman ni se envían: se declaran en el 607.",
  },
  {
    value: "E",
    title: "Facturación electrónica (e-CF)",
    text: "E31, E32, E34… firmados con el certificado digital y enviados a la DGII. Requiere estar habilitado como emisor electrónico.",
  },
];

/**
 * Con qué serie se numera lo que se emite desde ahora. Se puede cambiar en cualquier momento: lo ya emitido conserva su
 * número y las notas de crédito siguen la serie del comprobante que modifican.
 */
export function SeriesCard({ company, canManage, onSaved }: { company: Company; canManage: boolean; onSaved: () => void }) {
  const { confirm, toast } = useDialogs();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function choose(next: NcfSeries) {
    if (next === company.ncfSeries || saving) return;
    const ok = await confirm({
      title: next === "B" ? "¿Facturar con NCF en papel?" : "¿Pasar a facturación electrónica?",
      message:
        next === "B"
          ? "Desde ahora las facturas, las compras y las ventas de la caja toman números B01, B02, B04… Necesitas secuencias de serie B vigentes. Lo ya emitido no cambia y puedes volver a la electrónica cuando quieras."
          : "Desde ahora se emiten e-CF (E31, E32…) firmados con tu certificado. Necesitas secuencias de e-NCF vigentes y estar habilitado como emisor. Lo emitido en papel no cambia.",
      confirmLabel: "Cambiar",
    });
    if (!ok) return;
    setSaving(true);
    setError(null);
    try {
      const c = company;
      const json = {
        rnc: c.rnc,
        legalName: c.legalName,
        tradeName: c.tradeName,
        address: c.address,
        province: c.province,
        municipality: c.municipality,
        economicActivity: c.economicActivity,
        email: c.email,
        phone: c.phone,
        environment: c.environment,
        ncfSeries: next,
      };
      await unwrap(await api.v1.company.$put({ json }));
      toast(next === "B" ? "Ahora se factura con NCF en papel" : "Ahora se factura con e-CF");
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-lg font-medium">Tipo de facturación</h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">Puedes cambiarlo en cualquier momento; lo ya emitido conserva su número.</p>
      </div>
      <fieldset disabled={!canManage || saving} className="grid gap-3 md:grid-cols-2">
        {OPTIONS.map((o) => (
          <label
            key={o.value}
            className={cx(
              "flex cursor-pointer gap-3 rounded-lg border p-3 text-sm transition-colors",
              company.ncfSeries === o.value
                ? "border-primary bg-primary/5"
                : "border-zinc-200 hover:border-zinc-300 dark:border-zinc-800 dark:hover:border-zinc-700",
            )}
          >
            <input
              type="radio"
              name="ncfSeries"
              className="mt-0.5"
              checked={company.ncfSeries === o.value}
              onChange={() => void choose(o.value)}
            />
            <span>
              <span className="block font-medium">{o.title}</span>
              <span className="block text-zinc-600 dark:text-zinc-400">{o.text}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <ErrorNote message={error} />
    </section>
  );
}
