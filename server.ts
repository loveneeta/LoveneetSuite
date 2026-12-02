import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import express from "express";
import cookieParser from "cookie-parser";
import multer from "multer";
import { WebSocketServer, WebSocket } from "ws";
import {
  executePdfTool,
  getLocalEnginesStatus,
  recordPdfActivity,
  getPdfActivityLogs,
  sanitizeFilename,
  UploadedDoc,
} from "./server/pdfStudioEngine";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const FRONTEND_DIR = path.resolve(__dirname, "MASTER/webapp/frontend");
const DIST_DIR = path.resolve(FRONTEND_DIR, "dist");
const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const IS_PROD = process.env.NODE_ENV === "production";

// Load pure Node.js Image Extractor Pro engine from existing repo
const { NativeImageExtractorService } = require("./MASTER/webapp/frontend/electron/imageExtractor.cjs");
const imageExtractorService = new NativeImageExtractorService({ nativeImage: null, dbInstance: null });

// ---------------------------------------------------------------------------
// In-Memory State (replaces offline PostgreSQL/SQLite in ephemeral preview)
// ---------------------------------------------------------------------------
const PDF_STUDIO_TOOL_IDS = [
  // Section 1: Organize
  "merge", "split", "extract-pages", "remove-pages", "organize-pages",
  "rotate", "duplicate-pages", "insert-pages", "scan-to-pdf",
  // Section 2: Optimize
  "compress", "repair", "ocr", "flatten", "optimize-metadata",
  // Section 3: Convert to PDF
  "image-to-pdf", "word-to-pdf", "excel-to-pdf", "pptx-to-pdf",
  "html-to-pdf", "txt-to-pdf",
  // Section 4: Convert from PDF
  "pdf-to-jpg", "pdf-to-png", "pdf-to-word", "pdf-to-excel",
  "pdf-to-pptx", "pdf-to-pdfa", "pdf-to-markdown", "pdf-to-txt",
  // Section 5: Edit
  "crop", "page-numbers", "watermark", "edit-pdf", "add-image",
  "headers-footers", "forms",
  // Section 6: Security
  "unlock", "protect", "sign", "verify-signature", "redact",
  "remove-metadata", "compare",
  // Section 7: PDF Intelligence
  "ai-summarizer", "pdf-qa", "translate", "invoice-extract",
  "bank-statement-extract", "table-extract", "contract-compare",
];

const PDF_STUDIO_TOOL_SET = new Set(PDF_STUDIO_TOOL_IDS);

const ALL_TOOLS = [
  "dashboard",
  "image-extractor",
  "files",
  "pdf-studio",
  "collector",
  "convert",
  "organize",
  "ppt",
  "pdf-excel",
  "excel-ppt",
  "ppt-excel",
  ...PDF_STUDIO_TOOL_IDS.map((x) => `pdf:${x}`),
];

const DEFAULT_TOOL_LABELS: Record<string, string> = {
  dashboard: "Overview",
  "image-extractor": "Image Extractor Pro",
  files: "Central File Storage",
  "pdf-studio": "PDF Studio",
  collector: "File Collector",
  convert: "PDF & Image Converter",
  organize: "Image Organizer",
  ppt: "PowerPoint Exporter",
  "pdf-excel": "PO PDF to Excel",
  "excel-ppt": "Excel to Catalogue PPT",
  "ppt-excel": "PPT to Excel with Images",
};

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 32).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expected] = parts;
  const derived = crypto.scryptSync(password, salt, 32);
  const expectedBuf = Buffer.from(expected, "hex");
  return derived.length === expectedBuf.length && crypto.timingSafeEqual(derived, expectedBuf);
}

interface UserRecord {
  id: string;
  company_id: string | null;
  username: string;
  email: string;
  full_name: string;
  password_hash: string;
  role: string;
  status: string;
  must_change_password: boolean;
  failed_login_attempts: number;
  locked_until: string | null;
  last_login: string | null;
  created_at: string;
}

interface StoredFile {
  id: string;
  original_name: string;
  category: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
  uploaded_by: string;
  buffer: Buffer;
}

const nowIso = () => new Date().toISOString();
const uid = () => crypto.randomBytes(12).toString("hex");
const makeTempPassword = () => `Lv${crypto.randomBytes(6).toString("base64url")}9!`;

const defaultCompanyId = "co_default_office";
const defaultAdminId = "usr_super_admin";

const companies: any[] = [
  {
    id: defaultCompanyId,
    name: "Loveneet Office Workspace",
    plan_id: "plan_enterprise",
    plan_name: "Office LAN Unlimited",
    max_users: 50,
    tool_access: [...ALL_TOOLS],
    status: "active",
    created_at: nowIso(),
  },
];

const plans: any[] = [
  {
    id: "plan_enterprise",
    name: "Office LAN Unlimited",
    description: "Full access to all Loveneet Suite productivity modules",
    price: 0,
    currency: "INR",
    duration_days: 365,
    max_users: 50,
    tool_access: [...ALL_TOOLS],
    active: true,
  },
];

const users: UserRecord[] = [
  {
    id: defaultAdminId,
    company_id: defaultCompanyId,
    username: "admin",
    email: "admin@loveneet.local",
    full_name: "Loveneet Admin",
    password_hash: hashPassword("admin1234"),
    role: "super_admin",
    status: "active",
    must_change_password: false,
    failed_login_attempts: 0,
    locked_until: null,
    last_login: nowIso(),
    created_at: nowIso(),
  },
];

const sessions = new Map<string, string>(); // token -> userId
const toolLabels: Record<string, string> = { ...DEFAULT_TOOL_LABELS };
let watermarkSettings = {
  enabled: false,
  text: "{company} · Loveneet Suite",
  position: "bottom-right",
  opacity: 0.35,
};
const auditLogs: any[] = [
  {
    id: uid(),
    action: "server_started",
    actor_user_id: defaultAdminId,
    detail: "Node.js web preview server initialized with in-memory storage",
    created_at: nowIso(),
  },
];
const loginHistory: any[] = [
  {
    id: uid(),
    identifier: "admin",
    ip_address: "127.0.0.1",
    success: true,
    failure_reason: null,
    created_at: nowIso(),
  },
];
const planRequests: any[] = [];
const storedFiles = new Map<string, StoredFile>();
const backups: any[] = [
  {
    id: uid(),
    filename: `loveneet_snapshot_${new Date().toISOString().slice(0, 10)}.json`,
    created_at: nowIso(),
    status: "completed",
    verified: true,
    size_bytes: 16384,
    trigger_type: "startup",
  },
];
const extractorHistory: any[] = [];

