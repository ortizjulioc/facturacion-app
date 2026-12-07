export type BarDatum = { label: string; value: number; title: string };

/**
 * Gráfico de barras mínimo (sin dependencias). Las barras tienen `title` para ver el detalle
 * al pasar el cursor y la tabla de datos va siempre junto al gráfico, así que no es la única fuente.
 * `highlight` resalta la barra con esa etiqueta (por ejemplo, el día de hoy).
 */
export function BarChart({
  data,
  height = 140,
  highlight,
  tone = "page",
}: {
  data: BarDatum[];
  height?: number;
  highlight?: string;
  tone?: "page" | "ink";
}) {
  const max = Math.max(...data.map((d) => d.value), 0);
  if (data.length === 0 || max <= 0) {
    return (
      <p className={`py-8 text-center text-sm ${tone === "ink" ? "text-ink-400" : "text-zinc-500"}`}>
        Sin ventas en este período.
      </p>
    );
  }
  const labelEvery = Math.ceil(data.length / 10);
  const bar = tone === "ink" ? "bg-larimar-400/45" : "bg-primary/55";
  const barOn = tone === "ink" ? "bg-larimar-300" : "bg-primary";
  const label = tone === "ink" ? "text-ink-400" : "text-zinc-500";
  return (
    <div role="img" aria-label="Gráfico de ventas por período" className="flex items-end gap-1" style={{ height }}>
      {data.map((d, i) => (
        <div key={d.label} className="flex h-full min-w-0 flex-1 flex-col justify-end gap-1" title={d.title}>
          <div
            className={`w-full rounded-t-[3px] ${d.label === highlight ? barOn : bar}`}
            style={{ height: `${Math.max((d.value / max) * 100, d.value > 0 ? 2 : 0)}%` }}
          />
          <span className={`h-4 truncate text-center text-[10px] tabular-nums ${label}`}>
            {i % labelEvery === 0 || d.label === highlight ? d.label : ""}
          </span>
        </div>
      ))}
    </div>
  );
}
