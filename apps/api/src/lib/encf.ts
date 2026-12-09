import { HTTPException } from "hono/http-exception";
import { formatNcf, typeCode, type AnyEcfType, type NcfSeries } from "@facturacion/core";
import type { TenantTx } from "../types";

/** Serie con la que la empresa numera ahora (E = e-CF; B = NCF en papel). Sin datos fiscales, E. */
export async function currentSeries(tx: TenantTx): Promise<NcfSeries> {
  const profile = await tx.companyProfile.findFirst({ select: { ncfSeries: true } });
  return profile?.ncfSeries ?? "E";
}

/**
 * Toma el siguiente número de una secuencia vigente y devuelve el número completo: e-NCF (E310000000001) o, en la
 * serie B, el NCF en papel equivalente (B0100000001). Sin `series`, usa la serie con la que la empresa numera ahora.
 *
 * Es atómico: el `UPDATE … WHERE id = (SELECT … FOR UPDATE)` bloquea la fila del rango, así que
 * dos cajas emitiendo a la vez nunca obtienen el mismo número. Si la transacción que lo llama
 * falla, el avance de la secuencia se revierte con ella (no se "queman" números).
 *
 * Prioridad: rango propio de la caja → rango general de la empresa; el que vence primero.
 */
export async function allocateEncf(
  tx: TenantTx,
  type: AnyEcfType,
  terminalId: string | null,
  series?: NcfSeries,
): Promise<string> {
  const s = series ?? (await currentSeries(tx));
  const rows = await tx.$queryRaw<{ n: bigint }[]>`
    UPDATE "sequence"
    SET "nextNumber" = "nextNumber" + 1, "updatedAt" = now()
    WHERE "id" = (
      SELECT "id" FROM "sequence"
      WHERE "ecfType" = ${type}::"EcfType"
        AND "series" = ${s}::"NcfSeries"
        AND "active"
        AND NOT "offline"
        AND "nextNumber" <= "toNumber"
        AND "expiresAt" >= (now() AT TIME ZONE 'America/Santo_Domingo')::date
        AND ("terminalId" IS NULL OR "terminalId" = ${terminalId}::uuid)
      ORDER BY ("terminalId" IS NULL), "expiresAt", "fromNumber"
      LIMIT 1
      FOR UPDATE
    )
    RETURNING "nextNumber" - 1 AS n
  `;

  const row = rows[0];
  if (!row) {
    const code = typeCode(type, s);
    throw new HTTPException(422, {
      message:
        s === "B"
          ? `No hay una secuencia vigente de NCF en papel con números disponibles para ${code}. Registra el rango que te autorizó la DGII o cambia a facturación electrónica.`
          : `No hay una secuencia vigente con números disponibles para ${type}. Registra un rango autorizado por la DGII.`,
    });
  }
  return formatNcf(s, type, BigInt(row.n));
}
