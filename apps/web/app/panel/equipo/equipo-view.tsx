"use client";

import { useState, type FormEvent } from "react";
import { PERMISSIONS, PERMISSION_INFO, type Permission } from "@facturacion/core";
import { useDialogs } from "@/components/dialogs";
import { usePanel } from "@/components/panel-context";
import { PinForm } from "@/components/pin-form";
import {
  Badge,
  Button,
  Checkbox,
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
              Agrupan permisos para asignarlos a varios usuarios. El dueño y los administradores pueden todo.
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
              {roles.data?.map((r) => (
                <tr key={r.id}>
                  <td className={`${tableStyles.td} font-medium`}>{r.name}</td>
                  <td className={`${tableStyles.td} text-sm text-zinc-600 dark:text-zinc-400`}>
                    {r.permissions.length === 0
                      ? "Ninguno"
                      : r.permissions.map((p) => PERMISSION_INFO[p as Permission]?.label ?? p).join(" · ")}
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

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const form = new FormData(e.currentTarget);
    const name = String(form.get("name") ?? "").trim();
    const password = String(form.get("password") ?? "");
    const access = String(form.get("access") ?? "member");
    setSaving(true);
    try {
      if (user) {
        await expectOk(
          await api.v1.users[":userId"].$patch({
            param: { userId: user.userId },
            json: {
              ...(name !== user.name ? { name } : {}),
              ...(access !== accessValue(user) ? { access } : {}),
              ...(password ? { password } : {}),
            },
          }),
        );
        onDone("Usuario actualizado");
      } else {
        const email = String(form.get("email") ?? "").trim();
        await unwrap(await api.v1.users.$post({ json: { name, email, password, access } }));
        onDone("Usuario creado: ya puede entrar con su correo y contraseña");
      }
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  }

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
      <Field label="Acceso" hint="Administrador puede todo; un rol solo lo que ese rol permite.">
        <Select name="access" defaultValue={user ? accessValue(user) : (roles[0]?.id ?? "member")}>
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
          <option value="member">Cajero básico (sin rol)</option>
          {canGrantAdmin && <option value="admin">Administrador</option>}
        </Select>
      </Field>
      <ErrorNote message={error} />
      <div className="flex justify-end">
        <Button disabled={saving}>{saving ? "Guardando…" : user ? "Guardar cambios" : "Crear usuario"}</Button>
      </div>
    </form>
  );
}

function RoleForm({ role, onDone }: { role: Role | null; onDone: (message: string) => void }) {
  const { hasModule } = usePanel();
  const [selected, setSelected] = useState<Set<string>>(new Set(role?.permissions ?? []));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Solo se ofrecen los permisos de módulos encendidos (los de módulos apagados se conservan si el rol ya los tenía).
  const visible = PERMISSIONS.filter((p) => {
    const needs = PERMISSION_INFO[p].module;
    return !needs || hasModule(needs);
  });
  const groups = [...new Set(visible.map((p) => PERMISSION_INFO[p].group))];

  function toggle(p: Permission, on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(p);
      else next.delete(p);
      return next;
    });
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    const name = String(new FormData(e.currentTarget).get("name") ?? "").trim();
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
        <Input name="name" defaultValue={role?.name} required maxLength={60} placeholder="Ej.: Cajero, Supervisor" autoFocus />
      </Field>
      <div className="max-h-[50vh] space-y-4 overflow-y-auto pr-1">
        {groups.map((group) => (
          <fieldset key={group} className="space-y-2">
            <legend className="text-xs font-medium uppercase tracking-wide text-zinc-500">{group}</legend>
            {visible
              .filter((p) => PERMISSION_INFO[p].group === group)
              .map((p) => (
                <Checkbox
                  key={p}
                  label={PERMISSION_INFO[p].label}
                  checked={selected.has(p)}
                  onChange={(e) => toggle(p, e.target.checked)}
                />
              ))}
          </fieldset>
        ))}
      </div>
      <p className="text-xs text-zinc-500">
        Cualquier usuario puede ver facturas, productos y clientes, y abrir y cerrar sus propios turnos.
      </p>
      <ErrorNote message={error} />
      <div className="flex justify-end">
        <Button disabled={saving}>{saving ? "Guardando…" : role ? "Guardar rol" : "Crear rol"}</Button>
      </div>
    </form>
  );
}
