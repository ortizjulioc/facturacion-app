"use client";

import { useCallback, useState, type FormEvent } from "react";
import { Badge, Button, ErrorNote, Field, Input, Modal, PageHeader, tableStyles } from "@/components/ui";
import { useDialogs } from "@/components/dialogs";
import { usePanel } from "@/components/panel-context";
import { API_URL, api, errorMessage, unwrap } from "@/lib/api";
import { formatDateTime, money, STATUS_LABELS, statusTone } from "@/lib/format";
import { useQuery } from "@/lib/use-query";

/**
 * API de emisión: llaves para que el sistema de un cliente (ERP, tienda en línea…) emita e-CF por la API, el webhook
 * donde recibe las respuestas de la DGII y lo emitido por la API. La guía para el programador está en docs/API-ECF.md.
 */
export function ApiView() {
  // Lo que se puede cambiar aquí depende de un permiso (la API lo exige igual).
  const canManage = usePanel().can("api.administrar");
  const { confirm, prompt, toast } = useDialogs();
  const [error, setError] = useState<string | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [keys, hook, docs] = await Promise.all([
      unwrap(await api.v1.api.keys.$get()),
      unwrap(await api.v1.api.webhook.$get()),
      unwrap(await api.v1.api.documents.$get()),
    ]);
    return { keys: keys.data, hook: hook.data, docs: docs.data };
  }, []);
  const { data, error: loadError, reload } = useQuery(load);

  if (!canManage) return <ErrorNote message="Solo propietarios y administradores administran la API." />;

  async function createKey() {
    const name = await prompt({ title: "Nueva llave de la API", label: "Nombre (para reconocerla, p. ej. «ERP de la tienda»)", confirmLabel: "Crear llave" });
    if (!name?.trim()) return;
    setError(null);
    try {
      const res = await unwrap(await api.v1.api.keys.$post({ json: { name: name.trim() } }));
      setNewKey(res.data.key);
      reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function revoke(id: string, name: string) {
    const ok = await confirm({ title: `Revocar «${name}»`, message: "El sistema que la use dejará de poder emitir de inmediato. No se puede deshacer.", confirmLabel: "Revocar", danger: true });
    if (!ok) return;
    try {
      const res = await api.v1.api.keys[":id"].$delete({ param: { id } });
      if (!res.ok) throw new Error((await res.json()).error);
      toast("Llave revocada");
      reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function saveHook(e: FormEvent<HTMLFormElement>, rotateSecret = false) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    try {
      await unwrap(await api.v1.api.webhook.$put({ json: { url: String(f.get("url") ?? "").trim(), active: f.get("active") === "on", rotateSecret } }));
      toast(rotateSecret ? "Secreto renovado" : "Webhook guardado");
      reload();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <div className="space-y-8">
      <PageHeader
        title="API de emisión"
        description="Para que el sistema de otro programa (ERP, tienda en línea…) emita comprobantes electrónicos con tu empresa: arma, firma y envía a la DGII por esta plataforma."
        actions={<Button onClick={createKey}>Nueva llave</Button>}
      />
      <ErrorNote message={error ?? (loadError ? errorMessage(loadError) : null)} />

      <section className="space-y-2 text-sm">
        <h2 className="text-lg font-medium">Cómo se usa</h2>
        <p className="text-zinc-600 dark:text-zinc-400">
          Dirección: <span className="font-mono">{API_URL}/ecf-api/v1</span> · cabecera <span className="font-mono">Authorization: Bearer &lt;llave&gt;</span>.
          Se emite con <span className="font-mono">POST /documentos</span> enviando los campos del e-CF con los nombres de la DGII. La guía completa
          para el programador está en <span className="font-mono">docs/API-ECF.md</span>.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-medium">Llaves</h2>
        <div className={tableStyles.wrapper}>
          <table className={tableStyles.table}>
            <thead>
              <tr>
                <th className={tableStyles.th}>Nombre</th>
                <th className={tableStyles.th}>Llave</th>
                <th className={tableStyles.th}>Último uso</th>
                <th className={tableStyles.th}>Estado</th>
                <th className={tableStyles.th}></th>
              </tr>
            </thead>
            <tbody>
              {(data?.keys ?? []).map((k) => (
                <tr key={k.id}>
                  <td className={tableStyles.td}>{k.name}</td>
                  <td className={`${tableStyles.td} font-mono`}>{k.prefix}</td>
                  <td className={tableStyles.td}>{k.lastUsedAt ? formatDateTime(k.lastUsedAt) : "Nunca"}</td>
                  <td className={tableStyles.td}>{k.revokedAt ? <Badge tone="warning">Revocada</Badge> : <Badge tone="success">Activa</Badge>}</td>
                  <td className={`${tableStyles.td} text-right`}>
                    {!k.revokedAt && (
                      <Button variant="ghost" onClick={() => revoke(k.id, k.name)}>
                        Revocar
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {data && data.keys.length === 0 && <p className="px-4 py-6 text-center text-sm text-zinc-500">Aún no hay llaves. Crea una con «Nueva llave».</p>}
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-medium">Webhook (avisos de la DGII)</h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Cuando la DGII acepta o rechaza un comprobante emitido por la API, se envía un POST JSON a esta dirección, firmado con el secreto
          (cabecera <span className="font-mono">X-Firma: sha256=…</span>).
        </p>
        {data && (
          <form key={data.hook?.url ?? "nuevo"} onSubmit={(e) => saveHook(e)} className="grid gap-3 md:grid-cols-[1fr_auto]">
            <Field label="Dirección (https)">
              <Input name="url" type="url" required placeholder="https://mi-sistema.com/avisos-dgii" defaultValue={data.hook?.url ?? ""} />
            </Field>
            <label className="flex items-end gap-2 pb-2 text-sm">
              <input type="checkbox" name="active" defaultChecked={data.hook?.active ?? true} /> Activo
            </label>
            {data.hook && (
              <p className="text-sm md:col-span-2">
                Secreto: <span className="font-mono">{data.hook.secret}</span>
              </p>
            )}
            <div className="flex gap-2 md:col-span-2">
              <Button>Guardar webhook</Button>
              {data.hook && (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={(e) => {
                    const form = (e.currentTarget as HTMLButtonElement).form!;
                    void saveHook({ preventDefault() {}, currentTarget: form } as unknown as FormEvent<HTMLFormElement>, true);
                  }}
                >
                  Renovar secreto
                </Button>
              )}
            </div>
          </form>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-medium">Emitido por la API</h2>
        <div className={tableStyles.wrapper}>
          <table className={tableStyles.table}>
            <thead>
              <tr>
                <th className={tableStyles.th}>e-NCF</th>
                <th className={tableStyles.th}>Comprador</th>
                <th className={`${tableStyles.th} text-right`}>Total</th>
                <th className={tableStyles.th}>Estado</th>
                <th className={tableStyles.th}>Fecha</th>
              </tr>
            </thead>
            <tbody>
              {(data?.docs ?? []).map((d) => (
                <tr key={d.id}>
                  <td className={`${tableStyles.td} font-mono`}>{d.encf}</td>
                  <td className={tableStyles.td}>{d.buyerRnc ?? "—"}</td>
                  <td className={`${tableStyles.td} text-right tabular-nums`}>{money(d.total)}</td>
                  <td className={tableStyles.td}>
                    <Badge tone={statusTone(d.status)}>{STATUS_LABELS[d.status] ?? d.status}</Badge>
                    {d.error && <div className="text-xs text-amber-700 dark:text-amber-400">{d.error}</div>}
                  </td>
                  <td className={tableStyles.td}>{formatDateTime(d.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {data && data.docs.length === 0 && <p className="px-4 py-6 text-center text-sm text-zinc-500">Todavía no se ha emitido nada por la API.</p>}
        </div>
      </section>

      <Modal open={newKey !== null} onClose={() => setNewKey(null)} title="Llave creada">
        <p className="text-sm">Cópiala ahora: por seguridad no se vuelve a mostrar. Si la pierdes, revócala y crea otra.</p>
        <p className="break-all rounded-lg bg-zinc-100 p-3 font-mono text-sm dark:bg-zinc-900">{newKey}</p>
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => {
              void navigator.clipboard?.writeText(newKey ?? "");
              toast("Llave copiada");
            }}
          >
            Copiar
          </Button>
          <Button onClick={() => setNewKey(null)}>Listo</Button>
        </div>
      </Modal>
    </div>
  );
}
