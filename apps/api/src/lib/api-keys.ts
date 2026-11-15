import { createHash, randomBytes } from "node:crypto";

/**
 * Llaves de la API de emisión: «fe_test_…» o «fe_live_…» (según el ambiente de la empresa al crearla) seguido de 32 bytes
 * aleatorios. Solo se muestra completa una vez; se guarda su SHA-256 y un prefijo para reconocerla.
 */
export function newApiKey(live: boolean): { key: string; hash: string; prefix: string } {
  const key = `fe_${live ? "live" : "test"}_${randomBytes(32).toString("base64url")}`;
  return { key, hash: hashApiKey(key), prefix: `${key.slice(0, 14)}…` };
}

export const hashApiKey = (key: string) => createHash("sha256").update(key).digest("hex");
