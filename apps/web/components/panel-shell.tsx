"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  Blocks,
  Boxes,
  CalendarDays,
  ChartColumn,
  Inbox,
  KeyRound,
  Landmark,
  LayoutDashboard,
  LogOut,
  Menu,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  ReceiptText,
  ShieldCheck,
  ShoppingCart,
  Store,
  Truck,
  Users,
  UtensilsCrossed,
  Wallet,
  Webhook,
  X,
  type LucideIcon,
} from "lucide-react";
import type { ModuleKey, Permission } from "@facturacion/core";
import { BrandMark } from "@/components/brand";
import { DialogProvider, useDialogs } from "@/components/dialogs";
import { PanelContext, usePanel, type PanelContextValue } from "@/components/panel-context";
import { PinForm } from "@/components/pin-form";
import { ThemeSwitch } from "@/components/theme-switch";
import { Modal } from "@/components/ui";
import { api, authClient, unwrap } from "@/lib/api";
import { useQuery } from "@/lib/use-query";

type NavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Hace falta alguno de estos permisos (sin la lista, cualquiera lo ve). */
  perms?: Permission[];
  /** Solo si el módulo está encendido. */
  module?: ModuleKey;
  superAdmin?: boolean;
};

type NavGroup = { label: string; items: NavItem[] };

const GROUPS: NavGroup[] = [
  {
    label: "Ventas",
    items: [
      { href: "/panel", label: "Resumen", icon: LayoutDashboard },
      { href: "/panel/facturas", label: "Facturas", icon: ReceiptText, perms: ["facturas.ver"] },
      {
        href: "/panel/agenda",
        label: "Agenda",
        icon: CalendarDays,
        module: "citas",
        perms: ["citas.ver"],
      },
      { href: "/panel/turnos", label: "Turnos de caja", icon: Wallet, module: "caja", perms: ["caja.usar"] },
      {
        href: "/panel/restaurante",
        label: "Restaurante",
        icon: UtensilsCrossed,
        module: "restaurante",
        perms: ["restaurante.usar", "restaurante.administrar"],
      },
      { href: "/panel/reportes", label: "Reportes", icon: ChartColumn, perms: ["reportes.ver"] },
    ],
  },
  {
    label: "Catálogo",
    items: [
      { href: "/panel/productos", label: "Productos", icon: Package, perms: ["productos.ver"] },
      { href: "/panel/inventario", label: "Inventario", icon: Boxes, module: "inventario", perms: ["inventario.ver"] },
      { href: "/panel/clientes", label: "Clientes", icon: Users, perms: ["clientes.ver"] },
    ],
  },
  {
    label: "Compras",
    items: [
      { href: "/panel/compras", label: "Compras", icon: ShoppingCart, module: "compras", perms: ["compras.gestionar"] },
      { href: "/panel/recibidos", label: "e-CF recibidos", icon: Inbox, module: "compras", perms: ["compras.gestionar"] },
      { href: "/panel/proveedores", label: "Proveedores", icon: Truck, module: "compras", perms: ["compras.gestionar"] },
    ],
  },
  {
    label: "Configuración",
    items: [
      { href: "/panel/sucursales", label: "Sucursales y cajas", icon: Store, perms: ["sucursales.administrar"] },
      { href: "/panel/fiscal", label: "Configuración fiscal", icon: Landmark, perms: ["fiscal.configurar"] },
      { href: "/panel/api", label: "API de emisión", icon: Webhook, module: "api", perms: ["api.administrar"] },
      { href: "/panel/equipo", label: "Usuarios y roles", icon: ShieldCheck, perms: ["usuarios.administrar"] },
      { href: "/panel/modulos", label: "Módulos", icon: Blocks, superAdmin: true },
    ],
  },
];

const NAV = GROUPS.flatMap((g) => g.items);

// Sidebar plegado: se guarda en localStorage (y en memoria si no hay almacenamiento).
const COLLAPSED_KEY = "sidebar-collapsed";
const collapsedListeners = new Set<() => void>();
let collapsedFallback = false;

function readCollapsed() {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return collapsedFallback;
  }
}

function writeCollapsed(value: boolean) {
  collapsedFallback = value;
  try {
    localStorage.setItem(COLLAPSED_KEY, value ? "1" : "0");
  } catch {
    // Sin almacenamiento: se recuerda solo en esta visita.
  }
  collapsedListeners.forEach((fn) => fn());
}

function subscribeCollapsed(fn: () => void) {
  collapsedListeners.add(fn);
  return () => collapsedListeners.delete(fn);
}

