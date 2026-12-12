"use client";

import { useMemo, useState, type FormEvent } from "react";
import {
  PERMISSIONS,
  PERMISSION_INFO,
  dependentsOf,
  memberPermissions,
  withRequirements,
  type Permission,
} from "@facturacion/core";
import { useDialogs } from "@/components/dialogs";
import { usePanel } from "@/components/panel-context";
import { PinForm } from "@/components/pin-form";
import {
  Badge,
  Button,
  EmptyState,
  ErrorNote,
  Field,
  Input,
  Modal,
  PageHeader,
  Select,
  tableStyles,
} from "@/components/ui";
import { api, errorMessage, expectOk, unwrap } from "@/lib/api";
import { useQuery } from "@/lib/use-query";
import { PermissionPicker, type PermissionMark } from "./permission-picker";

async function loadUsers() {
  return (await unwrap(await api.v1.users.$get())).data;
}
async function loadRoles() {
  return (await unwrap(await api.v1.roles.$get())).data;
}
type User = Awaited<ReturnType<typeof loadUsers>>[number];
type Role = Awaited<ReturnType<typeof loadRoles>>[number];

const hasRole = (role: string, name: string) => role.split(",").some((r) => r.trim() === name);

function accessLabel(u: User) {
  if (u.isSuperAdmin) return "Súper administrador";
  if (hasRole(u.role, "owner")) return "Dueño";
  if (hasRole(u.role, "admin")) return "Administrador";
  return u.staffRole?.name ?? "Cajero básico";
}
/** Valor del selector de acceso: "admin", el id del rol o "member" (cajero básico). */
const accessValue = (u: User) => (hasRole(u.role, "admin") ? "admin" : (u.staffRole?.id ?? "member"));

