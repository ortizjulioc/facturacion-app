import { Hono } from "hono";
import { MAX_SEND_ATTEMPTS, processDue } from "../lib/fiscal";
import { requirePermission } from "../middleware/tenant";
import type { AppEnv } from "../types";

/** La DGII exige enviar en 72 horas lo emitido sin conexión (contingencia); se avisa con 24 horas de margen. */
export const OVERDUE_AFTER_HOURS = 48;

/** Cola de envío a la DGII: resumen para el panel y procesamiento manual. */
export const fiscal = new Hono<AppEnv>()
  // Cuántos comprobantes hay en cada estado y los que necesitan atención: fallidos, rechazados y atrasados.
  .get("/queue", requirePermission("facturas.dgii"), async (c) => {
    const db = c.get("db");
    const overdueSince = new Date(Date.now() - OVERDUE_AFTER_HOURS * 3_600_000);
    const doc = { select: { encf: true, type: true, issuedAt: true } } as const;
    // Las compras (E41/E43) que emite la empresa también pasan por la cola.
    const purchase = { select: { ncf: true, kind: true, postedAt: true } } as const;
    const apiDocument = { select: { encf: true, type: true, createdAt: true } } as const;
    const target = (r: { documentId: string | null; purchaseId: string | null; document: { encf: string | null; type: string; issuedAt: Date | null } | null; purchase: { ncf: string | null; kind: string; postedAt: Date | null } | null; apiDocument: { encf: string; type: string; createdAt: Date } | null }) => ({
      documentId: r.documentId,
      purchaseId: r.purchaseId,
      encf: r.document?.encf ?? r.purchase?.ncf ?? r.apiDocument?.encf ?? null,
      type: r.document?.type ?? r.purchase?.kind ?? (r.apiDocument ? `E${r.apiDocument.type}` : ""),
      issuedAt: r.document?.issuedAt ?? r.purchase?.postedAt ?? r.apiDocument?.createdAt ?? null,
      viaApi: r.apiDocument !== null,
    });
    const [counts, failed, rejected, overdue] = await Promise.all([
      db.fiscalSubmission.groupBy({ by: ["state"], _count: { _all: true } }),
      db.fiscalSubmission.findMany({
        where: { state: "FAILED" },
        orderBy: { updatedAt: "desc" },
        take: 50,
        select: { documentId: true, purchaseId: true, lastError: true, attempts: true, updatedAt: true, document: doc, purchase, apiDocument },
      }),
      // Rechazados por la DGII: hay que sustituirlos por otro comprobante.
      db.fiscalSubmission.findMany({
        where: { state: "DONE", OR: [{ document: { status: "REJECTED" } }, { apiDocument: { status: "REJECTED" } }, { purchaseId: { not: null }, dgiiCode: 2 }] },
        orderBy: { finishedAt: "desc" },
        take: 50,
        select: { documentId: true, purchaseId: true, lastError: true, messages: true, sequenceUsed: true, finishedAt: true, document: doc, purchase, apiDocument },
      }),
      // Sin respuesta definitiva cerca del plazo de 72 horas, o muchos intentos sin poder enviar (DGII caída, sin red…).
      db.fiscalSubmission.findMany({
        where: {
          state: { in: ["PENDING", "SENT"] },
          OR: [{ document: { issuedAt: { lt: overdueSince } } }, { purchase: { postedAt: { lt: overdueSince } } }, { apiDocument: { createdAt: { lt: overdueSince } } }, { attempts: { gte: MAX_SEND_ATTEMPTS } }],
        },
        orderBy: { createdAt: "asc" },
        take: 50,
        select: { documentId: true, purchaseId: true, state: true, lastError: true, attempts: true, document: doc, purchase, apiDocument },
      }),
    ]);
    const byState = { PENDING: 0, SENT: 0, DONE: 0, FAILED: 0 };
    for (const row of counts) byState[row.state] = row._count._all;
    const messages = (m: unknown) => (Array.isArray(m) ? (m as { text?: string }[]).map((x) => x.text ?? "").filter(Boolean) : []);
    return c.json({
      data: {
        ...byState,
        failed: failed.map((f) => ({ ...target(f), error: f.lastError, attempts: f.attempts, at: f.updatedAt })),
        rejected: rejected.map((r) => ({
          ...target(r),
          messages: messages(r.messages).length ? messages(r.messages) : r.lastError ? [r.lastError] : [],
          sequenceUsed: r.sequenceUsed,
          at: r.finishedAt,
        })),
        overdue: overdue.map((o) => ({
          ...target(o),
          state: o.state,
          error: o.lastError,
          attempts: o.attempts,
        })),
      },
    });
  })
  // Procesa ahora lo que ya toca de esta empresa (el trabajador lo hace solo cada pocos segundos).
  .post("/process", requirePermission("facturas.dgii"), async (c) => {
    const deps = c.get("deps");
    const summary = await processDue(
      { env: deps.env, prisma: deps.prisma, logger: deps.logger, ...(deps.fiscalFetch ? { fetch: deps.fiscalFetch } : {}) },
      { organizationId: c.get("organizationId") },
    );
    return c.json({ data: summary });
  });