async function loadAccess() {
  return (await unwrap(await api.v1.me.$get())).access;
}

export function PanelShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const { data: session, isPending } = authClient.useSession();
  const { data: org } = authClient.useActiveOrganization();
  // Se vuelve a pedir al cambiar de empresa activa.
  const fetchAccess = useCallback(() => loadAccess(), [org?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const access = useQuery(fetchAccess);

  useEffect(() => {
    if (!isPending && !session) router.replace("/login");
  }, [isPending, session, router]);

  const value = useMemo<PanelContextValue | null>(() => {
    const a = access.data;
    if (!a) return null;
    const permissions = new Set<string>(a.permissions);
    return {
      organizationName: org?.name ?? "",
      canManage: a.isSuperAdmin || a.role.split(",").some((r) => ["owner", "admin"].includes(r.trim())),
      isSuperAdmin: a.isSuperAdmin,
      can: (...wanted) => wanted.some((p) => permissions.has(p)),
      hasModule: (m) => a.modules.includes(m),
      reloadAccess: access.reload,
    };
  }, [access.data, access.reload, org?.name]);

  if (isPending || !session || !value) {
    const message =
      isPending || !session || access.loading ? null : (access.error ?? "No tienes acceso a ninguna empresa.");
    return <ShellPlaceholder message={message} />;
  }

  const a = access.data;
  const roles = a?.role.split(",").map((r) => r.trim()) ?? [];
  const roleLabel = a?.isSuperAdmin
    ? "Súper admin"
    : roles.includes("owner")
      ? "Dueño"
      : roles.includes("admin")
        ? "Administrador"
        : (a?.staffRole?.name ?? "Cajero básico");

  return (
    <PanelContext.Provider value={value}>
      <DialogProvider>
        <Shell user={{ name: session.user.name, email: session.user.email, role: roleLabel }} orgName={org?.name}>
          {children}
        </Shell>
      </DialogProvider>
    </PanelContext.Provider>
  );
}

/** Mientras carga la sesión: el sidebar vacío ya en su sitio, para que nada salte al aparecer. */
function ShellPlaceholder({ message }: { message: string | null }) {
  return (
    <div className="flex min-h-screen">
      <div className="no-print hidden w-[17rem] shrink-0 bg-ink-950 md:block" />
      <div className="flex flex-1 items-center justify-center p-8">
        {message ? (
          <p className="text-sm text-zinc-600 dark:text-zinc-400">{message}</p>
        ) : (
          <p className="flex items-center gap-3 text-sm text-zinc-500" role="status">
            <span className="size-4 animate-spin rounded-full border-2 border-zinc-300 border-t-primary" aria-hidden />
            Cargando…
          </p>
        )}
      </div>
    </div>
  );
}

function allowed(item: NavItem, p: PanelContextValue) {
  if (item.superAdmin && !p.isSuperAdmin) return false;
  if (item.module && !p.hasModule(item.module)) return false;
  return !item.perms || p.can(...item.perms);
}

function isActive(item: NavItem, pathname: string) {
  return item.href === "/panel" ? pathname === "/panel" : pathname.startsWith(item.href);
}

type ShellUser = { name: string; email: string; role: string };

function Shell({ user, orgName, children }: { user: ShellUser; orgName?: string; children: ReactNode }) {
  const pathname = usePathname();
  const { toast } = useDialogs();
  const [pinOpen, setPinOpen] = useState(false);
  const collapsed = useSyncExternalStore(subscribeCollapsed, readCollapsed, () => false);
  const drawer = useRef<HTMLDialogElement>(null);
  const panel = usePanel();
  // La sección más específica que corresponde a la ruta actual (para bloquear las que no le tocan).
  const current = [...NAV].sort((a, b) => b.href.length - a.href.length).find((item) => isActive(item, pathname));
  const blocked = current !== undefined && !allowed(current, panel);

  function toggleCollapsed() {
    writeCollapsed(!collapsed);
  }

  const sidebarProps = {
    user,
    orgName,
    pathname,
    onPin: () => setPinOpen(true),
  };

  return (
    <div className="min-h-screen">
      <a
        href="#contenido"
        className="no-print sr-only z-50 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Saltar al contenido
      </a>

      {/* Escritorio: sidebar fijo, plegable a solo iconos. */}
      <aside
        className={`no-print fixed inset-y-0 left-0 z-30 hidden flex-col border-r border-ink-900 bg-ink-950 text-ink-200 transition-[width] duration-200 ease-out motion-reduce:transition-none md:flex ${
          collapsed ? "w-[4.5rem]" : "w-[17rem]"
        }`}
      >
        <SidebarContent {...sidebarProps} collapsed={collapsed} onToggleCollapsed={toggleCollapsed} />
      </aside>

      {/* Móvil: barra superior y cajón lateral. */}
      <header className="no-print sticky top-0 z-30 flex items-center gap-3 border-b border-ink-800 bg-ink-950/95 px-3 py-2.5 text-ink-200 backdrop-blur md:hidden">
        <button
          type="button"
          onClick={() => drawer.current?.showModal()}
          aria-label="Abrir menú"
          className="rounded-lg p-2 hover:bg-ink-800 hover:text-white"
        >
          <Menu className="size-5" aria-hidden />
        </button>
        <BrandMark className="size-7" />
        <p className="min-w-0 flex-1 truncate font-display text-[15px] font-semibold text-white">{orgName ?? "Facturación"}</p>
        <ThemeSwitch tone="ink" />
      </header>
      <dialog
        ref={drawer}
        aria-label="Menú"
        onClick={(e) => e.target === drawer.current && drawer.current.close()}
        className="no-print m-0 h-dvh max-h-none w-[17rem] max-w-[85vw] border-0 border-r border-ink-800 bg-ink-950 p-0 text-ink-200 backdrop:bg-ink-950/60 backdrop:backdrop-blur-[2px] open:flex open:flex-col md:hidden"
      >
        <button
          type="button"
          onClick={() => drawer.current?.close()}
          aria-label="Cerrar menú"
          className="absolute top-4 right-3 z-10 rounded-lg p-1.5 text-ink-400 hover:bg-ink-800 hover:text-white"
        >
          <X className="size-5" aria-hidden />
        </button>
        <SidebarContent {...sidebarProps} collapsed={false} onNavigate={() => drawer.current?.close()} />
      </dialog>

      <main
        id="contenido"
        className={`transition-[padding] duration-200 ease-out motion-reduce:transition-none print:pl-0 ${
          collapsed ? "md:pl-[4.5rem]" : "md:pl-[17rem]"
        }`}
      >
        <div className="mx-auto w-full max-w-6xl space-y-6 px-4 py-6 sm:px-6 md:px-10 md:py-10 print:max-w-none print:p-0">
          {blocked ? <NoAccess /> : children}
        </div>
      </main>

      <Modal open={pinOpen} onClose={() => setPinOpen(false)} title="Mi PIN de caja">
        {pinOpen && (
          <PinForm
            who={{ userId: "", self: true }}
            onDone={() => {
              setPinOpen(false);
              toast("PIN guardado");
            }}
          />
        )}
      </Modal>
    </div>
  );
}

function NoAccess() {
  return (
    <div className="mx-auto mt-10 max-w-md rounded-2xl border border-zinc-200 bg-surface p-8 text-center shadow-card dark:border-zinc-800">
      <span className="mx-auto flex size-12 items-center justify-center rounded-full bg-primary-soft text-primary-soft-foreground">
        <ShieldCheck className="size-6" aria-hidden />
      </span>
      <h1 className="mt-4 text-xl font-semibold">No tienes acceso a esta sección</h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
        Si la necesitas para tu trabajo, pídesela al administrador de tu empresa.
      </p>
      <Link
        href="/panel"
        className="mt-5 inline-flex rounded-lg px-3 py-2 text-sm font-medium text-primary hover:bg-primary-soft"
      >
        Ir al resumen
      </Link>
    </div>
  );
}

function initials(name: string, email: string) {
  const parts = (name || email).trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : (parts[0] ?? "?").slice(0, 2);
  return letters.toUpperCase();
}

function SidebarContent({
  user,
  orgName,
  pathname,
  collapsed,
  onPin,
  onToggleCollapsed,
  onNavigate,
}: {
  user: ShellUser;
  orgName?: string;
  pathname: string;
  collapsed: boolean;
  onPin: () => void;
  onToggleCollapsed?: () => void;
  onNavigate?: () => void;
}) {
  const router = useRouter();
  const panel = usePanel();
  const groups = GROUPS.map((g) => ({ ...g, items: g.items.filter((item) => allowed(item, panel)) })).filter(
    (g) => g.items.length > 0,
  );

  async function signOut() {
    await authClient.signOut();
    router.push("/login");
  }

  const iconButton =
    "flex size-9 shrink-0 items-center justify-center rounded-lg text-ink-400 transition-colors hover:bg-ink-800 hover:text-white";
  const collapseButton = onToggleCollapsed && (
    <button
      type="button"
      onClick={onToggleCollapsed}
      aria-expanded={!collapsed}
      aria-label={collapsed ? "Expandir menú" : "Contraer menú"}
      title={collapsed ? "Expandir menú" : "Contraer menú"}
      className={iconButton}
    >
      {collapsed ? (
        <PanelLeftOpen className="size-[18px]" aria-hidden />
      ) : (
        <PanelLeftClose className="size-[18px]" aria-hidden />
      )}
    </button>
  );

  return (
    <>
      {/* Empresa */}
      <div className={`flex items-center gap-3 pt-5 pb-3 ${collapsed ? "flex-col px-2" : onToggleCollapsed ? "pr-3 pl-5" : "pr-12 pl-5"}`}>
        <BrandMark className="size-9 shrink-0" />
        {!collapsed && (
          <div className="min-w-0 flex-1">
            <p className="truncate font-display text-[15px] leading-tight font-semibold text-white" title={orgName}>
              {orgName ?? "—"}
            </p>
            <p className="text-xs text-ink-400">Facturación electrónica</p>
          </div>
        )}
        {collapseButton}
      </div>

      {/* Secciones */}
      <nav aria-label="Secciones del panel" className="flex-1 overflow-y-auto px-3 pt-1 pb-4 [scrollbar-color:var(--color-ink-700)_transparent] [scrollbar-width:thin]">
        {groups.map((group, i) => (
          <div key={group.label} className={i === 0 ? "" : "mt-4"}>
            {collapsed ? (
              i > 0 && <hr className="mx-3 mb-3 border-ink-800" />
            ) : (
              <p className="mb-1.5 px-3 text-xs font-medium text-ink-400/80">{group.label}</p>
            )}
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const active = isActive(item, pathname);
                const Icon = item.icon;
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      onClick={onNavigate}
                      aria-current={active ? "page" : undefined}
                      title={collapsed ? item.label : undefined}
                      className={`group relative flex items-center gap-3 rounded-lg py-[7px] text-sm transition-colors ${
                        collapsed ? "justify-center px-0" : "px-3"
                      } ${
                        active
                          ? "bg-ink-800 font-medium text-white"
                          : "text-ink-200/85 hover:bg-ink-900 hover:text-white"
                      }`}
                    >
                      {active && (
                        <span
                          aria-hidden
                          className="absolute inset-y-1.5 -left-3 w-1 rounded-r-full bg-larimar-400 shadow-[0_0_12px_var(--color-larimar-400)]"
                        />
                      )}
                      <Icon
                        aria-hidden
                        strokeWidth={active ? 2.1 : 1.8}
                        className={`size-[18px] shrink-0 ${active ? "text-larimar-400" : "text-ink-400 group-hover:text-ink-200"}`}
                      />
                      {collapsed ? <span className="sr-only">{item.label}</span> : <span className="truncate">{item.label}</span>}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      {/* Cuenta */}
      <div className="border-t border-ink-800 p-3">
        <div className={`flex items-center gap-2 ${collapsed ? "flex-col" : "pl-1"}`}>
          <span
            className="flex size-9 shrink-0 items-center justify-center rounded-full bg-ink-800 text-xs font-semibold text-larimar-300 ring-1 ring-ink-700"
            title={collapsed ? `${user.name || user.email} (${user.role})` : undefined}
            aria-hidden={!collapsed}
          >
            {initials(user.name, user.email)}
          </span>
          {!collapsed && (
            <div className="min-w-0 flex-1 pl-1">
              <p className="truncate text-sm font-medium text-white" title={user.email}>
                {user.name || user.email}
              </p>
              <p className="truncate text-xs text-ink-400">{user.role}</p>
            </div>
          )}
          {collapsed && <ThemeSwitch tone="ink" compact className={iconButton} />}
          {panel.hasModule("caja") && (
            <button type="button" onClick={onPin} aria-label="Mi PIN de caja" title="Mi PIN de caja" className={iconButton}>
              <KeyRound className="size-[18px]" aria-hidden />
            </button>
          )}
          <button type="button" onClick={signOut} aria-label="Cerrar sesión" title="Cerrar sesión" className={iconButton}>
            <LogOut className="size-[18px]" aria-hidden />
          </button>
        </div>
        {!collapsed && (
          <div className="mt-2 flex items-center justify-between rounded-lg bg-ink-900 py-2 pr-2 pl-3">
            <span className="text-sm text-ink-400" aria-hidden>
              Modo oscuro
            </span>
            <ThemeSwitch tone="ink" />
          </div>
        )}
      </div>
    </>
  );
}