export function EquipoView() {
  const { canManage, hasModule } = usePanel();
  const { confirm, toast } = useDialogs();
  const users = useQuery(loadUsers);
  const roles = useQuery(loadRoles);
  const [editing, setEditing] = useState<User | "new" | null>(null);
  const [roleEditing, setRoleEditing] = useState<Role | "new" | null>(null);
  const [pinFor, setPinFor] = useState<User | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reloadAll = () => {
    users.reload();
    roles.reload();
  };

  async function removeUser(u: User) {
    const ok = await confirm({
      title: `Quitar a ${u.name}`,
      message: "Perderá el acceso de inmediato y se cerrarán sus sesiones. Sus comprobantes siguen a su nombre.",
      confirmLabel: "Quitar",
      danger: true,
    });
    if (!ok) return;
    setError(null);
    try {
      await expectOk(await api.v1.users[":userId"].$delete({ param: { userId: u.userId } }));
      toast("Usuario quitado");
      reloadAll();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function removeRole(r: Role) {
    const ok = await confirm({ title: `Borrar el rol «${r.name}»`, message: "Esta acción no se puede deshacer.", confirmLabel: "Borrar", danger: true });
    if (!ok) return;
    setError(null);
    try {
      await expectOk(await api.v1.roles[":id"].$delete({ param: { id: r.id } }));
      toast("Rol borrado");
      roles.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <>
      <PageHeader
        title="Usuarios y roles"
        description="Quién entra al sistema y qué puede hacer cada uno."
        actions={<Button onClick={() => setEditing("new")}>Nuevo usuario</Button>}
      />
      <ErrorNote message={users.error ?? roles.error ?? error} />

      <section className="space-y-3">
        <h2 className="text-lg font-medium">Usuarios</h2>
        <div className={tableStyles.wrapper}>
          <table className={tableStyles.table}>
            <thead>
              <tr>
                <th className={tableStyles.th}>Persona</th>
                <th className={tableStyles.th}>Acceso</th>
                {hasModule("caja") && <th className={tableStyles.th}>PIN de caja</th>}
                <th className={tableStyles.th} />
              </tr>
            </thead>
            <tbody>
              {users.data?.map((u) => {
                const fixed = u.isSuperAdmin || hasRole(u.role, "owner");
                const adminTarget = hasRole(u.role, "admin");
                // Lo mismo que exige la API: a un administrador solo lo toca otro administrador.
                const editable = !u.self && !fixed && (canManage || !adminTarget);
                return (
                  <tr key={u.userId}>
                    <td className={tableStyles.td}>
                      <span className="font-medium">{u.name}</span>
                      {u.self && (
                        <span className="ml-2">
                          <Badge>Tú</Badge>
                        </span>
                      )}
                      <div className="text-xs text-zinc-500">{u.email}</div>
                    </td>
                    <td className={tableStyles.td}>
                      <Badge tone={fixed || adminTarget ? "success" : "neutral"}>{accessLabel(u)}</Badge>
                      {!fixed && !adminTarget && <ExceptionsNote exceptions={u.exceptions} />}
                    </td>
                    {hasModule("caja") && (
                      <td className={tableStyles.td}>
                        <Badge tone={u.hasPin ? "success" : "neutral"}>{u.hasPin ? "Con PIN" : "Sin PIN"}</Badge>
                        <Button variant="ghost" onClick={() => setPinFor(u)}>
                          {u.hasPin ? "Cambiar" : "Definir"}
                        </Button>
                      </td>
                    )}
                    <td className={`${tableStyles.td} whitespace-nowrap text-right`}>
                      {editable && (
                        <>
                          <Button variant="ghost" onClick={() => setEditing(u)}>
                            Editar
                          </Button>
                          <Button variant="ghost" onClick={() => removeUser(u)}>
                            Quitar
                          </Button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!users.data && !users.error && <EmptyState>Cargando…</EmptyState>}
        </div>
      </section>

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-medium">Roles</h2>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Agrupan permisos por módulo para asignarlos a varios usuarios. A cada usuario se le pueden sumar o quitar
              permisos sobre su rol (excepciones) desde «Editar».
            </p>
          </div>
          <Button variant="secondary" onClick={() => setRoleEditing("new")}>
            Nuevo rol
          </Button>
        </div>
        <div className={tableStyles.wrapper}>
          <table className={tableStyles.table}>
            <thead>
              <tr>
                <th className={tableStyles.th}>Rol</th>
                <th className={tableStyles.th}>Permisos</th>
                <th className={tableStyles.th}>Usuarios</th>
                <th className={tableStyles.th} />
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className={`${tableStyles.td} font-medium`}>
                  Administrador <Badge>Fijo</Badge>
                </td>
                <td className={`${tableStyles.td} text-sm text-zinc-600 dark:text-zinc-400`}>
                  Todos los permisos de los módulos encendidos. El dueño y el súper administrador también los tienen.
                </td>
                <td className={tableStyles.td}>
                  {users.data?.filter((u) => hasRole(u.role, "admin") || hasRole(u.role, "owner")).length ?? "–"}
                </td>
                <td className={tableStyles.td} />
              </tr>
              {roles.data?.map((r) => (
                <tr key={r.id}>
                  <td className={`${tableStyles.td} font-medium`}>{r.name}</td>
                  <td className={`${tableStyles.td} text-sm text-zinc-600 dark:text-zinc-400`}>
                    {r.permissions.length === 0
                      ? "Ninguno"
                      : summarize(r.permissions)}
                  </td>
                  <td className={tableStyles.td}>{r.members}</td>
                  <td className={`${tableStyles.td} whitespace-nowrap text-right`}>
                    <Button variant="ghost" onClick={() => setRoleEditing(r)}>
                      Editar
                    </Button>
                    <Button variant="ghost" onClick={() => removeRole(r)}>
                      Borrar
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {roles.data?.length === 0 && <EmptyState>Todavía no hay roles. Sin rol, un usuario trabaja como cajero básico.</EmptyState>}
        </div>
      </section>

      <Modal open={editing !== null} onClose={() => setEditing(null)} title={editing === "new" ? "Nuevo usuario" : `Editar a ${editing?.name ?? ""}`}>
        {editing !== null && (
          <UserForm
            user={editing === "new" ? null : editing}
            roles={roles.data ?? []}
            canGrantAdmin={canManage}
            onDone={(message) => {
              setEditing(null);
              toast(message);
              reloadAll();
            }}
          />
        )}
      </Modal>

      <Modal open={roleEditing !== null} onClose={() => setRoleEditing(null)} title={roleEditing === "new" ? "Nuevo rol" : `Rol «${roleEditing?.name ?? ""}»`}>
        {roleEditing !== null && (
          <RoleForm
            role={roleEditing === "new" ? null : roleEditing}
            onDone={(message) => {
              setRoleEditing(null);
              toast(message);
              reloadAll();
            }}
          />
        )}
      </Modal>

      <Modal open={pinFor !== null} onClose={() => setPinFor(null)} title={`PIN de ${pinFor?.name ?? ""}`}>
        {pinFor && (
          <PinForm
            who={{ userId: pinFor.userId, self: pinFor.self }}
            onDone={() => {
              setPinFor(null);
              toast("PIN guardado");
              users.reload();
            }}
          />
        )}
      </Modal>
    </>
  );
}

/** Permisos de un rol en pocas palabras, por módulo: «Agenda: 4 · Clientes: 1» (incluye lo que traen consigo). */
function summarize(permissions: string[]) {
  const byGroup = new Map<string, number>();
  for (const p of withRequirements(permissions)) {
    const group = PERMISSION_INFO[p].group;
    byGroup.set(group, (byGroup.get(group) ?? 0) + 1);
  }
  return [...byGroup].map(([group, n]) => `${group}: ${n}`).join(" · ");
}

/** «+1 −2 excepciones», con el detalle al pasar el ratón. */
function ExceptionsNote({ exceptions }: { exceptions: { granted: string[]; revoked: string[] } }) {
  const { granted, revoked } = exceptions;
  const total = granted.length + revoked.length;
  if (total === 0) return null;
  const label = (p: string) => PERMISSION_INFO[p as Permission]?.label ?? p;
  return (
    <span
      className="ml-2 text-xs text-zinc-600 dark:text-zinc-400"
      title={[...granted.map((p) => `+ ${label(p)}`), ...revoked.map((p) => `− ${label(p)}`)].join("\n")}
    >
      {[granted.length > 0 && `+${granted.length}`, revoked.length > 0 && `−${revoked.length}`].filter(Boolean).join(" ")}{" "}
      {total === 1 ? "excepción" : "excepciones"}
    </span>
  );
}

/** Deja las excepciones limpias: sin repetir lo que ya da el rol ni guardar lo que no tiene efecto. */
function normalize(base: readonly string[] | null, granted: Permission[], revoked: Permission[]) {
  const fromRole = new Set(memberPermissions(base));
  const effective = new Set(memberPermissions(base, { granted, revoked }));
  const keepGranted = granted.filter((p) => !fromRole.has(p) && (effective.has(p) || revoked.includes(p)));
  const reachable = new Set(withRequirements([...memberPermissions(base), ...keepGranted]));
  return {
    granted: PERMISSIONS.filter((p) => keepGranted.includes(p) && !revoked.includes(p)),
    revoked: PERMISSIONS.filter((p) => revoked.includes(p) && reachable.has(p)),
  };
}

function UserForm({
  user,
  roles,
  canGrantAdmin,
  onDone,
}: {
  user: User | null;
  roles: Role[];
  canGrantAdmin: boolean;
  onDone: (message: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [access, setAccess] = useState(user ? accessValue(user) : (roles[0]?.id ?? "member"));
  const [granted, setGranted] = useState<Permission[]>((user?.exceptions.granted ?? []) as Permission[]);
  const [revoked, setRevoked] = useState<Permission[]>((user?.exceptions.revoked ?? []) as Permission[]);
  const [showPicker, setShowPicker] = useState(granted.length + revoked.length > 0);

  const isAdminAccess = access === "admin";
  /** Permisos del rol elegido; `null` = cajero básico (sin rol). */
  const base = useMemo(
    () => (access === "member" ? null : (roles.find((r) => r.id === access)?.permissions ?? [])),
    [access, roles],
  );
  const effective = useMemo(() => new Set(memberPermissions(base, { granted, revoked })), [base, granted, revoked]);
  const marks = useMemo(() => {
    const m = new Map<Permission, PermissionMark>();
    for (const p of granted) m.set(p, "extra");
    for (const p of revoked) m.set(p, "quitado");
    return m;
  }, [granted, revoked]);

  function apply(nextGranted: Permission[], nextRevoked: Permission[]) {
    const clean = normalize(base, nextGranted, nextRevoked);
    setGranted(clean.granted);
    setRevoked(clean.revoked);
  }

  /** Marcar da el permiso (y deshace lo quitado de lo que necesita); desmarcar lo quita, y cae lo que dependía de él. */
  function change(items: Permission[], on: boolean) {
    if (on) {
      const needs = new Set<Permission>(withRequirements(items));
      apply(
        [...granted, ...items],
        revoked.filter((r) => !needs.has(r)),
      );
    } else {
      apply(
        granted.filter((g) => !items.includes(g)),
        [...revoked, ...items],
      );
    }
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const form = new FormData(e.currentTarget);
    const name = String(form.get("name") ?? "").trim();
    const password = String(form.get("password") ?? "");
    // A un administrador no se le mandan excepciones (la API las borra al darle ese acceso).
    const exceptions = isAdminAccess ? undefined : { granted, revoked };
    setSaving(true);
    try {
      if (user) {
        const exceptionsChanged = JSON.stringify(user.exceptions) !== JSON.stringify({ granted, revoked });
        await expectOk(
          await api.v1.users[":userId"].$patch({
            param: { userId: user.userId },
            json: {
              ...(name !== user.name ? { name } : {}),
              ...(access !== accessValue(user) ? { access } : {}),
              ...(exceptions && exceptionsChanged ? { exceptions } : {}),
              ...(password ? { password } : {}),
            },
          }),
        );
        onDone("Usuario actualizado");
      } else {
        const email = String(form.get("email") ?? "").trim();
        await unwrap(await api.v1.users.$post({ json: { name, email, password, access, ...(exceptions ? { exceptions } : {}) } }));
        onDone("Usuario creado: ya puede entrar con su correo y contraseña");
      }
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  }

  const count = granted.length + revoked.length;
  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <Field label="Nombre">
        <Input name="name" defaultValue={user?.name} required maxLength={120} autoFocus />
      </Field>
      {!user && (
        <Field label="Correo" hint="Con este correo entra al sistema.">
          <Input name="email" type="email" required autoComplete="off" />
        </Field>
      )}
      <Field
        label={user ? "Nueva contraseña (opcional)" : "Contraseña"}
        hint={user ? "Déjala vacía para no cambiarla. Al cambiarla se cierran sus sesiones." : "Mínimo 10 caracteres. Compártela con la persona."}
      >
        <Input name="password" type="password" minLength={10} required={!user} autoComplete="new-password" />
      </Field>
      <Field label="Rol" hint="Administrador puede todo; con un rol, lo que ese rol permite más sus excepciones.">
        <Select name="access" value={access} onChange={(e) => setAccess(e.target.value)}>
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
          <option value="member">Cajero básico (sin rol)</option>
          {canGrantAdmin && <option value="admin">Administrador</option>}
        </Select>
      </Field>

      {!isAdminAccess && (
        <section className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-medium">Excepciones</h3>
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                {count === 0
                  ? "Trabaja exactamente con los permisos de su rol."
                  : `${granted.length} extra y ${revoked.length} quitado(s) sobre su rol.`}
              </p>
            </div>
            <div className="flex gap-1">
              {count > 0 && (
                <Button type="button" variant="ghost" onClick={() => apply([], [])}>
                  Quitar excepciones
                </Button>
              )}
              <Button type="button" variant="secondary" onClick={() => setShowPicker((v) => !v)} aria-expanded={showPicker}>
                {showPicker ? "Ocultar permisos" : "Ajustar permisos"}
              </Button>
            </div>
          </div>
          {showPicker && (
            <>
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                Marcado = lo puede hacer. Marca lo que quieras darle además de su rol o desmarca lo que no debe hacer.
              </p>
              <PermissionPicker checked={effective} onToggle={(p, on) => change([p], on)} onToggleGroup={change} marks={marks} />
            </>
          )}
        </section>
      )}

      <ErrorNote message={error} />
      <div className="flex justify-end">
        <Button disabled={saving}>{saving ? "Guardando…" : user ? "Guardar cambios" : "Crear usuario"}</Button>
      </div>
    </form>
  );
}

function RoleForm({ role, onDone }: { role: Role | null; onDone: (message: string) => void }) {
  // Lo marcado ya incluye lo que cada permiso trae consigo.
  const [selected, setSelected] = useState<Set<Permission>>(() => new Set(withRequirements(role?.permissions ?? [])));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  /** Agregar suma lo que cada permiso trae consigo; quitar quita también lo que lo necesitaba. */
  function change(items: Permission[], on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) {
        for (const p of withRequirements(items)) next.add(p);
      } else {
        for (const p of items) {
          next.delete(p);
          for (const d of dependentsOf(p)) next.delete(d);
        }
      }
      return next;
    });
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    const name = String(new FormData(e.currentTarget).get("name") ?? "").trim();
    // Los permisos de módulos apagados que el rol ya tenía se conservan (no se muestran, pero siguen marcados).
    const permissions = PERMISSIONS.filter((p) => selected.has(p));
    try {
      if (role) {
        await expectOk(await api.v1.roles[":id"].$put({ param: { id: role.id }, json: { name, permissions } }));
        onDone("Rol actualizado");
      } else {
        await unwrap(await api.v1.roles.$post({ json: { name, permissions } }));
        onDone("Rol creado");
      }
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <Field label="Nombre del rol">
        <Input name="name" defaultValue={role?.name} required maxLength={60} placeholder="Ej.: Cajero, Administrador de agenda" autoFocus />
      </Field>
      <PermissionPicker checked={selected} onToggle={(p, on) => change([p], on)} onToggleGroup={change} />
      <p className="text-xs text-zinc-500">
        Cada módulo tiene un permiso para verlo y otros para trabajar en él; al marcar uno se marca solo lo que necesita.
      </p>
      <ErrorNote message={error} />
      <div className="flex justify-end">
        <Button disabled={saving}>{saving ? "Guardando…" : role ? "Guardar rol" : "Crear rol"}</Button>
      </div>
    </form>
  );
}
