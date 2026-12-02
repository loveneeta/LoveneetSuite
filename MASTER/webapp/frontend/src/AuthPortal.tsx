import React, { useEffect, useState } from "react";
import {
  ShieldCheck, Building2, Users, KeyRound, Plus, Save, RefreshCw, LockKeyhole,
  CheckCircle2, AlertCircle, Settings, Stamp, Layers, UserPlus, Power, Eye, EyeOff,
  ClipboardList, HardDrive, History, Unlock, RotateCcw
} from "lucide-react";
import "./auth.css";
import { apiUrl, getServerBaseUrl, makeIdempotencyKey } from "./services/serverConfig";

export const API_BASE = getServerBaseUrl();

let inMemoryCsrf = "";
export function setCsrfToken(token: string) {
  if (!token) return;
  inMemoryCsrf = token;
  try { sessionStorage.setItem("loveneet_csrf", token); } catch {}
}

export function getCsrfToken(): string {
  if (inMemoryCsrf) return inMemoryCsrf;
  try {
    const s = sessionStorage.getItem("loveneet_csrf");
    if (s) return s;
  } catch {}
  if (typeof document !== "undefined" && document.cookie) {
    const match = document.cookie.match(/(?:^|;\s*)loveneet_csrf=([^;]+)/);
    if (match) return decodeURIComponent(match[1]);
  }
  return "";
}

