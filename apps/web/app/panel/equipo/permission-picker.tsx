"use client";

import {
  PERMISSIONS,
  PERMISSION_GROUPS,
  PERMISSION_INFO,
  type Permission,
} from "@facturacion/core";
import { Badge } from "@/components/ui";
import { usePanel } from "@/components/panel-context";

/** Marca junto a un permiso: «extra» (se le suma al usuario) o «quitado» (se le quita sobre su rol). */
export type PermissionMark = "extra" | "quitado";

const labelOf = (p: Permission) => PERMISSION_INFO[p].label;

/**
 * Lista de permisos agrupada por módulo, con una casilla por permiso y otra para todo el módulo. Solo muestra los de
 * módulos encendidos. Bajo cada permiso dice qué otros trae consigo, para que se entienda por qué se marcan solos.
 */
export function PermissionPicker({
  checked,
  onToggle,
  onToggleGroup,
  marks,
}: {
  checked: ReadonlySet<Permission>;
  onToggle: (permission: Permission, on: boolean) => void;
  onToggleGroup: (permissions: Permission[], on: boolean) => void;
  marks?: ReadonlyMap<Permission, PermissionMark>;
}) {
  const { hasModule } = usePanel();
  const visible = PERMISSIONS.filter((p) => {
    const needs = PERMISSION_INFO[p].module;
    return !needs || hasModule(needs);
  });

  return (
    <div className="max-h-[52vh] space-y-3 overflow-y-auto pr-1">
      {PERMISSION_GROUPS.map((group) => {
        const items = visible.filter((p) => PERMISSION_INFO[p].group === group);
        if (items.length === 0) return null;
        const on = items.filter((p) => checked.has(p)).length;
        return (
          <fieldset
            key={group}
            className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800"
          >
            <legend className="px-1">
              <label className="flex items-center gap-2 text-xs font-semibold tracking-wide text-zinc-600 uppercase dark:text-zinc-400">
                <input
                  type="checkbox"
                  className="size-4 rounded border-zinc-300"
                  checked={on === items.length}
                  ref={(el) => {
                    if (el) el.indeterminate = on > 0 && on < items.length;
                  }}
                  onChange={(e) => onToggleGroup(items, e.target.checked)}
                  aria-label={`Todo ${group}`}
                />
                {group}
                <span className="font-normal normal-case">
                  ({on}/{items.length})
                </span>
              </label>
            </legend>
            <ul className="space-y-1.5">
              {items.map((p) => {
                const mark = marks?.get(p);
                const requires = (PERMISSION_INFO[p].requires ?? []).filter((r) =>
                  visible.includes(r),
                );
                return (
                  <li key={p}>
                    <label className="flex items-start gap-2.5 text-sm">
                      <input
                        type="checkbox"
                        className="mt-0.5 size-4 shrink-0 rounded border-zinc-300"
                        checked={checked.has(p)}
                        onChange={(e) => onToggle(p, e.target.checked)}
                      />
                      <span className="min-w-0">
                        <span
                          className={
                            mark === "quitado" ? "text-zinc-500 line-through" : undefined
                          }
                        >
                          {labelOf(p)}
                        </span>
                        {mark && (
                          <span className="ml-2 align-middle">
                            <Badge tone={mark === "extra" ? "info" : "danger"}>
                              {mark === "extra" ? "Extra" : "Quitado"}
                            </Badge>
                          </span>
                        )}
                        {requires.length > 0 && (
                          <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                            Incluye: {requires.map(labelOf).join(" · ")}
                          </span>
                        )}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </fieldset>
        );
      })}
    </div>
  );
}
