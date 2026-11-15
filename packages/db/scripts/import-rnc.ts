/**
 * Carga el padrón público de contribuyentes de la DGII en la tabla `rnc_registry`.
 *
 *   pnpm --filter @facturacion/db import:rnc "C:\ruta\DGII_RNC.TXT"
 *
 * El archivo se descarga de dgii.gov.do («Consultas» → «Listado de RNC registrados», viene comprimido en un .zip): una
 * línea por contribuyente, campos separados por «|», en Windows-1252. Se usan el RNC/cédula (1.er campo), la razón
 * social (2.º), el nombre comercial (3.º) y el estado (el campo que diga ACTIVO, SUSPENDIDO, DADO DE BAJA…). Se puede
 * volver a correr cuando la DGII lo actualice: inserta lo nuevo y actualiza lo que cambió.
 */
import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { config } from "dotenv";
import pg from "pg";

config({ path: resolve(import.meta.dirname, "../../../.env"), quiet: true });

const STATUSES = ["ACTIVO", "SUSPENDIDO", "DADO DE BAJA", "CESE TEMPORAL", "ANULADO", "RECHAZADO", "INACTIVO"];
const BATCH = 5_000;

export type RncRow = { rnc: string; name: string; tradeName: string | null; status: string | null };

/** Una línea del archivo de la DGII → fila del padrón (null si no es un RNC/cédula válido). */
export function parseRncLine(line: string): RncRow | null {
  const cols = line.split("|").map((c) => c.trim());
  const rnc = (cols[0] ?? "").replace(/\D/g, "");
  if (!/^(\d{9}|\d{11})$/.test(rnc) || !cols[1]) return null;
  const status = cols.slice(3).find((c) => STATUSES.includes(c.toUpperCase())) ?? null;
  return { rnc, name: cols[1].replace(/\s+/g, " "), tradeName: cols[2] ? cols[2].replace(/\s+/g, " ") : null, status: status?.toUpperCase() ?? null };
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error("Indica la ruta del archivo DGII_RNC.TXT");
  const url = process.env.DATABASE_URL_MIGRATE;
  if (!url) throw new Error("Falta DATABASE_URL_MIGRATE en .env");
  const client = new pg.Client({ connectionString: url });
  await client.connect();

  const decoder = new TextDecoder("windows-1252");
  const lines = createInterface({ input: createReadStream(file).map((chunk: Buffer) => decoder.decode(chunk, { stream: true })) });
  let batch: RncRow[] = [];
  let total = 0;
  let skipped = 0;
  const flush = async () => {
    if (!batch.length) return;
    // Último gana si el archivo repite un RNC dentro del mismo lote (ON CONFLICT no admite dos filas iguales).
    const unique = [...new Map(batch.map((r) => [r.rnc, r])).values()];
    const values: string[] = [];
    const params: (string | null)[] = [];
    unique.forEach((r, i) => {
      values.push(`($${i * 4 + 1}, $${i * 4 + 2}, $${i * 4 + 3}, $${i * 4 + 4}, now())`);
      params.push(r.rnc, r.name, r.tradeName, r.status);
    });
    await client.query(
      `INSERT INTO "rnc_registry" ("rnc", "name", "tradeName", "status", "updatedAt") VALUES ${values.join(",")}
       ON CONFLICT ("rnc") DO UPDATE SET "name" = EXCLUDED."name", "tradeName" = EXCLUDED."tradeName", "status" = EXCLUDED."status", "updatedAt" = now()
       WHERE ("rnc_registry"."name", "rnc_registry"."tradeName", "rnc_registry"."status") IS DISTINCT FROM (EXCLUDED."name", EXCLUDED."tradeName", EXCLUDED."status")`,
      params,
    );
    total += unique.length;
    batch = [];
    if (total % 100_000 < BATCH) console.log(`… ${total.toLocaleString("es-DO")} contribuyentes`);
  };
  for await (const line of lines) {
    const row = parseRncLine(line);
    if (!row) {
      if (line.trim()) skipped++;
      continue;
    }
    batch.push(row);
    if (batch.length >= BATCH) await flush();
  }
  await flush();
  await client.end();
  console.log(`✔ Padrón cargado: ${total.toLocaleString("es-DO")} contribuyentes (${skipped} líneas omitidas)`);
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