export const call = async (path: string, method = "GET", body?: any) => {
  const url = path.startsWith("http") ? path : apiUrl(path);
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const upperMethod = method.toUpperCase();
  if (["POST", "PUT", "PATCH", "DELETE"].includes(upperMethod)) {
    const csrf = getCsrfToken();
    if (csrf) headers["X-CSRF-Token"] = csrf;
    headers["X-Idempotency-Key"] = makeIdempotencyKey();
  }
  const r = await fetch(url, {
    method,
    credentials: "include",
    headers: Object.keys(headers).length ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (data && data.csrf_token) {
    setCsrfToken(data.csrf_token);
  }
  if (!r.ok) throw new Error(data.detail || "Request failed (" + r.status + ")");
  return data;
};

type User = {
  id: string;
  username?: string;
  email: string;
  full_name: string;
  role: string;
  company?: any;
  must_change_password: boolean;
};

export function LoginScreen({ onLogin }: { onLogin: (u: User) => void }) {
  const [status, setStatus] = useState<any>(null);
  const [mode, setMode] = useState("login");
  const [identifier, setIdentifier] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [setupKey, setSetupKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState(false);

  useEffect(() => {
    call("/api/auth/status")
      .then((d) => {
        setStatus(d);
        if (d.setup_required && d.setup_enabled) setMode("setup");
        if (new URLSearchParams(location.search).has("reset")) setMode("reset");
      })
      .catch((e) => setError(e.message));
  }, []);

  const submit = async (e: any) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (mode === "setup") {
        const d = await call("/api/auth/setup", "POST", { setup_key: setupKey, email, full_name: name, password });
        onLogin(d.user);
      } else if (mode === "reset") {
        const token = new URLSearchParams(location.search).get("reset") || "";
        await call("/api/auth/reset-password", "POST", { token, new_password: password });
        history.replaceState(null, "", location.pathname);
        setMode("login");
        setPassword("");
        setError("Password updated. Sign in with your new password.");
      } else {
        const d = await call("/api/auth/login", "POST", { identifier: identifier.trim(), password });
        onLogin(d.user);
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const forgot = async () => {
    setBusy(true);
    setError("");
    try {
      const d = await call("/api/auth/forgot-password", "POST", { email: identifier || email });
      setError(d.message);
      setMode("login");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-screen">
      <div className="auth-brand">
        <div className="auth-logo">L<span>.</span></div>
        <div>
          <b>LOVENEET SUITE</b>
          <small>OFFLINE LAN WORKSPACE</small>
        </div>
      </div>
      <div className="auth-card">
        <div className="auth-card-icon"><ShieldCheck size={25} /></div>
        <div className="auth-eyebrow">
          {mode === "setup" ? "INITIAL PLATFORM SETUP" : mode === "reset" ? "ACCOUNT RECOVERY" : mode === "forgot" ? "LOCAL PASSWORD RESET" : "CENTRAL LAN WORKSPACE"}
        </div>
        <h1>
          {mode === "setup" ? "Create Super Admin" : mode === "reset" ? "Set a new password" : mode === "forgot" ? "Password assistance" : "Welcome back"}
        </h1>
        <p>
          {mode === "setup"
            ? "Configure the first owner account. This one-time setup requires the server setup key."
            : mode === "reset"
            ? "Choose a new secure password for your account."
            : mode === "forgot"
            ? "In offline office LAN mode, your Administrator can reset or unlock accounts locally."
            : "Sign in with your office username or email. Works completely without internet."}
        </p>
        {error && <div className="auth-alert"><AlertCircle size={16} />{error}</div>}
        <form onSubmit={mode === "forgot" ? (e) => { e.preventDefault(); forgot(); } : submit} method="post" action="#">
          {mode === "setup" && (
            <>
              <label>Super Admin name<input required value={name} onChange={(e) => setName(e.target.value)} placeholder="Full name" /></label>
              <label>One-time setup key<input required value={setupKey} onChange={(e) => setSetupKey(e.target.value)} placeholder="Server SUPERADMIN_SETUP_KEY" /></label>
              <label>Email address<input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="admin@company.local" /></label>
            </>
          )}
          {mode !== "reset" && mode !== "setup" && (
            <label>
              Username or Email
              <input
                type="text"
                required
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                placeholder="admin or user@company.com"
                autoComplete="username"
              />
            </label>
          )}
          {mode !== "forgot" && (
            <label>
              {mode === "reset" ? "New password" : "Password"}
              <div className="auth-password">
                <input
                  required
                  minLength={mode === "setup" || mode === "reset" ? 12 : 1}
                  type={show ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={mode === "setup" || mode === "reset" ? "At least 12 characters" : "Enter your password"}
                  autoComplete={mode === "login" ? "current-password" : "new-password"}
                />
                <button type="button" onClick={() => setShow(!show)}>{show ? <EyeOff size={16} /> : <Eye size={16} />}</button>
              </div>
            </label>
          )}
          <button className="auth-primary" disabled={busy}>
            {busy ? "Please wait…" : mode === "setup" ? "Create Super Admin" : mode === "reset" ? "Update password" : mode === "forgot" ? "Check local instructions" : "Sign in"} <LockKeyhole size={16} />
          </button>
        </form>
        {mode === "login" && (
          <div className="auth-links">
            <button onClick={() => setMode("forgot")}>Forgot password?</button>
            {status?.setup_required && status?.setup_enabled && (
              <button onClick={() => setMode("setup")}>First-time Super Admin setup</button>
            )}
          </div>
        )}
        {(mode === "setup" || mode === "forgot" || mode === "reset") && (
          <button className="auth-back" onClick={() => { setMode("login"); setError(""); }}>Back to sign in</button>
        )}
        {status?.setup_required && !status?.setup_enabled && (
          <div className="auth-hint">Initial setup is not enabled. Configure SUPERADMIN_SETUP_KEY in server .env, then refresh.</div>
        )}
      </div>
      <div className="auth-footer">Offline-First Central LAN Auth · PostgreSQL Backed · Loveneet Suite</div>
    </div>
  );
}

export function PasswordChangeRequired({ user, onComplete }: { user: User; onComplete: (u: User) => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e: any) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await call("/api/auth/change-password", "POST", { current_password: current, new_password: next });
      const d = await call("/api/auth/me");
      onComplete(d.user);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-screen">
      <div className="auth-brand">
        <div className="auth-logo">L<span>.</span></div>
        <div><b>LOVENEET SUITE</b><small>SECURE ACCOUNT ACTIVATION</small></div>
      </div>
      <div className="auth-card">
        <div className="auth-card-icon"><KeyRound size={24} /></div>
        <div className="auth-eyebrow">FIRST SIGN-IN SECURITY</div>
        <h1>Set your own password</h1>
        <p>Your administrator issued a temporary password. Change it before entering the workspace.</p>
        {error && <div className="auth-alert"><AlertCircle size={16} />{error}</div>}
        <form onSubmit={submit}>
          <label>Temporary/current password<input type="password" required value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" /></label>
          <label>New password (minimum 8 characters)<input type="password" required minLength={8} value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" /></label>
          <button className="auth-primary" disabled={busy}>{busy ? "Updating…" : "Update password"} <LockKeyhole size={16} /></button>
        </form>
      </div>
      <div className="auth-footer">Account: {user.username || user.email}</div>
    </div>
  );
}

function useNotice() {
  const [notice, setNotice] = useState<{ type: string; text: string } | null>(null);
  return { notice, setNotice };
}

export function AdminConsole({ lanSyncTick = 0 }: { lanSyncTick?: number }) {
  const [data, setData] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [company, setCompany] = useState({ name: "", admin_name: "", admin_email: "", plan_id: "", max_users: 6, tool_access: [] as string[] });
  const [plan, setPlan] = useState({ name: "", description: "", price: 0, currency: "INR", duration_days: 30, max_users: 6, tool_access: [] as string[], active: true });
  const [newUser, setNewUser] = useState({ username: "", email: "", full_name: "", role: "employee", password: "" });
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [wm, setWm] = useState<any>({ enabled: true, text: "{company} · Loveneet Suite", position: "bottom-right", opacity: 0.35 });
  const [newPassword, setNewPassword] = useState("");
  const [users, setUsers] = useState<any[]>([]);
  const [backups, setBackups] = useState<any>({ backup_dir: "", free_gb: 0, backups: [] });
  const [adminPw, setAdminPw] = useState({ current_password: "", new_password: "" });
  const [tab, setTab] = useState("users");
  const [editingPlan, setEditingPlan] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const { notice, setNotice } = useNotice();

  const load = async () => {
    try {
      const [d, u, b] = await Promise.all([
        call("/api/auth/admin/overview"),
        call("/api/auth/admin/users"),
        call("/api/admin/backups").catch(() => ({ backup_dir: "", free_gb: 0, backups: [] })),
      ]);
      setData(d);
      setUsers(u.users || []);
      setLabels(d.labels);
      setWm(d.watermark);
      setBackups(b);
    } catch (e: any) {
      setNotice({ type: "error", text: e.message });
    }
  };

  useEffect(() => {
    load();
  }, [lanSyncTick]);

  const save = async (fn: () => Promise<any>, msg: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
      setNotice({ type: "success", text: msg });
      await load();
      return true;
    } catch (e: any) {
      setNotice({ type: "error", text: e.message });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const toggle = (arr: string[], id: string) => (arr.includes(id) ? arr.filter((x) => x !== id) : [...arr, id]);

  const createLocalUser = async (e: any) => {
    e.preventDefault();
    await save(async () => {
      const payload: any = { username: newUser.username, email: newUser.email, full_name: newUser.full_name, role: newUser.role };
      if (newUser.password.trim()) payload.password = newUser.password.trim();
      const d = await call("/api/auth/admin/users", "POST", payload);
      if (d.temporary_password) setNewPassword(d.temporary_password);
      setNewUser({ username: "", email: "", full_name: "", role: "employee", password: "" });
      return d;
    }, "Local office user account created.");
  };

  const createCompany = async (e: any) => {
    e.preventDefault();
    await save(async () => {
      const d = await call("/api/auth/admin/companies", "POST", company);
      setNewPassword(d.temporary_password);
      setCompany({ name: "", admin_name: "", admin_email: "", plan_id: "", max_users: 6, tool_access: [] });
      return d;
    }, "Company created. Copy the temporary password shown below.");
  };

  const createPlan = async (e: any) => {
    e.preventDefault();
    const saved = await save(
      () => call(editingPlan ? "/api/auth/admin/plans/" + editingPlan : "/api/auth/admin/plans", editingPlan ? "PATCH" : "POST", plan),
      editingPlan ? "Subscription plan updated." : "Subscription plan created."
    );
    if (saved) {
      setPlan({ name: "", description: "", price: 0, currency: "INR", duration_days: 30, max_users: 6, tool_access: [], active: true });
      setEditingPlan(null);
    }
  };

  const saveLabels = () => save(() => call("/api/auth/admin/tool-labels", "PUT", { labels }), "Tool names updated across the platform.");
  const saveWm = () => save(() => call("/api/auth/admin/watermark", "PUT", wm), "Mandatory output watermark settings saved.");
  const updateCo = (c: any, patch: any) => save(() => call("/api/auth/admin/companies/" + c.id, "PATCH", patch), "Company settings updated.");

  const allTools = data?.tools || [];

  return (
    <div className="admin-console">
      <div className="admin-head">
        <div>
          <div className="auth-eyebrow">CENTRAL SERVER CONTROL CENTRE</div>
          <h2>Administrator Console</h2>
          <p>Manage local office accounts, RBAC roles, companies, PostgreSQL backups, login history, and audit trails.</p>
        </div>
        <button className="auth-icon-btn" onClick={load}><RefreshCw size={16} /></button>
      </div>
      {notice && (
        <div className={"admin-notice " + notice.type}>
          {notice.type === "success" ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />} {notice.text}
        </div>
      )}
      {newPassword && (
        <div className="temp-password">
          <b>Issued temporary password</b>
          <code>{newPassword}</code>
          <button onClick={() => navigator.clipboard.writeText(newPassword)}>Copy password</button>
          <button onClick={() => setNewPassword("")}>Dismiss</button>
          <small>Share securely offline. The user will be prompted to set a personal password at next login.</small>
        </div>
      )}
      <div className="admin-stats">
        {Object.entries(data?.counts || {}).map(([k, v]: any) => (
          <div key={k}><small>{k.replaceAll("_", " ")}</small><b>{v}</b></div>
        ))}
      </div>
      <div className="admin-tabs">
        {[
          ["users", "Users & RBAC", Users],
          ["backups", "Backups & Recovery", HardDrive],
          ["logins", "Login History", History],
          ["companies", "Companies", Building2],
          ["plans", "Plans", Layers],
          ["tools", "Tool names", Settings],
          ["watermark", "Watermark", Stamp],
          ["requests", "Plan requests", ClipboardList],
          ["audit", "Audit log", ClipboardList],
        ].map(([id, label, Icon]: any) => (
          <button key={id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>
            <Icon size={15} />{label}
          </button>
        ))}
      </div>

      {tab === "users" && (
        <div className="admin-section">
          <h3>Create Local Office User</h3>
          <form className="admin-form-grid" onSubmit={createLocalUser}>
            <label>Username<input required value={newUser.username} onChange={(e) => setNewUser({ ...newUser, username: e.target.value })} placeholder="jdoe" /></label>
            <label>Full Name<input required value={newUser.full_name} onChange={(e) => setNewUser({ ...newUser, full_name: e.target.value })} placeholder="Jane Doe" /></label>
            <label>Email<input type="email" required value={newUser.email} onChange={(e) => setNewUser({ ...newUser, email: e.target.value })} placeholder="jdoe@office.local" /></label>
            <label>
              Role
              <select value={newUser.role} onChange={(e) => setNewUser({ ...newUser, role: e.target.value })}>
                <option value="employee">Employee</option>
                <option value="manager">Manager</option>
                <option value="admin">Admin</option>
              </select>
            </label>
            <label>
              Initial Password (optional — leaves temp password empty to auto-generate)
              <input type="password" minLength={8} value={newUser.password} onChange={(e) => setNewUser({ ...newUser, password: e.target.value })} placeholder="Leave blank for temporary password" />
            </label>
            <div style={{ display: "flex", alignItems: "flex-end" }}>
              <button className="auth-primary" disabled={busy}>Create User <UserPlus size={15} /></button>
            </div>
          </form>

          <h3 className="admin-subhead">All registered users</h3>
          {users.map((u: any) => (
            <div className="company-row" key={u.id}>
              <div>
                <b>{u.full_name} ({u.username || u.email})</b>
                <small>
                  {u.email} · role: <strong>{u.role}</strong> · {u.status}
                  {u.locked_until ? " · LOCKED" : ""}
                </small>
              </div>
              <div className="admin-inline-actions">
                {(u.locked_until || u.failed_login_attempts > 0) && (
                  <button
                    className="auth-secondary small"
                    onClick={() => save(() => call("/api/auth/admin/users/" + u.id + "/unlock", "POST", {}), "Account unlocked.")}
                  >
                    <Unlock size={13} /> Unlock
                  </button>
                )}
                <button
                  className="auth-secondary small"
                  onClick={() =>
                    save(async () => {
                      const d = await call("/api/auth/admin/users/" + u.id + "/reset-password", "POST", {});
                      setNewPassword(d.temporary_password);
                    }, "Temporary password generated.")
                  }
                >
                  Reset password
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === "backups" && (
        <div className="admin-section">
          <h3>Central Database Backup & Recovery</h3>
          <p className="admin-muted">
            Directory: <code>{backups.backup_dir || "LoveneetSuite_Data/Backups"}</code> · Free disk space: <b>{backups.free_gb} GB</b>
          </p>
          <div style={{ margin: "12px 0" }}>
            <button
              className="auth-primary"
              disabled={busy}
              onClick={() => save(() => call("/api/admin/backups/run", "POST", {}), "Verified PostgreSQL backup created.")}
            >
              <HardDrive size={15} /> Create Verified Backup Now
            </button>
          </div>
          <h3 className="admin-subhead">Backup History</h3>
          {(backups.backups || []).map((b: any) => (
            <div className="company-row" key={b.id}>
              <div>
                <b>{b.filename}</b>
                <small>
                  {new Date(b.created_at).toLocaleString()} · {b.status} · {b.verified ? "Verified SHA-256" : "Unverified"} · {Math.round((b.size_bytes || 0) / 1024)} KB · {b.trigger_type}
                </small>
              </div>
              {b.status === "completed" && b.verified && (
                <button
                  className="auth-secondary small"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Restore database from ${b.filename}? A pre-restore snapshot will be created automatically first.`)) {
                      save(() => call("/api/admin/backups/restore", "POST", { backup_id: b.id }), `Database restored from ${b.filename}.`);
                    }
                  }}
                >
                  <RotateCcw size={13} /> Restore
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {tab === "logins" && (
        <div className="admin-section">
          <h3>Recent LAN Login History</h3>
          <p className="admin-muted">Authentication attempts across office workstations.</p>
          {(data?.login_history || []).map((lh: any) => (
            <div className="company-row" key={lh.id}>
              <div>
                <b>{lh.identifier}</b>
                <small>{new Date(lh.created_at).toLocaleString()} · IP: {lh.ip_address}</small>
              </div>
              <small style={{ color: lh.success ? "#6ee7b7" : "#fca5a5", fontWeight: 700 }}>
                {lh.success ? "SUCCESS" : `FAILED (${lh.failure_reason})`}
              </small>
            </div>
          ))}
        </div>
      )}

      {tab === "companies" && (
        <div className="admin-section">
          <h3>Register a company</h3>
          <form className="admin-form-grid" onSubmit={createCompany}>
            <label>Company name<input required value={company.name} onChange={(e) => setCompany({ ...company, name: e.target.value })} /></label>
            <label>Company admin name<input required value={company.admin_name} onChange={(e) => setCompany({ ...company, admin_name: e.target.value })} /></label>
            <label>Admin email<input required type="email" value={company.admin_email} onChange={(e) => setCompany({ ...company, admin_email: e.target.value })} /></label>
            <label>Subscription plan<select value={company.plan_id} onChange={(e) => setCompany({ ...company, plan_id: e.target.value })}><option value="">Custom access</option>{(data?.plans || []).filter((p: any) => p.active).map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
            <label>Maximum accounts<input type="number" min="1" max="500" value={company.max_users} onChange={(e) => setCompany({ ...company, max_users: +e.target.value })} /></label>
            <div className="admin-full">
              <b>Initial tool access</b>
              <div className="tool-checks">
                {allTools.map((t: string) => (
                  <label key={t}><input type="checkbox" checked={company.tool_access.includes(t)} onChange={() => setCompany({ ...company, tool_access: toggle(company.tool_access, t) })} />{t}</label>
                ))}
              </div>
            </div>
            <button className="auth-primary" disabled={busy}>Create company <Plus size={15} /></button>
          </form>
          <h3 className="admin-subhead">Registered companies</h3>
          {(data?.companies || []).map((c: any) => (
            <div className="company-row" key={c.id}>
              <div className="company-row-main"><Building2 size={18} /><div><b>{c.name}</b><small>{c.plan_name || "Custom plan"} · {c.user_count}/{c.max_users} accounts · {c.status}</small></div></div>
              <button className="auth-secondary small" onClick={() => setExpanded(expanded === c.id ? null : c.id)}>{expanded === c.id ? "Close" : "Manage"}</button>
              {expanded === c.id && (
                <div className="company-editor">
                  <label>Company display name<input defaultValue={c.name} id={"co-name-" + c.id} /></label>
                  <label>Plan<select defaultValue={c.plan_id || ""} id={"co-plan-" + c.id}><option value="">Custom</option>{(data?.plans || []).map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
                  <label>Max accounts<input type="number" min="1" defaultValue={c.max_users} id={"co-max-" + c.id} /></label>
                  <div className="tool-checks">{allTools.map((t: string) => <label key={t}><input type="checkbox" defaultChecked={c.tool_access.includes(t)} id={"co-tool-" + c.id + "-" + t} />{t}</label>)}</div>
                  <div className="admin-inline-actions">
                    <button className="auth-primary" onClick={() => { const name = (document.getElementById("co-name-" + c.id) as HTMLInputElement).value; const plan_id = (document.getElementById("co-plan-" + c.id) as HTMLSelectElement).value; const max_users = +(document.getElementById("co-max-" + c.id) as HTMLInputElement).value; const tool_access = allTools.filter((t: string) => (document.getElementById("co-tool-" + c.id + "-" + t) as HTMLInputElement).checked); const patch: any = { name, max_users, tool_access }; if (plan_id !== (c.plan_id || "")) patch.plan_id = plan_id || null; updateCo(c, patch); }}>Save changes <Save size={14} /></button>
                    <button className="auth-secondary" onClick={() => updateCo(c, { status: c.status === "active" ? "suspended" : "active" })}>{c.status === "active" ? "Suspend" : "Activate"}</button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {tab === "plans" && (
        <div className="admin-section">
          <h3>{editingPlan ? "Edit subscription plan" : "Create subscription plan"}</h3>
          <form className="admin-form-grid" onSubmit={createPlan}>
            <label>Plan name<input required value={plan.name} onChange={(e) => setPlan({ ...plan, name: e.target.value })} /></label>
            <label>Description<input value={plan.description} onChange={(e) => setPlan({ ...plan, description: e.target.value })} /></label>
            <label>Price<input type="number" min="0" value={plan.price} onChange={(e) => setPlan({ ...plan, price: +e.target.value })} /></label>
            <label>Currency<select value={plan.currency} onChange={(e) => setPlan({ ...plan, currency: e.target.value })}><option>INR</option><option>USD</option><option>AED</option><option>EUR</option><option>GBP</option></select></label>
            <label>Validity (days)<input type="number" min="1" value={plan.duration_days} onChange={(e) => setPlan({ ...plan, duration_days: +e.target.value })} /></label>
            <label>Max accounts<input type="number" min="1" value={plan.max_users} onChange={(e) => setPlan({ ...plan, max_users: +e.target.value })} /></label>
            <div className="admin-full"><b>Included tools</b><div className="tool-checks">{allTools.map((t: string) => <label key={t}><input type="checkbox" checked={plan.tool_access.includes(t)} onChange={() => setPlan({ ...plan, tool_access: toggle(plan.tool_access, t) })} />{t}</label>)}</div></div>
            <button className="auth-primary">{editingPlan ? "Save plan" : "Create plan"} <Plus size={15} /></button>
          </form>
          <h3 className="admin-subhead">Existing plans</h3>
          {(data?.plans || []).map((p: any) => (
            <div className="company-row" key={p.id}>
              <div><b>{p.name}</b><small>{p.currency} {p.price} · {p.duration_days} days · {p.max_users} accounts</small></div>
              <div className="admin-inline-actions">
                <button className="auth-secondary small" onClick={() => { setEditingPlan(p.id); setPlan(p); }}>Edit</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === "tools" && (
        <div className="admin-section">
          <h3>Rename application tools</h3>
          <div className="label-editor">{allTools.map((t: string) => <label key={t}><span>{t}</span><input value={labels[t] || t} onChange={(e) => setLabels({ ...labels, [t]: e.target.value })} /></label>)}</div>
          <button className="auth-primary" onClick={saveLabels} disabled={busy}>Save all tool names <Save size={15} /></button>
        </div>
      )}

      {tab === "watermark" && (
        <div className="admin-section">
          <h3>Mandatory output watermark</h3>
          <label className="admin-switch"><input type="checkbox" checked={wm.enabled} onChange={(e) => setWm({ ...wm, enabled: e.target.checked })} /> Enable watermark on exported PDFs/documents</label>
          <label>Watermark text<input value={wm.text} onChange={(e) => setWm({ ...wm, text: e.target.value })} /></label>
          <div className="admin-form-grid">
            <label>Position<select value={wm.position} onChange={(e) => setWm({ ...wm, position: e.target.value })}>{["bottom-right", "bottom-left", "top-right", "top-left", "center"].map((x) => <option key={x} value={x}>{x}</option>)}</select></label>
            <label>Opacity ({Math.round(wm.opacity * 100)}%)<input type="range" min=".05" max="1" step=".05" value={wm.opacity} onChange={(e) => setWm({ ...wm, opacity: +e.target.value })} /></label>
          </div>
          <button className="auth-primary" onClick={saveWm} disabled={busy}>Save watermark policy <Stamp size={15} /></button>
        </div>
      )}

      {tab === "requests" && (
        <div className="admin-section">
          <h3>Company plan-change requests</h3>
          {(data?.plan_requests || []).map((q: any) => (
            <div className="company-row" key={q.id}>
              <div><b>{q.company_name} → {q.plan_name}</b><small>{q.created_at} · {q.requester_name} · {q.status}</small></div>
              {q.status === "pending" && (
                <div className="admin-inline-actions">
                  <button className="auth-primary" onClick={() => save(() => call("/api/auth/admin/plan-requests/" + q.id, "PATCH", { status: "approved" }), "Approved.")}>Approve</button>
                  <button className="auth-secondary small" onClick={() => save(() => call("/api/auth/admin/plan-requests/" + q.id, "PATCH", { status: "rejected" }), "Rejected.")}>Reject</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {tab === "audit" && (
        <div className="admin-section">
          <h3>Administrative activity</h3>
          {(data?.logs || []).map((log: any) => (
            <div className="company-row" key={log.id}>
              <div><b>{log.action.replaceAll("_", " ")}</b><small>{log.created_at} · Actor: {log.actor_user_id || "System"}</small></div>
              <small>{log.detail}</small>
            </div>
          ))}
        </div>
      )}

      <section className="admin-section">
        <h3>Change Administrator Password</h3>
        <form className="admin-form-grid" onSubmit={(e) => { e.preventDefault(); save(() => call("/api/auth/change-password", "POST", adminPw), "Password changed."); setAdminPw({ current_password: "", new_password: "" }); }}>
          <label>Current password<input type="password" required value={adminPw.current_password} onChange={(e) => setAdminPw({ ...adminPw, current_password: e.target.value })} /></label>
          <label>New password (8+ characters)<input type="password" minLength={8} required value={adminPw.new_password} onChange={(e) => setAdminPw({ ...adminPw, new_password: e.target.value })} /></label>
          <button className="auth-primary">Change password <KeyRound size={15} /></button>
        </form>
      </section>
    </div>
  );
}

export function CompanyConsole({ user }: { user: User }) {
  const [data, setData] = useState<any>(null);
  const [name, setName] = useState(user.company?.name || "");
  const [member, setMember] = useState({ full_name: "", email: "" });
  const [busy, setBusy] = useState(false);
  const [temp, setTemp] = useState("");
  const [pw, setPw] = useState({ current_password: "", new_password: "" });
  const [msg, setMsg] = useState("");
  const isManager = user.role === "company_admin" || user.role === "manager";

  const load = async () => {
    try {
      const d = await call("/api/auth/company/overview");
      setData(d);
      if (d?.company?.name) setName(d.company.name);
    } catch (e: any) {
      setMsg(e.message);
    }
  };
  useEffect(() => { load(); }, []);

  const act = async (fn: () => Promise<any>) => {
    setBusy(true);
    setMsg("");
    try {
      const d = await fn();
      if (d.temporary_password) setTemp(d.temporary_password);
      setMsg("Changes saved.");
      await load();
    } catch (e: any) {
      setMsg(e.message);
    } finally {
      setBusy(false);
    }
  };

  const add = async (e: any) => {
    e.preventDefault();
    await act(async () => {
      const d = await call("/api/auth/company/users", "POST", member);
      setMember({ full_name: "", email: "" });
      return d;
    });
  };

  return (
    <div className="admin-console">
      <div className="admin-head">
        <div>
          <div className="auth-eyebrow">OFFICE ACCOUNT</div>
          <h2>{isManager ? "Team & Account" : "My Account"}</h2>
          <p>Role: <strong>{user.role}</strong> · Signed in as {user.username || user.email}</p>
        </div>
        <Building2 size={26} />
      </div>
      {msg && <div className="admin-notice success">{msg}</div>}
      {temp && (
        <div className="temp-password">
          <b>Temporary password — share offline securely</b>
          <code>{temp}</code>
          <button onClick={() => navigator.clipboard.writeText(temp)}>Copy</button>
          <button onClick={() => setTemp("")}>Dismiss</button>
        </div>
      )}
      {isManager && data?.company && (
        <section className="admin-section">
          <h3>Company profile</h3>
          <label>Company name<input value={name} onChange={(e) => setName(e.target.value)} /></label>
          <button className="auth-primary" onClick={() => act(() => call("/api/auth/company/profile", "PATCH", { name }))}>Save company name <Save size={15} /></button>
        </section>
      )}
      {isManager && data?.company && (
        <section className="admin-section">
          <h3>Add team member</h3>
          <form className="admin-form-grid" onSubmit={add}>
            <label>Member name<input required value={member.full_name} onChange={(e) => setMember({ ...member, full_name: e.target.value })} /></label>
            <label>Member email<input type="email" required value={member.email} onChange={(e) => setMember({ ...member, email: e.target.value })} /></label>
            <button className="auth-primary" disabled={busy}>Create team account <UserPlus size={15} /></button>
          </form>
        </section>
      )}
      {isManager && data?.members && (
        <section className="admin-section">
          <h3>Team members</h3>
          {data.members.map((m: any) => (
            <div className="company-row" key={m.id}>
              <div><b>{m.full_name}</b><small>{m.email} · {m.role} · {m.status}</small></div>
              <div className="admin-inline-actions">
                <button className="auth-secondary small" onClick={() => act(() => call("/api/auth/admin/users/" + m.id + "/reset-password", "POST", {}))}><KeyRound size={13} /> Reset password</button>
                <button className="auth-secondary small" onClick={() => act(() => call("/api/auth/company/users/" + m.id, "PATCH", { status: m.status === "active" ? "suspended" : "active" }))}><Power size={13} />{m.status === "active" ? "Suspend" : "Activate"}</button>
              </div>
            </div>
          ))}
        </section>
      )}
      <section className="admin-section">
        <h3>Change your password</h3>
        <form className="admin-form-grid" onSubmit={(e) => { e.preventDefault(); act(() => call("/api/auth/change-password", "POST", pw)); setPw({ current_password: "", new_password: "" }); }}>
          <label>Current password<input type="password" required value={pw.current_password} onChange={(e) => setPw({ ...pw, current_password: e.target.value })} /></label>
          <label>New password (8+ characters)<input type="password" minLength={8} required value={pw.new_password} onChange={(e) => setPw({ ...pw, new_password: e.target.value })} /></label>
          <button className="auth-primary" disabled={busy}>Change password <KeyRound size={15} /></button>
        </form>
      </section>
    </div>
  );
}
