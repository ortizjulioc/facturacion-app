# Facturación (e-CF República Dominicana)

**Antes de hacer nada, lee [docs/PLAN.md](docs/PLAN.md), sección 0**: estado actual, cómo levantar el entorno, backlog, decisiones tomadas y trampas conocidas.

## Reglas del proyecto

- Responder en **español neutro** (tú; sin "vos", "acá", "che").
- **Despliegue** (desde 2026-12-12): se trabaja en `dev`; un push a `main` hace que Dokploy construya y redespliegue (Auto Deploy desde GitHub) ([docs/DESPLIEGUE.md](docs/DESPLIEGUE.md)). Nunca hagas push a `main` sin que el usuario lo pida. La primera instancia en producción solo usa la agenda (`INSTANCE_MODULES=citas`); la facturación electrónica se desplegará después.
- Commits solo cuando el usuario lo pida, con el formato `[Add] - "mensaje"`, `[Update]`, `[Fix]` o `[Delete]`.
- Stack: TypeScript, pnpm + Turborepo, Next 16 (`apps/web`), Hono + Better Auth (`apps/api`), Prisma 7 + Postgres con RLS (`packages/db`), lógica fiscal pura en `packages/core`.
- Dinero siempre en **centavos `bigint`**; en JSON viaja como texto decimal (`"19.99"`).
- Toda tabla de negocio lleva `organizationId` + RLS y una prueba en `packages/db/src/tenant.test.ts`. Las migraciones **no** se crean con `prisma migrate dev` (ver PLAN §0.3.1).
- Next 16 difiere de lo que sabes: lee `apps/web/AGENTS.md` y la documentación en `node_modules/next/dist/docs/` antes de tocar código de Next.
- Antes de dar algo por terminado: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.
