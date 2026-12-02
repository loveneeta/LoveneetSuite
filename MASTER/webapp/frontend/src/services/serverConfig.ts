/**
 * Central LAN Server Configuration, Connection Health Monitor & WebSocket Sync Client
 * ===================================================================================
 * Supports browser LAN clients (same-origin relative URLs automatically using window.location)
 * and Electron desktop clients pointing to a user-configured office LAN server IP/port.
 */

export type ConnectionIssueKind =
  | "ONLINE"
  | "DATABASE_UNAVAILABLE"
  | "SERVER_UNREACHABLE"
  | "SESSION_EXPIRED";

export interface ServerHealthSnapshot {
  issueKind: ConnectionIssueKind;
  ok: boolean;
  databaseConnected: boolean;
  databaseBackend: string;
  serverIp: string;
  port: number;
  lanUrl: string;
  dataDir: string;
  activeWsClients: number;
  lastBackup: any;
  browserOnline: boolean;
  checkedAt: string;
  error?: string;
}

const STORAGE_SERVER_KEY = "loveneet_lan_server_url";

export function getConfiguredServerUrl(): string {
  try {
    return (localStorage.getItem(STORAGE_SERVER_KEY) || "").trim().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function setConfiguredServerUrl(url: string): void {
  try {
    const cleaned = (url || "").trim().replace(/\/+$/, "");
    if (cleaned) localStorage.setItem(STORAGE_SERVER_KEY, cleaned);
    else localStorage.removeItem(STORAGE_SERVER_KEY);
  } catch {}
}

export function getServerBaseUrl(): string {
  const saved = getConfiguredServerUrl();
  if (saved) return saved;
  if (typeof window !== "undefined" && window.location.protocol === "file:") {
    return "http://127.0.0.1:3000";
  }
  return "";
}

export function apiUrl(path: string): string {
  if (!path) return getServerBaseUrl();
  if (path.startsWith("http://") || path.startsWith("https://")) return path;
  const base = getServerBaseUrl();
  return base ? `${base}${path.startsWith("/") ? path : `/${path}`}` : path;
}

export function wsSyncUrl(): string | null {
  if (typeof window === "undefined") return null;
  const base = getServerBaseUrl();
  if (base) {
    return base.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:") + "/ws/lan-sync";
  }
  if (window.location.protocol === "file:") return null;
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws/lan-sync`;
}

export function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `idem_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function fetchServerHealth(timeoutMs = 3500): Promise<ServerHealthSnapshot> {
  const browserOnline = typeof navigator !== "undefined" ? navigator.onLine : true;
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(apiUrl("/api/health"), {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      signal: ctrl.signal,
    });
    const d = await res.json().catch(() => ({}));
    const dbOk = Boolean(d.database_connected ?? d.ok);
    return {
      issueKind: dbOk ? "ONLINE" : "DATABASE_UNAVAILABLE",
      ok: Boolean(d.ok),
      databaseConnected: dbOk,
      databaseBackend: d.database_backend || "postgresql",
      serverIp: d.server_ip || "127.0.0.1",
      port: Number(d.port || 3000),
      lanUrl: d.lan_url || "",
      dataDir: d.data_dir || "",
      activeWsClients: Number(d.active_ws_clients || 0),
      lastBackup: d.last_backup || null,
      browserOnline,
      checkedAt: new Date().toISOString(),
      error: d.database_error || undefined,
    };
  } catch (err: any) {
    return {
      issueKind: "SERVER_UNREACHABLE",
      ok: false,
      databaseConnected: false,
      databaseBackend: "postgresql",
      serverIp: "",
      port: 3000,
      lanUrl: "",
      dataDir: "",
      activeWsClients: 0,
      lastBackup: null,
      browserOnline,
      checkedAt: new Date().toISOString(),
      error: err?.message || "Central LAN server unreachable",
    };
  } finally {
    window.clearTimeout(timer);
  }
}