function serializeUser(u: UserRecord) {
  const co = companies.find((c) => c.id === u.company_id) || null;
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    full_name: u.full_name,
    role: u.role,
    status: u.status,
    must_change_password: u.must_change_password,
    failed_login_attempts: u.failed_login_attempts,
    locked_until: u.locked_until,
    last_login: u.last_login,
    created_at: u.created_at,
    company: co,
  };
}

function getRequestUser(req: express.Request): UserRecord | null {
  const tok = req.cookies?.loveneet_session;
  if (tok && sessions.has(tok)) {
    const userId = sessions.get(tok)!;
    const found = users.find((u) => u.id === userId && u.status === "active");
    if (found) return found;
  }
  // Auto-authenticate as the local office admin unless explicitly signed out
  if (req.cookies?.loveneet_logged_out === "1") {
    return null;
  }
  return users[0] || null;
}

function getCsrfForUser(u: UserRecord): string {
  return crypto.createHash("sha256").update(`csrf:${u.id}`).digest("hex").slice(0, 32);
}

function logAudit(actorId: string | null, action: string, detail: unknown) {
  auditLogs.unshift({
    id: uid(),
    action,
    actor_user_id: actorId,
    detail: typeof detail === "string" ? detail : JSON.stringify(detail),
    created_at: nowIso(),
  });
  if (auditLogs.length > 200) auditLogs.pop();
}

// ---------------------------------------------------------------------------
// Express Application & WebSocket Setup
// ---------------------------------------------------------------------------
async function startServer() {
  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: "/ws/lan-sync" });

  const broadcastSync = (entity: string, action: string, actor = "Admin") => {
    const msg = JSON.stringify({ type: "sync_event", entity, action, actor, at: nowIso() });
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    }
  };

  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "connected", clients: wss.clients.size }));
  });

  app.use(cookieParser());
  app.use(express.json({ limit: "25mb" }));
  app.use(express.urlencoded({ extended: true, limit: "25mb" }));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024, files: 100 },
  });

  // ---- Health ----
  app.get("/api/health", (req, res) => {
    const hostHeader = req.headers.host || `127.0.0.1:${PORT}`;
    const proto = req.headers["x-forwarded-proto"] || req.protocol || "http";
    res.json({
      ok: true,
      database_connected: true,
      database_backend: "in-memory (Node.js preview)",
      server_ip: HOST,
      port: PORT,
      lan_url: `${proto}://${hostHeader}`,
      data_dir: "LoveneetSuite_Data (in-memory)",
      active_ws_clients: wss.clients.size,
      last_backup: backups[0] || null,
    });
  });

  // ---- Auth ----
  app.get("/api/auth/status", (_req, res) => {
    res.json({
      setup_required: users.length === 0,
      setup_enabled: false,
      database_backend: "in-memory",
    });
  });

  app.get("/api/auth/me", (req, res) => {
    const u = getRequestUser(req);
    if (!u) {
      return res.status(401).json({ detail: "Not authenticated" });
    }
    const csrf = getCsrfForUser(u);
    res.cookie("loveneet_csrf", csrf, { sameSite: "lax", path: "/" });
    return res.json({ user: serializeUser(u), csrf_token: csrf });
  });

  app.post("/api/auth/login", (req, res) => {
    const identifier = String(req.body?.identifier || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    const u = users.find(
      (x) => x.username.toLowerCase() === identifier || x.email.toLowerCase() === identifier
    );
    if (!u || !verifyPassword(password, u.password_hash)) {
      loginHistory.unshift({
        id: uid(),
        identifier: identifier || "unknown",
        ip_address: req.ip || "127.0.0.1",
        success: false,
        failure_reason: "Invalid credentials",
        created_at: nowIso(),
      });
      return res.status(401).json({ detail: "Invalid username/email or password. (Default preview account: admin / admin1234)" });
    }
    if (u.status !== "active") {
      return res.status(403).json({ detail: "Account is suspended." });
    }
    u.last_login = nowIso();
    u.failed_login_attempts = 0;
    const tok = uid() + uid();
    sessions.set(tok, u.id);
    const csrf = getCsrfForUser(u);
    loginHistory.unshift({
      id: uid(),
      identifier: u.username,
      ip_address: req.ip || "127.0.0.1",
      success: true,
      failure_reason: null,
      created_at: nowIso(),
    });
    res.clearCookie("loveneet_logged_out", { path: "/" });
    res.cookie("loveneet_session", tok, { httpOnly: true, sameSite: "lax", path: "/" });
    res.cookie("loveneet_csrf", csrf, { sameSite: "lax", path: "/" });
    return res.json({ user: serializeUser(u), csrf_token: csrf });
  });

  app.post("/api/auth/logout", (req, res) => {
    const tok = req.cookies?.loveneet_session;
    if (tok) sessions.delete(tok);
    res.clearCookie("loveneet_session", { path: "/" });
    res.cookie("loveneet_logged_out", "1", { sameSite: "lax", path: "/" });
    return res.json({ ok: true });
  });

  app.post("/api/auth/forgot-password", (_req, res) => {
    res.json({
      ok: true,
      message: "In preview mode, sign in with default credentials (admin / admin1234) or ask an administrator to reset your password.",
    });
  });

  app.post("/api/auth/change-password", (req, res) => {
    const u = getRequestUser(req);
    if (!u) return res.status(401).json({ detail: "Not authenticated" });
    const currentPw = String(req.body?.current_password || "");
    const nextPw = String(req.body?.new_password || "");
    if (!verifyPassword(currentPw, u.password_hash)) {
      return res.status(400).json({ detail: "Current password is incorrect." });
    }
    if (nextPw.length < 8) {
      return res.status(400).json({ detail: "New password must be at least 8 characters." });
    }
    u.password_hash = hashPassword(nextPw);
    u.must_change_password = false;
    logAudit(u.id, "password_changed", { user: u.username });
    return res.json({ ok: true });
  });

  app.get("/api/auth/tools", (req, res) => {
    const u = getRequestUser(req);
    const co = u ? companies.find((c) => c.id === u.company_id) : null;
    const isAdmin = u?.role === "super_admin" || u?.role === "admin";
    const allowedSet = new Set<string>(isAdmin ? ALL_TOOLS : co?.tool_access || ALL_TOOLS);
    const list = ALL_TOOLS.map((id) => ({
      id,
      name:
        toolLabels[id] ||
        id
          .replace(/^pdf:/, "")
          .replace(/-/g, " ")
          .replace(/\b\w/g, (c) => c.toUpperCase()),
      allowed: allowedSet.has(id),
    }));
    res.json({ tools: list });
  });

  // ---- Admin Console ----
  app.get("/api/auth/admin/overview", (req, res) => {
    const u = getRequestUser(req);
    if (!u) return res.status(401).json({ detail: "Not authenticated" });
    const enrichedCompanies = companies.map((c) => ({
      ...c,
      user_count: users.filter((usr) => usr.company_id === c.id).length,
    }));
    res.json({
      counts: {
        users: users.length,
        companies: companies.length,
        plans: plans.length,
        stored_files: storedFiles.size,
      },
      tools: ALL_TOOLS,
      labels: toolLabels,
      watermark: watermarkSettings,
      companies: enrichedCompanies,
      plans,
      plan_requests: planRequests,
      logs: auditLogs.slice(0, 50),
      login_history: loginHistory.slice(0, 50),
    });
  });

  app.get("/api/auth/admin/users", (req, res) => {
    const u = getRequestUser(req);
    if (!u) return res.status(401).json({ detail: "Not authenticated" });
    res.json({ users: users.map(serializeUser) });
  });

  app.post("/api/auth/admin/users", (req, res) => {
    const actor = getRequestUser(req);
    if (!actor) return res.status(401).json({ detail: "Not authenticated" });
    const username = String(req.body?.username || "").trim().toLowerCase();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const fullName = String(req.body?.full_name || "").trim();
    const role = String(req.body?.role || "employee");
    const rawPw = String(req.body?.password || "").trim();
    if (!username || !email || !fullName) {
      return res.status(400).json({ detail: "Username, email, and full name are required." });
    }
    if (users.some((x) => x.username.toLowerCase() === username || x.email.toLowerCase() === email)) {
      return res.status(409).json({ detail: "Username or email already exists." });
    }
    const tempPw = rawPw || makeTempPassword();
    const created: UserRecord = {
      id: uid(),
      company_id: defaultCompanyId,
      username,
      email,
      full_name: fullName,
      password_hash: hashPassword(tempPw),
      role,
      status: "active",
      must_change_password: !rawPw,
      failed_login_attempts: 0,
      locked_until: null,
      last_login: null,
      created_at: nowIso(),
    };
    users.unshift(created);
    logAudit(actor.id, "user_created", { username, role });
    broadcastSync("users", "created", actor.full_name);
    return res.json({ user: serializeUser(created), temporary_password: rawPw ? undefined : tempPw });
  });

  app.post("/api/auth/admin/users/:uid/unlock", (req, res) => {
    const target = users.find((x) => x.id === req.params.uid);
    if (!target) return res.status(404).json({ detail: "User not found." });
    target.locked_until = null;
    target.failed_login_attempts = 0;
    return res.json({ ok: true });
  });

  app.post("/api/auth/admin/users/:uid/reset-password", (req, res) => {
    const actor = getRequestUser(req);
    const target = users.find((x) => x.id === req.params.uid);
    if (!target) return res.status(404).json({ detail: "User not found." });
    const tempPw = makeTempPassword();
    target.password_hash = hashPassword(tempPw);
    target.must_change_password = true;
    logAudit(actor?.id || null, "password_reset", { target: target.username });
    return res.json({ temporary_password: tempPw });
  });

  app.post("/api/auth/admin/companies", (req, res) => {
    const actor = getRequestUser(req);
    if (!actor) return res.status(401).json({ detail: "Not authenticated" });
    const name = String(req.body?.name || "").trim();
    const adminName = String(req.body?.admin_name || "").trim();
    const adminEmail = String(req.body?.admin_email || "").trim().toLowerCase();
    if (!name || !adminName || !adminEmail) {
      return res.status(400).json({ detail: "Company name, admin name, and admin email are required." });
    }
    const planObj = plans.find((p) => p.id === req.body?.plan_id) || null;
    const cid = uid();
    const co = {
      id: cid,
      name,
      plan_id: planObj?.id || null,
      plan_name: planObj?.name || null,
      max_users: Number(req.body?.max_users || planObj?.max_users || 6),
      tool_access: Array.isArray(req.body?.tool_access) && req.body.tool_access.length
        ? req.body.tool_access
        : planObj?.tool_access || [...ALL_TOOLS],
      status: "active",
      created_at: nowIso(),
    };
    companies.unshift(co);
    const tempPw = makeTempPassword();
    users.unshift({
      id: uid(),
      company_id: cid,
      username: adminEmail.split("@")[0],
      email: adminEmail,
      full_name: adminName,
      password_hash: hashPassword(tempPw),
      role: "company_admin",
      status: "active",
      must_change_password: true,
      failed_login_attempts: 0,
      locked_until: null,
      last_login: null,
      created_at: nowIso(),
    });
    logAudit(actor.id, "company_created", { name });
    broadcastSync("companies", "created", actor.full_name);
    return res.json({ company: co, temporary_password: tempPw });
  });

  app.patch("/api/auth/admin/companies/:cid", (req, res) => {
    const actor = getRequestUser(req);
    const co = companies.find((c) => c.id === req.params.cid);
    if (!co) return res.status(404).json({ detail: "Company not found." });
    Object.assign(co, req.body);
    if (co.plan_id) {
      const p = plans.find((x) => x.id === co.plan_id);
      co.plan_name = p?.name || null;
    } else {
      co.plan_name = null;
    }
    logAudit(actor?.id || null, "company_updated", { id: co.id, name: co.name });
    broadcastSync("companies", "updated", actor?.full_name || "Admin");
    return res.json({ ok: true, company: co });
  });

  app.post("/api/auth/admin/plans", (req, res) => {
    const p = { id: uid(), ...req.body };
    plans.unshift(p);
    return res.json({ ok: true, plan: p });
  });

  app.patch("/api/auth/admin/plans/:pid", (req, res) => {
    const p = plans.find((x) => x.id === req.params.pid);
    if (!p) return res.status(404).json({ detail: "Plan not found." });
    Object.assign(p, req.body);
    return res.json({ ok: true, plan: p });
  });

  app.put("/api/auth/admin/tool-labels", (req, res) => {
    const actor = getRequestUser(req);
    if (req.body?.labels && typeof req.body.labels === "object") {
      Object.assign(toolLabels, req.body.labels);
    }
    logAudit(actor?.id || null, "tool_labels_updated", toolLabels);
    broadcastSync("settings", "updated", actor?.full_name || "Admin");
    return res.json({ ok: true });
  });

  app.put("/api/auth/admin/watermark", (req, res) => {
    const actor = getRequestUser(req);
    watermarkSettings = { ...watermarkSettings, ...req.body };
    logAudit(actor?.id || null, "watermark_updated", watermarkSettings);
    broadcastSync("settings", "updated", actor?.full_name || "Admin");
    return res.json({ ok: true });
  });

  app.patch("/api/auth/admin/plan-requests/:rid", (req, res) => {
    const r = planRequests.find((x) => x.id === req.params.rid);
    if (!r) return res.status(404).json({ detail: "Request not found." });
    r.status = req.body?.status || r.status;
    return res.json({ ok: true });
  });

  // ---- Company Console ----
  app.get("/api/auth/company/overview", (req, res) => {
    const u = getRequestUser(req);
    if (!u) return res.status(401).json({ detail: "Not authenticated" });
    const co = companies.find((c) => c.id === u.company_id) || companies[0] || null;
    const members = users
      .filter((x) => !co || x.company_id === co.id)
      .map(serializeUser);
    res.json({ company: co, members, plans, logs: auditLogs.slice(0, 20), plan_requests: planRequests });
  });

  app.patch("/api/auth/company/profile", (req, res) => {
    const u = getRequestUser(req);
    const co = companies.find((c) => c.id === u?.company_id) || companies[0];
    if (co && req.body?.name) co.name = String(req.body.name).trim();
    return res.json({ ok: true });
  });

  app.post("/api/auth/company/users", (req, res) => {
    const u = getRequestUser(req);
    if (!u) return res.status(401).json({ detail: "Not authenticated" });
    const email = String(req.body?.email || "").trim().toLowerCase();
    const fullName = String(req.body?.full_name || "").trim();
    if (!email || !fullName) return res.status(400).json({ detail: "Name and email are required." });
    const tempPw = makeTempPassword();
    const created: UserRecord = {
      id: uid(),
      company_id: u.company_id || defaultCompanyId,
      username: email.split("@")[0],
      email,
      full_name: fullName,
      password_hash: hashPassword(tempPw),
      role: "employee",
      status: "active",
      must_change_password: true,
      failed_login_attempts: 0,
      locked_until: null,
      last_login: null,
      created_at: nowIso(),
    };
    users.unshift(created);
    return res.json({ user_id: created.id, email, temporary_password: tempPw });
  });

  app.patch("/api/auth/company/users/:uid", (req, res) => {
    const target = users.find((x) => x.id === req.params.uid);
    if (!target) return res.status(404).json({ detail: "Member not found." });
    if (req.body?.status) target.status = req.body.status;
    return res.json({ ok: true });
  });

  // ---- Backups ----
  app.get("/api/admin/backups", (_req, res) => {
    res.json({
      backup_dir: "LoveneetSuite_Data/Backups (in-memory)",
      free_gb: 24.5,
      backups,
    });
  });

  app.post("/api/admin/backups/run", (req, res) => {
    const actor = getRequestUser(req);
    const b = {
      id: uid(),
      filename: `loveneet_backup_${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
      created_at: nowIso(),
      status: "completed",
      verified: true,
      size_bytes: 16384 + storedFiles.size * 1024,
      trigger_type: "manual",
    };
    backups.unshift(b);
    logAudit(actor?.id || null, "backup_created", { filename: b.filename });
    res.json({ ok: true, backup: b });
  });

  app.post("/api/admin/backups/restore", (req, res) => {
    const actor = getRequestUser(req);
    const b = backups.find((x) => x.id === req.body?.backup_id);
    if (!b) return res.status(404).json({ detail: "Backup not found." });
    logAudit(actor?.id || null, "backup_restored", { filename: b.filename });
    res.json({ ok: true });
  });

  // ---- Central File Storage (/api/files/*) ----
  app.get("/api/files/layout", (_req, res) => {
    res.json({
      data_root: "LoveneetSuite_Data (In-Memory Vault)",
      categories: ["Documents", "Product_Images", "Customer_Files", "Company_Reports", "Exports"],
    });
  });

  app.get("/api/files", (req, res) => {
    const category = String(req.query.category || "");
    const q = String(req.query.q || "").trim().toLowerCase();
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 25)));
    const offset = Math.max(0, Number(req.query.offset || 0));

    let items = Array.from(storedFiles.values()).sort((a, b) =>
      b.created_at.localeCompare(a.created_at)
    );
    if (category && category !== "ALL") {
      items = items.filter((f) => f.category === category);
    }
    if (q) {
      items = items.filter((f) => f.original_name.toLowerCase().includes(q));
    }
    const total = items.length;
    const pageItems = items.slice(offset, offset + limit).map(({ buffer: _buf, ...meta }) => meta);
    res.json({ files: pageItems, total });
  });

  app.post("/api/files/upload", upload.single("file"), (req, res) => {
    const actor = getRequestUser(req);
    const file = req.file;
    if (!file) return res.status(400).json({ detail: "No file uploaded." });
    const category = String(req.body?.category || "Documents");
    const rec: StoredFile = {
      id: uid(),
      original_name: file.originalname || "uploaded_file",
      category,
      mime_type: file.mimetype || "application/octet-stream",
      size_bytes: file.size,
      created_at: nowIso(),
      uploaded_by: actor?.username || "admin",
      buffer: file.buffer,
    };
    storedFiles.set(rec.id, rec);
    broadcastSync("files", "uploaded", actor?.full_name || "Admin");
    const { buffer: _b, ...meta } = rec;
    res.json({ ok: true, file: meta });
  });

  app.get("/api/files/:id/preview", (req, res) => {
    const f = storedFiles.get(req.params.id);
    if (!f) return res.status(404).json({ detail: "File not found." });
    res.setHeader("Content-Type", f.mime_type);
    res.setHeader("Content-Disposition", `inline; filename="${f.original_name.replace(/"/g, "_")}"`);
    res.send(f.buffer);
  });

  app.get("/api/files/:id/download", (req, res) => {
    const f = storedFiles.get(req.params.id);
    if (!f) return res.status(404).json({ detail: "File not found." });
    res.setHeader("Content-Type", f.mime_type);
    res.setHeader("Content-Disposition", `attachment; filename="${f.original_name.replace(/"/g, "_")}"`);
    res.send(f.buffer);
  });

  app.delete("/api/files/:id", (req, res) => {
    const actor = getRequestUser(req);
    if (!storedFiles.has(req.params.id)) {
      return res.status(404).json({ detail: "File not found." });
    }
    storedFiles.delete(req.params.id);
    broadcastSync("files", "deleted", actor?.full_name || "Admin");
    res.json({ ok: true });
  });

  // ---- Image Extractor Pro (wired natively to Node.js NativeImageExtractorService) ----
  app.get("/api/image-extractor/history", (_req, res) => {
    res.json({ history: extractorHistory });
  });

  app.post("/api/image-extractor/sessions/inspect-upload", upload.array("files"), (req, res) => {
    try {
      const files = (req.files as Express.Multer.File[]) || [];
      if (!files.length) return res.status(400).json({ detail: "Please upload at least one Excel or PowerPoint file." });
      const payload = files.map((f) => ({
        name: f.originalname,
        dataBase64: f.buffer.toString("base64"),
      }));
      const result = imageExtractorService.startInspectJob(payload);
      return res.json(result);
    } catch (err: any) {
      return res.status(500).json({ detail: err?.message || "Failed to inspect files." });
    }
  });

  app.get("/api/image-extractor/jobs/:jobId", (req, res) => {
    const job = imageExtractorService.getJob(req.params.jobId);
    if (!job) return res.status(404).json({ detail: "Job not found." });
    return res.json(job);
  });

  app.post("/api/image-extractor/jobs/:jobId/cancel", (req, res) => {
    const ok = imageExtractorService.cancelJob(req.params.jobId);
    return res.json({ ok });
  });

  app.post("/api/image-extractor/sessions/:sessionId/extract", (req, res) => {
    try {
      const settings = { ...(req.body || {}), save_to_disk: false, build_zip: true };
      const result = imageExtractorService.startExtractionJob(req.params.sessionId, settings);
      extractorHistory.unshift({
        id: uid(),
        session_id: req.params.sessionId,
        source_files: [],
        destination_folder: "Browser ZIP Download",
        total_files: 1,
        total_detected: settings.selected_ids?.length || 0,
        total_extracted: settings.selected_ids?.length || 0,
        duplicates_skipped: 0,
        errors_count: 0,
        created_at: nowIso(),
      });
      return res.json(result);
    } catch (err: any) {
      return res.status(500).json({ detail: err?.message || "Extraction failed." });
    }
  });

  app.get("/api/image-extractor/sessions/:sessionId/:kind/:imageId", async (req, res) => {
    try {
      const kind = req.params.kind === "thumbnail" ? "thumb" : "original";
      const dataUrl = await imageExtractorService.getMediaDataUrl(
        req.params.sessionId,
        req.params.imageId,
        kind
      );
      if (!dataUrl) return res.status(404).json({ detail: "Image not found." });
      const match = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
      if (!match) return res.status(404).json({ detail: "Invalid image data." });
      res.setHeader("Content-Type", match[1]);
      return res.send(Buffer.from(match[2], "base64"));
    } catch (err: any) {
      return res.status(500).json({ detail: err?.message || "Failed to read image." });
    }
  });

  app.get("/api/image-extractor/sessions/:sessionId/download-zip", async (req, res) => {
    try {
      const b64 = await imageExtractorService.readZipBase64(req.params.sessionId);
      const buf = Buffer.from(b64, "base64");
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", 'attachment; filename="Image_Extractor_Pro_Export.zip"');
      return res.send(buf);
    } catch (err: any) {
      return res.status(404).json({ detail: err?.message || "ZIP not available." });
    }
  });

  app.post("/api/image-extractor/sessions/:sessionId/report", async (req, res) => {
    try {
      const format = req.body?.format === "csv" ? "csv" : "xlsx";
      const b64 = await imageExtractorService.buildReportBase64(
        req.params.sessionId,
        format,
        req.body?.report_rows || null
      );
      const buf = Buffer.from(b64, "base64");
      res.setHeader(
        "Content-Type",
        format === "csv"
          ? "text/csv;charset=utf-8"
          : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="Image_Extraction_Report.${format}"`
      );
      return res.send(buf);
    } catch (err: any) {
      return res.status(500).json({ detail: err?.message || "Report generation failed." });
    }
  });

  app.post("/api/image-extractor/folders/create", (_req, res) => {
    res.status(501).json({ detail: "Direct local disk folder creation is only available in the Windows Desktop/LAN edition." });
  });

  app.post("/api/image-extractor/folders/open", (_req, res) => {
    res.status(501).json({ detail: "Opening local Explorer folders is only available in the Windows Desktop/LAN edition." });
  });

  // ---- Offline PDF Studio (/api/pdf-tools/*) ----
  const sanitizePdfError = (raw: unknown): string => {
    const msg = raw instanceof Error ? raw.message : String(raw || "PDF operation failed.");
    // Never expose absolute server filesystem paths to clients
    return msg
      .replace(/\/(?:tmp|var|app|usr|home|etc|opt|root)[^\s"')]+/gi, "[local-temp]")
      .replace(/[A-Za-z]:\\[^\s"')]+/g, "[local-path]")
      .slice(0, 320);
  };

  const runMulterFiles = (req: express.Request, res: express.Response): Promise<Express.Multer.File[]> =>
    new Promise((resolve, reject) => {
      upload.array("files", 50)(req, res, (err: any) => {
        if (err) {
          if (err.code === "LIMIT_FILE_SIZE") {
            return reject(new Error("File exceeds the 100 MB per-file upload limit."));
          }
          if (err.code === "LIMIT_FILE_COUNT") {
            return reject(new Error("Too many files in a single batch (max 50 files)."));
          }
          return reject(new Error(err.message || "File upload validation failed."));
        }
        resolve((req.files as Express.Multer.File[]) || []);
      });
    });

  app.get("/api/pdf-tools/engines", async (req, res) => {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ detail: "Authentication required." });
    try {
      const status = await getLocalEnginesStatus();
      return res.json(status);
    } catch (err) {
      return res.status(500).json({ detail: sanitizePdfError(err) });
    }
  });

  app.get("/api/pdf-tools/activity", (req, res) => {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ detail: "Authentication required." });
    return res.json({ logs: getPdfActivityLogs() });
  });

  app.post("/api/pdf-tools/inspect", async (req, res) => {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ detail: "Authentication required." });
    const started = Date.now();
    try {
      const rawFiles = await runMulterFiles(req, res);
      if (!rawFiles.length) return res.status(400).json({ detail: "Upload a PDF document to inspect." });
      let options: Record<string, any> = {};
      if (req.body?.options) {
        try {
          options = JSON.parse(String(req.body.options));
        } catch {
          return res.status(400).json({ detail: "Invalid JSON options payload." });
        }
      }
      const docs: UploadedDoc[] = rawFiles.map((f) => ({
        originalName: f.originalname || "document.pdf",
        safeName: sanitizeFilename(f.originalname || "document.pdf", "document.pdf"),
        mimeType: f.mimetype || "application/pdf",
        buffer: f.buffer,
      }));
      const result = await executePdfTool("inspect", docs, options);
      recordPdfActivity({
        tool: "inspect",
        actor: user.username,
        fileCount: docs.length,
        inputBytes: docs.reduce((s, d) => s + d.buffer.length, 0),
        outputBytes: JSON.stringify(result.json || {}).length,
        durationMs: Date.now() - started,
        status: "success",
      });
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.json(result.json);
    } catch (err) {
      const cleanErr = sanitizePdfError(err);
      recordPdfActivity({
        tool: "inspect",
        actor: user.username,
        fileCount: 0,
        inputBytes: 0,
        outputBytes: 0,
        durationMs: Date.now() - started,
        status: "error",
        errorSummary: cleanErr,
      });
      return res.status(400).json({ detail: cleanErr });
    }
  });

  app.post("/api/pdf-tools/:tool", async (req, res) => {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ detail: "Authentication required." });

    const tool = String(req.params.tool || "").trim().toLowerCase();
    if (!PDF_STUDIO_TOOL_SET.has(tool)) {
      return res.status(404).json({ detail: `Unknown PDF Studio tool "${tool}".` });
    }

    // Enforce company/user RBAC tool access
    const isAdmin = user.role === "super_admin" || user.role === "admin";
    if (!isAdmin) {
      const co = companies.find((c) => c.id === user.company_id);
      const allowed: string[] = Array.isArray(co?.tool_access) ? co.tool_access : [];
      if (!allowed.includes(`pdf:${tool}`) && !allowed.includes("pdf-studio")) {
        return res.status(403).json({ detail: "Your account does not have permission to use this PDF Studio tool." });
      }
    }

    const started = Date.now();
    let inputBytes = 0;
    let fileCount = 0;

    try {
      const rawFiles = await runMulterFiles(req, res);
      if (!rawFiles.length) {
        return res.status(400).json({ detail: "Select at least one file to process." });
      }

      let options: Record<string, any> = {};
      if (req.body?.options) {
        try {
          const parsed = JSON.parse(String(req.body.options));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            options = parsed;
          }
        } catch {
          return res.status(400).json({ detail: "Invalid tool options format." });
        }
      }

      const docs: UploadedDoc[] = rawFiles.map((f) => ({
        originalName: f.originalname || "document",
        safeName: sanitizeFilename(f.originalname || "document", "document"),
        mimeType: f.mimetype || "application/octet-stream",
        buffer: f.buffer,
      }));
      fileCount = docs.length;
      inputBytes = docs.reduce((acc, d) => acc + d.buffer.length, 0);

      // Enforce per-request processing timeout (120s)
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Processing timed out after 120 seconds.")), 120_000)
      );
      const result = await Promise.race([executePdfTool(tool, docs, options), timeoutPromise]);

      const safeOutName = sanitizeFilename(result.filename, `${tool}_output.pdf`);
      const outBuf =
        result.kind === "binary" && result.buffer
          ? result.buffer
          : Buffer.from(JSON.stringify(result.json ?? {}, null, 2), "utf-8");

      // Optional save copy to Central File Storage (Exports vault) without touching originals
      let savedFileId = "";
      if (options.saveToVault === true) {
        const rec: StoredFile = {
          id: uid(),
          original_name: safeOutName,
          category: String(options.vaultCategory || "Exports"),
          mime_type: result.contentType,
          size_bytes: outBuf.length,
          created_at: nowIso(),
          uploaded_by: user.username,
          buffer: outBuf,
        };
        storedFiles.set(rec.id, rec);
        savedFileId = rec.id;
        broadcastSync("files", "uploaded", user.full_name);
      }

      recordPdfActivity({
        tool,
        actor: user.username,
        fileCount,
        inputBytes,
        outputBytes: outBuf.length,
        durationMs: Date.now() - started,
        status: "success",
      });
      logAudit(user.id, "pdf_studio_tool", { tool, fileCount, outputBytes: outBuf.length });

      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-PDF-Output-Filename", safeOutName);
      if (savedFileId) res.setHeader("X-Vault-File-Id", savedFileId);
      if (result.headers) {
        for (const [k, v] of Object.entries(result.headers)) {
          res.setHeader(k, String(v).replace(/[\r\n]/g, ""));
        }
      }

      if (result.kind === "json") {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        return res.json(result.json);
      }

      res.setHeader("Content-Type", result.contentType);
      res.setHeader("Content-Disposition", `attachment; filename="${safeOutName}"`);
      return res.send(outBuf);
    } catch (err) {
      const cleanErr = sanitizePdfError(err);
      recordPdfActivity({
        tool,
        actor: user.username,
        fileCount,
        inputBytes,
        outputBytes: 0,
        durationMs: Date.now() - started,
        status: "error",
        errorSummary: cleanErr,
      });
      return res.status(400).json({ detail: cleanErr });
    }
  });

  // ---- Windows Desktop Installer (.exe) & In-App Update Center (/api/desktop-release/*) ----
  const GITHUB_OWNER = "loveneeta";
  const GITHUB_REPO = "LoveneetSuite";
  const GITHUB_RELEASE_PAGE = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
  const GITHUB_DIRECT_EXE_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest/download/LoveneetSuite-Setup.exe`;

  const readCurrentAppVersion = (): string => {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(FRONTEND_DIR, "package.json"), "utf-8"));
      return typeof pkg?.version === "string" ? pkg.version : "2.0.0";
    } catch {
      return "2.0.0";
    }
  };

  interface HostedWindowsInstaller {
    filename: string;
    version: string;
    sizeBytes: number;
    sha256: string;
    uploadedAt: string;
    uploadedBy: string;
    source: "lan-upload" | "local-build";
    buffer?: Buffer;
    diskPath?: string;
  }

  let uploadedWindowsInstaller: HostedWindowsInstaller | null = null;

  const resolveLocalWindowsInstaller = (): HostedWindowsInstaller | null => {
    if (uploadedWindowsInstaller) return uploadedWindowsInstaller;
    const fixedCandidates = [
      path.join(__dirname, "releases", "LoveneetSuite-Setup.exe"),
      path.join(__dirname, "MASTER", "dist-electron", "LoveneetSuite-Setup.exe"),
      path.join(__dirname, "dist-electron", "LoveneetSuite-Setup.exe"),
    ];
    for (const candidate of fixedCandidates) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          const stat = fs.statSync(candidate);
          const buf = fs.readFileSync(candidate);
          if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
            const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
            return {
              filename: "LoveneetSuite-Setup.exe",
              version: readCurrentAppVersion(),
              sizeBytes: stat.size,
              sha256,
              uploadedAt: stat.mtime.toISOString(),
              uploadedBy: "Local Build",
              source: "local-build",
              diskPath: candidate,
            };
          }
        }
      } catch {
        // ignore unreadable paths
      }
    }
    return null;
  };

  const uploadExe = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 250 * 1024 * 1024, files: 1 },
  });

  app.get("/api/desktop-release/status", async (req, res) => {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ detail: "Authentication required." });

    const appVersion = readCurrentAppVersion();
    const local = resolveLocalWindowsInstaller();
    const localMeta = local
      ? {
          filename: local.filename,
          version: local.version,
          sizeBytes: local.sizeBytes,
          sha256: local.sha256,
          uploadedAt: local.uploadedAt,
          uploadedBy: local.uploadedBy,
          source: local.source,
          downloadPath: "/api/desktop-release/download",
        }
      : null;

    let githubRelease: {
      checked: boolean;
      available: boolean;
      tagName?: string;
      name?: string;
      publishedAt?: string;
      notes?: string;
      exeName?: string;
      exeSizeBytes?: number;
      exeDownloadUrl?: string;
      releaseUrl?: string;
      error?: string;
    } | null = null;

    if (String(req.query.checkGithub || "") === "1") {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const ghRes = await fetch(
          `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`,
          {
            signal: controller.signal,
            headers: {
              Accept: "application/vnd.github+json",
              "User-Agent": "LoveneetSuite-Updater",
            },
          }
        );
        clearTimeout(timer);
        if (ghRes.ok) {
          const data: any = await ghRes.json();
          const exeAsset = Array.isArray(data?.assets)
            ? data.assets.find((a: any) => /\.exe$/i.test(String(a?.name || "")))
            : null;
          githubRelease = {
            checked: true,
            available: Boolean(exeAsset || data?.tag_name),
            tagName: String(data?.tag_name || ""),
            name: String(data?.name || data?.tag_name || ""),
            publishedAt: String(data?.published_at || ""),
            notes: String(data?.body || "").slice(0, 2000),
            exeName: exeAsset ? String(exeAsset.name) : "LoveneetSuite-Setup.exe",
            exeSizeBytes: exeAsset ? Number(exeAsset.size || 0) : undefined,
            exeDownloadUrl: exeAsset ? String(exeAsset.browser_download_url) : GITHUB_DIRECT_EXE_URL,
            releaseUrl: String(data?.html_url || GITHUB_RELEASE_PAGE),
          };
        } else if (ghRes.status === 404) {
          githubRelease = {
            checked: true,
            available: false,
            error: "No GitHub Release has been published yet. Push tag v2.0.0 to trigger the Windows EXE workflow.",
          };
        } else {
          githubRelease = {
            checked: true,
            available: false,
            error: `GitHub Releases returned HTTP ${ghRes.status}.`,
          };
        }
      } catch {
        githubRelease = {
          checked: true,
          available: false,
          error: "Offline or unable to reach GitHub Releases. Use the local LAN installer when internet is disconnected.",
        };
      }
    }

    return res.json({
      appVersion,
      githubRepo: `${GITHUB_OWNER}/${GITHUB_REPO}`,
      githubReleasePageUrl: GITHUB_RELEASE_PAGE,
      githubDirectExeUrl: GITHUB_DIRECT_EXE_URL,
      localInstaller: localMeta,
      githubRelease,
    });
  });

  app.post("/api/desktop-release/upload", (req, res) => {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ detail: "Authentication required." });
    if (user.role !== "super_admin" && user.role !== "admin") {
      return res.status(403).json({ detail: "Only administrators can publish a Windows installer to the LAN server." });
    }

    uploadExe.single("installer")(req, res, (err: any) => {
      if (err) {
        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(400).json({ detail: "Installer exceeds the 250 MB upload limit." });
        }
        return res.status(400).json({ detail: err.message || "Installer upload failed." });
      }

      const file = req.file;
      if (!file || !file.buffer?.length) {
        return res.status(400).json({ detail: "Select a Windows .exe installer file to upload." });
      }
      const safeName = sanitizeFilename(file.originalname || "LoveneetSuite-Setup.exe", "LoveneetSuite-Setup.exe");
      if (!safeName.toLowerCase().endsWith(".exe")) {
        return res.status(400).json({ detail: "Only Windows .exe installer files are accepted." });
      }
      // Verify Windows PE executable magic bytes ('MZ')
      if (file.buffer.length < 64 || file.buffer[0] !== 0x4d || file.buffer[1] !== 0x5a) {
        return res.status(400).json({ detail: "Invalid Windows executable: file does not contain a valid PE (MZ) header." });
      }

      const rawVersion = String(req.body?.version || readCurrentAppVersion()).trim();
      const safeVersion = /^[0-9A-Za-z._-]{1,24}$/.test(rawVersion) ? rawVersion : readCurrentAppVersion();
      const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");

      uploadedWindowsInstaller = {
        filename: "LoveneetSuite-Setup.exe",
        version: safeVersion,
        sizeBytes: file.buffer.length,
        sha256,
        uploadedAt: nowIso(),
        uploadedBy: user.username,
        source: "lan-upload",
        buffer: file.buffer,
      };

      logAudit(user.id, "windows_installer_published", {
        version: safeVersion,
        sizeBytes: file.buffer.length,
        sha256: sha256.slice(0, 16),
      });
      broadcastSync("desktop_release", `v${safeVersion} published`, user.full_name);

      return res.json({
        ok: true,
        localInstaller: {
          filename: uploadedWindowsInstaller.filename,
          version: uploadedWindowsInstaller.version,
          sizeBytes: uploadedWindowsInstaller.sizeBytes,
          sha256: uploadedWindowsInstaller.sha256,
          uploadedAt: uploadedWindowsInstaller.uploadedAt,
          uploadedBy: uploadedWindowsInstaller.uploadedBy,
          source: uploadedWindowsInstaller.source,
          downloadPath: "/api/desktop-release/download",
        },
      });
    });
  });

  app.get("/api/desktop-release/download", (req, res) => {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ detail: "Authentication required." });

    const local = resolveLocalWindowsInstaller();
    if (!local) {
      return res.status(404).json({
        detail: "No local Windows .exe installer is hosted on this server yet. Download the latest release from GitHub Releases or upload a built LoveneetSuite-Setup.exe as an admin.",
      });
    }

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Installer-Version", local.version.replace(/[\r\n]/g, ""));
    res.setHeader("X-SHA256", local.sha256);
    res.setHeader("Content-Type", "application/vnd.microsoft.portable-executable");
    res.setHeader("Content-Disposition", 'attachment; filename="LoveneetSuite-Setup.exe"');

    if (local.buffer) {
      return res.send(local.buffer);
    }
    if (local.diskPath && fs.existsSync(local.diskPath)) {
      return res.sendFile(local.diskPath);
    }
    return res.status(404).json({ detail: "Installer file is no longer available on disk." });
  });

  app.post("/api/ppt-export", (_req, res) => {
    res.status(501).json({
      detail: "PowerPoint slide-to-image rendering requires LibreOffice on the server. Use Excel to Catalogue PPT or PPT to Excel with Images for browser-native PowerPoint workflows.",
    });
  });

  app.post("/api/organize", (_req, res) => {
    res.status(501).json({
      detail: "Server-side Python Image Organizer is not yet migrated to Node.js.",
    });
  });

  app.post("/api/convert", (_req, res) => {
    res.status(501).json({
      detail: "Use the built-in browser PDF & Image Converter tab for instant local conversions.",
    });
  });

  app.use("/api/collector", (_req, res) => {
    res.status(501).json({
      detail: "Server local-disk File Collector scanning requires the local desktop/LAN backend. Use the Browser Folder mode inside File Collector.",
    });
  });

  // Catch-all for unknown /api routes
  app.use("/api", (_req, res) => {
    res.status(404).json({ detail: "API route not found." });
  });

  // ---------------------------------------------------------------------------
  // Frontend Delivery (Vite Middleware in Dev / Static Build in Production)
  // ---------------------------------------------------------------------------
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      configFile: path.resolve(FRONTEND_DIR, "vite.config.js"),
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    if (fs.existsSync(DIST_DIR)) {
      app.use(express.static(DIST_DIR));
      app.use((req, res, next) => {
        if (req.method !== "GET" || req.path.startsWith("/api")) return next();
        return res.sendFile(path.join(DIST_DIR, "index.html"));
      });
    } else {
      app.use((_req, res) => {
        res.status(503).send("Frontend build not found. Run `npm run build` first.");
      });
    }
  }

  server.listen(PORT, HOST, () => {
    console.log(`[Loveneet Suite] Server running on http://${HOST}:${PORT} (${IS_PROD ? "production" : "development"})`);
  });
}

startServer().catch((err) => {
  console.error("[Loveneet Suite] Failed to start server:", err);
  process.exit(1);
});
