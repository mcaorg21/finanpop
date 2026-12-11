import "dotenv/config";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { setCookie, getCookie, deleteCookie } from "hono/cookie";
import pool from "./db.js";
import { hashPassword, verifyPassword } from "./password.js";
import { addInterval, isIsoDay, isMonth, isRepeatFrequency, monthRange, splitCents, todayISO, type RepeatFrequency } from "./lib/money.js";
import crypto, { randomUUID } from "crypto";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import nodemailer from "nodemailer";
import { createTransaction, DUE_DATE_REQUIRED_MESSAGE, insertGroupedTransaction, needsDueDate, resolveDueDate, UPLOADS_DIR } from "./lib/transactions.js";
import { issueSession, peekSessionId, verifySession, SESSION_TTL_SECONDS } from "./lib/session.js";
import { checkTenantRefs } from "./lib/tenant-refs.js";
import { registerIntegrationRoutes } from "./integrations.js";
import { registerWhatsAppRoutes } from "./whatsapp/routes.js";
import { startDailyNotices } from "./whatsapp/daily-notice.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

type Variables = {
  currentUser: UserInfo;
  tenantId: number;
  adminId?: number;
};

const app = new Hono<{ Variables: Variables }>();

type UserInfo = {
  id: number;
  name: string;
  username: string;
  tenant_id: number;
};

const SESSION_COOKIE = "secretaria_session";
const ADMIN_SESSION_COOKIE = "secretaria_admin_session";

// Cookie de sessão assinado (ver lib/session.ts). O id do cookie só serve para achar a conta;
// quem autentica é a assinatura, que depende do hash de senha atual da conta.
const sessionCookieOptions = {
  httpOnly: true,
  path: "/",
  sameSite: "None",
  secure: true,
  maxAge: SESSION_TTL_SECONDS,
} as const;

const getCurrentUser = async (sessionCookie: string | undefined): Promise<UserInfo | null> => {
  const claimedId = peekSessionId("user", sessionCookie);
  if (claimedId === null) return null;
  const { rows } = await pool.query(
    "SELECT id, name, username, tenant_id, password FROM users WHERE id = $1 AND is_active = true",
    [claimedId]
  );
  const row = rows[0];
  if (!row || verifySession("user", sessionCookie, row.password) !== row.id) return null;
  return { id: row.id, name: row.name, username: row.username, tenant_id: row.tenant_id };
};

const authMiddleware = async (c: any, next: any) => {
  const session = getCookie(c, SESSION_COOKIE);
  const user = await getCurrentUser(session);
  if (!user) return c.json({ error: "Não autorizado" }, 401);
  c.set("currentUser", user);
  c.set("tenantId", user.tenant_id);
  await next();
};

const adminAuthMiddleware = async (c: any, next: any) => {
  const session = getCookie(c, ADMIN_SESSION_COOKIE);
  const claimedId = peekSessionId("admin", session);
  if (claimedId === null) return c.json({ error: "Não autorizado" }, 401);
  const { rows } = await pool.query(
    "SELECT id, password FROM admins WHERE id = $1 AND is_active = true",
    [claimedId]
  );
  const admin = rows[0];
  if (!admin || verifySession("admin", session, admin.password) !== admin.id) return c.json({ error: "Não autorizado" }, 401);
  c.set("adminId", admin.id);
  await next();
};

// Duração do período de teste gratuito (dias)
const TRIAL_DAYS = 45;

// Tentativas de senha erradas antes de bloquear a conta
const MAX_LOGIN_ATTEMPTS = 3;

// Email transporter
const getEmailTransporter = () => {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port: parseInt(process.env.SMTP_PORT || "587"),
    secure: false,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
};

// Envia e-mail via Resend (API HTTP, funciona na Railway) ou, sem RESEND_API_KEY, via SMTP.
const sendEmail = async (opts: { to: string; subject: string; html: string; text: string }) => {
  const from = process.env.EMAIL_FROM || process.env.SMTP_FROM || "FinanPOP <noreply@finanpop.com>";
  if (process.env.RESEND_API_KEY) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: [opts.to], subject: opts.subject, html: opts.html, text: opts.text }),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
    return;
  }
  await getEmailTransporter().sendMail({ from, ...opts });
};

// ============ HEALTH ============

app.get("/api/health", (c) => c.json({ status: "ok" }));

// ============ AUTH ============

app.post("/api/auth/login", async (c) => {
  const { username, password } = await c.req.json();
  const { rows } = await pool.query(
    `SELECT u.*, t.subscription_status FROM users u
     JOIN tenants t ON u.tenant_id = t.id
     WHERE u.username = $1 AND u.is_active = true AND t.is_active = true`,
    [username]
  );
  const user = rows[0];
  if (user) {
    if (user.locked_at) {
      return c.json({ error: "Conta bloqueada após 3 tentativas incorretas. Use \"Esqueci minha senha\" para criar uma nova senha.", code: "ACCOUNT_LOCKED" }, 423);
    }
    const { valid, legacy } = await verifyPassword(password, user.password);
    if (!valid) {
      const { rows: upd } = await pool.query(
        `UPDATE users SET failed_attempts = failed_attempts + 1,
           locked_at = CASE WHEN failed_attempts + 1 >= $2 THEN NOW() ELSE NULL END
         WHERE id = $1 RETURNING failed_attempts, locked_at`,
        [user.id, MAX_LOGIN_ATTEMPTS]
      );
      if (upd[0]?.locked_at) {
        return c.json({ error: "Conta bloqueada após 3 tentativas incorretas. Use \"Esqueci minha senha\" para criar uma nova senha.", code: "ACCOUNT_LOCKED" }, 423);
      }
      const left = MAX_LOGIN_ATTEMPTS - (upd[0]?.failed_attempts ?? 0);
      return c.json({ error: `Usuário ou senha inválidos. ${left === 1 ? "Resta 1 tentativa" : `Restam ${left} tentativas`} antes do bloqueio.` }, 401);
    }
    if (user.failed_attempts) await pool.query("UPDATE users SET failed_attempts = 0 WHERE id = $1", [user.id]);
    let passwordHash: string = user.password;
    if (legacy) {
      const newHash = await hashPassword(password);
      await pool.query("UPDATE users SET password = $1 WHERE id = $2", [newHash, user.id]);
      passwordHash = newHash;
    }
    setCookie(c, SESSION_COOKIE, issueSession("user", user.id, passwordHash), sessionCookieOptions);
    return c.json({
      success: true,
      user: {
        id: user.id,
        name: user.name,
        username: user.username,
        tenant_id: user.tenant_id,
        subscription_status: user.subscription_status,
      },
    });
  }
  return c.json({ error: "Usuário ou senha inválidos" }, 401);
});

app.post("/api/auth/send-code", async (c) => {
  const { email } = await c.req.json();
  if (!email || !email.includes("@")) return c.json({ error: "Email inválido" }, 400);

  try {
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + 10);

    await pool.query(
      `INSERT INTO verification_requests (email, code, expires_at, created_at) VALUES ($1, $2, $3, $4)`,
      [email, code, expiresAt.toISOString(), new Date().toISOString()]
    );

    await sendEmail({
      to: email,
      subject: "FinanPOP - Código de Verificação",
      html: `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"></head>
        <body style="margin: 0; padding: 40px 20px; background-color: #f4f4f5; font-family: Arial, sans-serif;">
          <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 8px;">
            <div style="padding: 32px 40px 24px 40px; border-bottom: 1px solid #e4e4e7;">
              <h1 style="margin: 0; font-size: 24px; font-weight: 600; color: #18181b;">Código de Verificação</h1>
            </div>
            <div style="padding: 32px 40px;">
              <p style="margin: 0 0 16px 0; font-size: 16px; line-height: 24px; color: #3f3f46;">
                Seu código de verificação para criar conta no FinanPOP é:
              </p>
              <div style="background-color: #f4f4f5; padding: 20px; border-radius: 8px; text-align: center; margin: 24px 0;">
                <span style="font-size: 32px; font-weight: 700; color: #18181b; letter-spacing: 8px;">${code}</span>
              </div>
              <p style="margin: 0; font-size: 14px; line-height: 20px; color: #71717a;">
                Este código expira em 10 minutos.
              </p>
            </div>
          </div>
        </body>
        </html>
      `,
      text: `Seu código de verificação: ${code}. Expira em 10 minutos.`,
    });

    return c.json({ success: true, message: "Código enviado para seu email" });
  } catch (error: any) {
    console.error("Send code error:", error);
    return c.json({ error: "Erro ao enviar código. Tente novamente." }, 500);
  }
});

app.post("/api/auth/verify-code", async (c) => {
  const { email, code } = await c.req.json();
  if (!email || !code) return c.json({ error: "Email e código são obrigatórios" }, 400);

  try {
    const { rows } = await pool.query(
      `SELECT * FROM verification_requests
       WHERE email = $1 AND code = $2 AND expires_at > $3 AND verified = false
       ORDER BY created_at DESC LIMIT 1`,
      [email, code, new Date().toISOString()]
    );
    if (!rows[0]) return c.json({ error: "Código inválido ou expirado" }, 400);

    await pool.query(`UPDATE verification_requests SET verified = true WHERE id = $1`, [rows[0].id]);
    return c.json({ success: true, message: "Email verificado com sucesso" });
  } catch (error: any) {
    console.error("Verify code error:", error);
    return c.json({ error: "Erro ao verificar código." }, 500);
  }
});

// ============ ADMIN AUTH ============

app.post("/api/admin/login", async (c) => {
  const { email, password } = await c.req.json();
  const { rows } = await pool.query(
    "SELECT * FROM admins WHERE email = $1 AND is_active = true",
    [email]
  );
  const admin = rows[0];
  if (admin) {
    const { valid, legacy } = await verifyPassword(password, admin.password);
    if (!valid) return c.json({ error: "Email ou senha inválidos" }, 401);
    let passwordHash: string = admin.password;
    if (legacy) {
      const newHash = await hashPassword(password);
      await pool.query("UPDATE admins SET password = $1 WHERE id = $2", [newHash, admin.id]);
      passwordHash = newHash;
    }
    setCookie(c, ADMIN_SESSION_COOKIE, issueSession("admin", admin.id, passwordHash), sessionCookieOptions);
    return c.json({ success: true, admin: { id: admin.id, name: admin.name, email: admin.email } });
  }
  return c.json({ error: "Email ou senha inválidos" }, 401);
});

app.post("/api/admin/logout", async (c) => {
  deleteCookie(c, ADMIN_SESSION_COOKIE, { path: "/" });
  return c.json({ success: true });
});

app.get("/api/admin/me", adminAuthMiddleware, async (c) => {
  const adminId = c.get("adminId");
  const { rows } = await pool.query("SELECT id, name, email FROM admins WHERE id = $1", [adminId]);
  if (rows[0]) return c.json(rows[0]);
  return c.json({ error: "Admin não encontrado" }, 404);
});

app.get("/api/admin/tenants", adminAuthMiddleware, async (c) => {
  const { rows } = await pool.query("SELECT * FROM tenants ORDER BY created_at DESC");
  return c.json(rows);
});

app.post("/api/admin/tenants", adminAuthMiddleware, async (c) => {
  const { name, email, company_type, cnpj, subscription_status, subscription_plan, subscription_ends_at, is_active } = await c.req.json();
  if (!name || !email) return c.json({ error: "Nome e email são obrigatórios" }, 400);
  const { rows: exist } = await pool.query("SELECT id FROM tenants WHERE email = $1", [email]);
  if (exist[0]) return c.json({ error: "Este email já está cadastrado" }, 400);
  let endsAt = subscription_ends_at || null;
  const { rows } = await pool.query(
    `INSERT INTO tenants (name, email, company_type, cnpj, subscription_status, subscription_plan, subscription_ends_at, trial_ends_at, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8) RETURNING id`,
    [name, email, company_type || "PJ", cnpj || null, subscription_status || "TRIAL", subscription_plan || "FREE", endsAt, is_active !== false]
  );
  return c.json({ success: true, id: rows[0].id }, 201);
});

app.put("/api/admin/tenants/:id", adminAuthMiddleware, async (c) => {
  const id = c.req.param("id");
  const { subscription_status, subscription_plan, subscription_ends_at, is_active } = await c.req.json();
  await pool.query(
    `UPDATE tenants SET subscription_status = $1, subscription_plan = $2, subscription_ends_at = $3,
     trial_ends_at = $4, is_active = $5, updated_at = NOW() WHERE id = $6`,
    [subscription_status, subscription_plan, subscription_ends_at, subscription_ends_at, is_active, id]
  );
  return c.json({ success: true });
});

app.get("/api/admin/users", adminAuthMiddleware, async (c) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.username, u.is_active, u.tenant_id, u.created_at, t.name as tenant_name
     FROM users u LEFT JOIN tenants t ON u.tenant_id = t.id ORDER BY u.id`
  );
  return c.json(rows);
});

app.post("/api/admin/users", adminAuthMiddleware, async (c) => {
  const { name, username, password, tenant_id, is_active } = await c.req.json();
  if (!name || !username || !password || !tenant_id) {
    return c.json({ error: "Nome, login, senha e licença são obrigatórios" }, 400);
  }
  if (password.length < 6) return c.json({ error: "A senha deve ter no mínimo 6 caracteres" }, 400);
  const { rows: exist } = await pool.query("SELECT id FROM users WHERE username = $1", [username]);
  if (exist[0]) return c.json({ error: "Este login já está em uso" }, 400);
  const { rows } = await pool.query(
    `INSERT INTO users (name, username, password, is_active, tenant_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [name, username, await hashPassword(password), is_active !== false, tenant_id]
  );
  return c.json({ success: true, id: rows[0].id }, 201);
});

app.put("/api/admin/users/:id", adminAuthMiddleware, async (c) => {
  const id = c.req.param("id");
  const { name, username, password, tenant_id, is_active } = await c.req.json();
  if (!name || !username || !tenant_id) return c.json({ error: "Nome, login e licença são obrigatórios" }, 400);
  const { rows: exist } = await pool.query("SELECT id FROM users WHERE username = $1 AND id != $2", [username, id]);
  if (exist[0]) return c.json({ error: "Este login já está em uso" }, 400);
  if (password) {
    if (password.length < 6) return c.json({ error: "A senha deve ter no mínimo 6 caracteres" }, 400);
    await pool.query(
      `UPDATE users SET name=$1, username=$2, password=$3, tenant_id=$4, is_active=$5, updated_at=NOW() WHERE id=$6`,
      [name, username, await hashPassword(password), tenant_id, is_active, id]
    );
  } else {
    await pool.query(
      `UPDATE users SET name=$1, username=$2, tenant_id=$3, is_active=$4, updated_at=NOW() WHERE id=$5`,
      [name, username, tenant_id, is_active, id]
    );
  }
  return c.json({ success: true });
});

// ============ USER AUTH ============

app.post("/api/auth/register", async (c) => {
  const { company_type, company_name, cnpj, admin_name, username, password, email, verification_code } = await c.req.json();

  if (!company_type || !company_name || !admin_name || !username || !password || !email || !verification_code) {
    return c.json({ error: "Todos os campos são obrigatórios" }, 400);
  }
  if (password.length < 6) return c.json({ error: "A senha deve ter no mínimo 6 caracteres" }, 400);
  if (company_type === "PJ" && !cnpj) return c.json({ error: "CNPJ é obrigatório para pessoa jurídica" }, 400);

  const { rows: verRows } = await pool.query(
    `SELECT * FROM verification_requests WHERE email = $1 AND code = $2 AND verified = true AND expires_at > $3 ORDER BY created_at DESC LIMIT 1`,
    [email, verification_code, new Date().toISOString()]
  );
  if (!verRows[0]) return c.json({ error: "Email não verificado. Solicite um novo código." }, 400);
  if (username !== email) return c.json({ error: "O login deve ser o email verificado" }, 400);
  if (email !== verRows[0].email) return c.json({ error: "Email não corresponde ao email verificado" }, 400);

  const { rows: existUser } = await pool.query("SELECT id FROM users WHERE username = $1", [username]);
  if (existUser[0]) return c.json({ error: "Este nome de usuário já está em uso" }, 400);

  const { rows: existEmail } = await pool.query("SELECT id FROM tenants WHERE email = $1", [email]);
  if (existEmail[0]) return c.json({ error: "Este email já está cadastrado" }, 400);

  try {
    const trialEndsAt = new Date();
    trialEndsAt.setDate(trialEndsAt.getDate() + TRIAL_DAYS);

    const { rows: tenantRows } = await pool.query(
      `INSERT INTO tenants (name, email, company_type, cnpj, subscription_status, subscription_plan, trial_ends_at, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [company_name, email, company_type, cnpj || null, "TRIAL", "FREE", trialEndsAt.toISOString(), true]
    );
    const tenantId = tenantRows[0].id;

    await pool.query(
      `INSERT INTO users (name, username, password, is_active, tenant_id) VALUES ($1, $2, $3, $4, $5)`,
      [admin_name, username, await hashPassword(password), true, tenantId]
    );

    return c.json({ success: true, message: "Cadastro realizado com sucesso! Faça login para acessar o sistema." }, 201);
  } catch (error: any) {
    console.error("Registration error:", error);
    return c.json({ error: "Erro ao criar conta. Tente novamente." }, 500);
  }
});

// ---- Recuperação de senha ----
const sha256 = (v: string) => crypto.createHash("sha256").update(v).digest("hex");
const APP_URL = () => (process.env.APP_URL || "https://emprestimofgts.com/app").replace(/\/$/, "");

app.post("/api/auth/forgot-password", async (c) => {
  const { identifier } = await c.req.json().catch(() => ({}));
  const ident = String(identifier ?? "").trim().toLowerCase();
  // Resposta sempre igual, exista a conta ou não (evita enumerar usuários).
  const ok = c.json({ success: true, message: "Se houver uma conta com esses dados, enviamos um link para o e-mail cadastrado." });
  if (!ident) return c.json({ error: "Informe seu e-mail ou usuário" }, 400);

  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.name, u.username, t.email AS tenant_email FROM users u
       JOIN tenants t ON u.tenant_id = t.id
       WHERE u.is_active = true AND t.is_active = true
         AND (LOWER(u.username) = $1 OR (LOWER(t.email) = $1 AND LOWER(u.username) = LOWER(t.email)))
       LIMIT 1`,
      [ident]
    );
    const user = rows[0];
    if (!user) return ok;
    const to = user.username.includes("@") ? user.username : user.tenant_email;
    if (!to) return ok;

    const { rows: recent } = await pool.query(
      "SELECT COUNT(*)::int AS n FROM password_resets WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour'",
      [user.id]
    );
    if (recent[0].n >= 3) return ok;

    const token = crypto.randomBytes(32).toString("hex");
    await pool.query(
      "INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '1 hour')",
      [user.id, sha256(token)]
    );
    const link = `${APP_URL()}/reset-password?token=${token}`;
    await sendEmail({
      to,
      subject: "FinanPOP - Redefinição de senha",
      html: `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
        <body style="margin:0;padding:40px 20px;background-color:#f4f4f5;font-family:Arial,sans-serif;">
          <div style="max-width:600px;margin:0 auto;background-color:#ffffff;border-radius:8px;">
            <div style="padding:32px 40px 24px 40px;border-bottom:1px solid #e4e4e7;">
              <h1 style="margin:0;font-size:24px;font-weight:600;color:#18181b;">Redefinir senha</h1>
            </div>
            <div style="padding:32px 40px;">
              <p style="margin:0 0 16px 0;font-size:16px;line-height:24px;color:#3f3f46;">Olá, ${String(user.name).replace(/[<>&]/g, "")}. Recebemos um pedido para redefinir a senha da sua conta no FinanPOP.</p>
              <p style="margin:24px 0;text-align:center;"><a href="${link}" style="display:inline-block;background-color:#18181b;color:#ffffff;text-decoration:none;padding:14px 28px;border-radius:8px;font-weight:600;">Criar nova senha</a></p>
              <p style="margin:0;font-size:14px;line-height:20px;color:#71717a;">O link vale por 1 hora e só pode ser usado uma vez. Se não foi você, ignore este e-mail: sua senha continua a mesma.</p>
            </div>
          </div>
        </body></html>`,
      text: `Para criar uma nova senha no FinanPOP, acesse: ${link}
O link vale por 1 hora. Se não foi você, ignore este e-mail.`,
    });
  } catch (error) {
    console.error("Forgot password error:", error);
  }
  return ok;
});

app.post("/api/auth/reset-password", async (c) => {
  const { token, password } = await c.req.json().catch(() => ({}));
  if (!token || typeof token !== "string") return c.json({ error: "Link inválido ou expirado" }, 400);
  if (!password || String(password).length < 6) return c.json({ error: "A senha deve ter no mínimo 6 caracteres" }, 400);

  // UPDATE atômico: consome o token uma única vez.
  const { rows } = await pool.query(
    "UPDATE password_resets SET used_at = NOW() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW() RETURNING user_id",
    [sha256(token)]
  );
  if (!rows[0]) return c.json({ error: "Link inválido ou expirado. Solicite um novo." }, 400);

  await pool.query("UPDATE users SET password = $1, failed_attempts = 0, locked_at = NULL WHERE id = $2", [await hashPassword(String(password)), rows[0].user_id]);
  await pool.query("UPDATE password_resets SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL", [rows[0].user_id]);
  return c.json({ success: true, message: "Senha alterada. Faça login com a nova senha." });
});

app.post("/api/auth/logout", async (c) => {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ success: true });
});

app.get("/api/auth/me", authMiddleware, async (c) => {
  const user = c.get("currentUser") as UserInfo;
  const { rows } = await pool.query(
    "SELECT subscription_status, subscription_plan FROM tenants WHERE id = $1",
    [user.tenant_id]
  );
  const tenant = rows[0];
  return c.json({
    id: user.id,
    name: user.name,
    username: user.username,
    tenant_id: user.tenant_id,
    subscription_status: tenant?.subscription_status,
    subscription_plan: tenant?.subscription_plan,
  });
});

app.get("/api/tenant/subscription", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { rows } = await pool.query(
    "SELECT name, company_type, cnpj, subscription_status, subscription_plan, trial_ends_at, subscription_ends_at FROM tenants WHERE id = $1",
    [tenantId]
  );
  const tenant = rows[0];
  if (!tenant) return c.json({ error: "Tenant não encontrado" }, 404);

  const now = new Date();
  let needsUpdate = false;

  if (tenant.subscription_status === "TRIAL" && tenant.trial_ends_at) {
    if (now > new Date(tenant.trial_ends_at)) {
      tenant.subscription_status = "EXPIRED";
      needsUpdate = true;
    }
  } else if (tenant.subscription_status === "ACTIVE" && tenant.subscription_ends_at) {
    if (now > new Date(tenant.subscription_ends_at)) {
      tenant.subscription_status = "EXPIRED";
      needsUpdate = true;
    }
  }

  if (needsUpdate) {
    await pool.query("UPDATE tenants SET subscription_status = $1 WHERE id = $2", ["EXPIRED", tenantId]);
  }

  return c.json(tenant);
});

app.post("/api/tenant/create-payment-link", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const body = (await c.req.json().catch(() => ({}))) as { plan?: string };
  const enterprise = body?.plan === "ENTERPRISE";
  try {
    const response = await fetch("https://api.asaas.com/v3/paymentLinks", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        access_token: process.env.ASAAS_API_KEY || "",
        "User-Agent": "FinanPOP/1.0",
      },
      body: JSON.stringify({
        billingType: "CREDIT_CARD",
        chargeType: "RECURRENT",
        subscriptionCycle: "MONTHLY",
        maxInstallmentCount: 12,
        // O Enterprise leva o prefixo "ENT-" de propósito: /api/payment/callback só entende o id numérico (plano
        // básico) e não pode rebaixar quem pagou o Enterprise. A liberação do Enterprise é feita no painel Admin.
        externalReference: enterprise ? `ENT-${tenantId}` : tenantId.toString(),
        isAddressRequired: false,
        notificationEnabled: true,
        name: enterprise ? "Assinatura FinanPOP Enterprise - Hub Controle Financeiro" : "Assinatura FinanPOP - Hub Controle Financeiro",
        value: enterprise ? 39.9 : 7.9,
      }),
    });
    if (!response.ok) {
      console.error("Asaas API error:", await response.text());
      return c.json({ error: "Erro ao criar link de pagamento" }, 500);
    }
    const data = (await response.json()) as any;
    return c.json({ url: data.url });
  } catch (error) {
    console.error("Error creating payment link:", error);
    return c.json({ error: "Erro ao criar link de pagamento" }, 500);
  }
});

app.post("/api/payment/callback", async (c) => {
  try {
    const body = (await c.req.json()) as any;
    const tenantId = body.externalReference;
    if (!tenantId) return c.json({ error: "Tenant ID não encontrado" }, 400);

    const subscriptionEndsAt = new Date();
    subscriptionEndsAt.setFullYear(subscriptionEndsAt.getFullYear() + 1);

    await pool.query(
      `UPDATE tenants SET subscription_plan = $1, subscription_status = $2, subscription_ends_at = $3 WHERE id = $4`,
      ["BASICO", "ACTIVE", subscriptionEndsAt.toISOString(), tenantId]
    );
    return c.json({ success: true });
  } catch (error) {
    console.error("Error processing payment callback:", error);
    return c.json({ error: "Erro ao processar callback" }, 500);
  }
});

// ============ USERS ============

app.get("/api/users", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { rows: mainRows } = await pool.query(
    "SELECT id FROM users WHERE tenant_id = $1 ORDER BY id ASC LIMIT 1",
    [tenantId]
  );
  const mainUserId = mainRows[0]?.id;
  const { rows } = await pool.query(
    "SELECT id, name, username, is_active, created_at FROM users WHERE tenant_id = $1 ORDER BY name ASC",
    [tenantId]
  );
  return c.json(rows.map((u: any) => ({ ...u, is_main_user: u.id === mainUserId })));
});

app.post("/api/users", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { name, username, password } = await c.req.json();
  if (!name || !username || !password) return c.json({ error: "Nome, login e senha são obrigatórios" }, 400);

  const { rows: existing } = await pool.query(
    "SELECT id FROM users WHERE username = $1 AND tenant_id = $2",
    [username, tenantId]
  );
  if (existing[0]) return c.json({ error: "Este login já está em uso" }, 400);

  const { rows } = await pool.query(
    `INSERT INTO users (name, username, password, tenant_id) VALUES ($1, $2, $3, $4) RETURNING id`,
    [name, username, await hashPassword(password), tenantId]
  );
  return c.json({ id: rows[0].id, success: true }, 201);
});

app.put("/api/users/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { name, username, password, is_active } = await c.req.json();
  if (!name || !username) return c.json({ error: "Nome e login são obrigatórios" }, 400);

  const { rows: existing } = await pool.query(
    "SELECT id FROM users WHERE username = $1 AND id != $2 AND tenant_id = $3",
    [username, id, tenantId]
  );
  if (existing[0]) return c.json({ error: "Este login já está em uso" }, 400);

  if (password) {
    const newHash = await hashPassword(password);
    await pool.query(
      `UPDATE users SET name = $1, username = $2, password = $3, is_active = $4, updated_at = NOW() WHERE id = $5 AND tenant_id = $6`,
      [name, username, newHash, is_active !== false, id, tenantId]
    );
    // A senha faz parte da assinatura da sessão: trocar derruba as sessões abertas da conta.
    // Quem trocou a PRÓPRIA senha recebe um cookie novo para continuar logado.
    const me = c.get("currentUser") as UserInfo;
    if (me.id === Number(id)) setCookie(c, SESSION_COOKIE, issueSession("user", me.id, newHash), sessionCookieOptions);
  } else {
    await pool.query(
      `UPDATE users SET name = $1, username = $2, is_active = $3, updated_at = NOW() WHERE id = $4 AND tenant_id = $5`,
      [name, username, is_active !== false, id, tenantId]
    );
  }
  return c.json({ success: true });
});

app.delete("/api/users/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");

  const { rows: mainRows } = await pool.query(
    "SELECT id FROM users WHERE tenant_id = $1 ORDER BY id ASC LIMIT 1",
    [tenantId]
  );
  if (mainRows[0] && mainRows[0].id === parseInt(id)) {
    return c.json({ error: "Não é possível excluir o usuário principal que criou a conta" }, 400);
  }

  const { rows: countRows } = await pool.query(
    "SELECT COUNT(*) as count FROM users WHERE is_active = true AND tenant_id = $1",
    [tenantId]
  );
  if (parseInt(countRows[0].count) <= 1) {
    return c.json({ error: "Não é possível excluir o último usuário ativo" }, 400);
  }

  await pool.query("DELETE FROM users WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  return c.json({ success: true });
});

// ============ HOMES ============

app.get("/api/homes", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { rows } = await pool.query("SELECT * FROM homes WHERE tenant_id = $1 ORDER BY name ASC", [tenantId]);
  return c.json(rows);
});

app.get("/api/homes/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { rows } = await pool.query("SELECT * FROM homes WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  if (!rows[0]) return c.json({ error: "Centro de Custo não encontrado" }, 404);
  return c.json(rows[0]);
});

app.post("/api/homes", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { name, street, number, complement, neighborhood, city, state, zip, notes } = await c.req.json();
  if (!name) return c.json({ error: "Nome é obrigatório" }, 400);

  const { rows } = await pool.query(
    `INSERT INTO homes (name, street, number, complement, neighborhood, city, state, zip, notes, tenant_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [name, street || null, number || null, complement || null, neighborhood || null, city || null, state || null, zip || null, notes || null, tenantId]
  );
  return c.json({ id: rows[0].id, success: true }, 201);
});

app.put("/api/homes/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { name, street, number, complement, neighborhood, city, state, zip, notes } = await c.req.json();
  if (!name) return c.json({ error: "Nome é obrigatório" }, 400);

  await pool.query(
    `UPDATE homes SET name=$1, street=$2, number=$3, complement=$4, neighborhood=$5, city=$6, state=$7, zip=$8, notes=$9, updated_at=NOW() WHERE id=$10 AND tenant_id=$11`,
    [name, street || null, number || null, complement || null, neighborhood || null, city || null, state || null, zip || null, notes || null, id, tenantId]
  );
  return c.json({ success: true });
});

app.delete("/api/homes/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  await pool.query("DELETE FROM homes WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  return c.json({ success: true });
});

// ============ EMPLOYEES ============

app.get("/api/employees", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { rows } = await pool.query("SELECT * FROM employees WHERE tenant_id = $1 ORDER BY name ASC", [tenantId]);
  return c.json(rows);
});

app.get("/api/employees/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { rows } = await pool.query("SELECT * FROM employees WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  if (!rows[0]) return c.json({ error: "Funcionário não encontrado" }, 404);
  return c.json(rows[0]);
});

app.post("/api/employees", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { name, role, phone, document, notes, is_active, work_schedule, ctps_numero, ctps_serie, admission_date, saturday_schedule, weekly_rest, hours_per_day } = await c.req.json();
  if (!name) return c.json({ error: "Nome é obrigatório" }, 400);

  const { rows } = await pool.query(
    `INSERT INTO employees (name, role, phone, document, notes, is_active, work_schedule, ctps_numero, ctps_serie, admission_date, saturday_schedule, weekly_rest, hours_per_day, tenant_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [name, role || null, phone || null, document || null, notes || null, is_active !== false, work_schedule || null, ctps_numero || null, ctps_serie || null, admission_date || null, saturday_schedule || null, weekly_rest || null, hours_per_day || "8:48:00", tenantId]
  );
  return c.json({ id: rows[0].id, success: true }, 201);
});

app.put("/api/employees/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { name, role, phone, document, notes, is_active, work_schedule, ctps_numero, ctps_serie, admission_date, saturday_schedule, weekly_rest, hours_per_day } = await c.req.json();
  if (!name) return c.json({ error: "Nome é obrigatório" }, 400);

  await pool.query(
    `UPDATE employees SET name=$1, role=$2, phone=$3, document=$4, notes=$5, is_active=$6, work_schedule=$7, ctps_numero=$8, ctps_serie=$9, admission_date=$10, saturday_schedule=$11, weekly_rest=$12, hours_per_day=$13, updated_at=NOW() WHERE id=$14 AND tenant_id=$15`,
    [name, role || null, phone || null, document || null, notes || null, is_active ? true : false, work_schedule || null, ctps_numero || null, ctps_serie || null, admission_date || null, saturday_schedule || null, weekly_rest || null, hours_per_day || "8:48:00", id, tenantId]
  );
  return c.json({ success: true });
});

app.delete("/api/employees/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  await pool.query("UPDATE employees SET is_active = false, updated_at = NOW() WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  return c.json({ success: true });
});

// ============ PIX KEYS ============

// As chaves Pix não carregam tenant confiável (pix_keys.tenant_id ficou com o DEFAULT 1 nos
// inserts antigos): o dono é sempre o do funcionário, então toda rota confere employees.tenant_id.
app.get("/api/employees/:id/pix-keys", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const employeeId = c.req.param("id");
  const { rows } = await pool.query(
    `SELECT p.* FROM pix_keys p JOIN employees e ON e.id = p.employee_id
     WHERE p.employee_id = $1 AND e.tenant_id = $2 ORDER BY p.is_primary DESC, p.id ASC`,
    [employeeId, tenantId]
  );
  return c.json(rows);
});

app.post("/api/employees/:id/pix-keys", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const employeeId = c.req.param("id");
  const { key_type, key_value, is_primary } = await c.req.json();
  if (!key_type || !key_value) return c.json({ error: "Tipo e valor da chave são obrigatórios" }, 400);

  const { rows: emp } = await pool.query("SELECT id FROM employees WHERE id = $1 AND tenant_id = $2", [employeeId, tenantId]);
  if (!emp[0]) return c.json({ error: "Funcionário não encontrado" }, 404);

  if (is_primary) {
    await pool.query("UPDATE pix_keys SET is_primary = false WHERE employee_id = $1", [employeeId]);
  }
  const { rows } = await pool.query(
    `INSERT INTO pix_keys (employee_id, key_type, key_value, is_primary, tenant_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [employeeId, key_type, key_value, is_primary ? true : false, tenantId]
  );
  return c.json({ id: rows[0].id, success: true }, 201);
});

app.put("/api/pix-keys/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { key_type, key_value, is_primary } = await c.req.json();

  const { rows: existing } = await pool.query(
    "SELECT p.employee_id FROM pix_keys p JOIN employees e ON e.id = p.employee_id WHERE p.id = $1 AND e.tenant_id = $2",
    [id, tenantId]
  );
  if (!existing[0]) return c.json({ error: "Chave PIX não encontrada" }, 404);

  if (is_primary) {
    await pool.query("UPDATE pix_keys SET is_primary = false WHERE employee_id = $1", [existing[0].employee_id]);
  }
  await pool.query(
    `UPDATE pix_keys SET key_type=$1, key_value=$2, is_primary=$3, updated_at=NOW() WHERE id=$4`,
    [key_type, key_value, is_primary ? true : false, id]
  );
  return c.json({ success: true });
});

app.delete("/api/pix-keys/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  await pool.query(
    "DELETE FROM pix_keys WHERE id = $1 AND employee_id IN (SELECT id FROM employees WHERE tenant_id = $2)",
    [id, tenantId]
  );
  return c.json({ success: true });
});

// ============ COMPANIES ============

app.get("/api/companies", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { rows } = await pool.query("SELECT * FROM companies WHERE tenant_id = $1 ORDER BY name ASC", [tenantId]);
  return c.json(rows);
});

app.get("/api/companies/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { rows } = await pool.query("SELECT * FROM companies WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  if (!rows[0]) return c.json({ error: "Empresa não encontrada" }, 404);
  return c.json(rows[0]);
});

app.post("/api/companies", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { name, cnpj, phone, email, notes, is_active } = await c.req.json();
  if (!name) return c.json({ error: "Nome é obrigatório" }, 400);

  const { rows } = await pool.query(
    `INSERT INTO companies (name, cnpj, phone, email, notes, is_active, tenant_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [name, cnpj || null, phone || null, email || null, notes || null, is_active !== false, tenantId]
  );
  return c.json({ id: rows[0].id, success: true }, 201);
});

app.put("/api/companies/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { name, cnpj, phone, email, notes, is_active } = await c.req.json();
  if (!name) return c.json({ error: "Nome é obrigatório" }, 400);

  await pool.query(
    `UPDATE companies SET name=$1, cnpj=$2, phone=$3, email=$4, notes=$5, is_active=$6, updated_at=NOW() WHERE id=$7 AND tenant_id=$8`,
    [name, cnpj || null, phone || null, email || null, notes || null, is_active ? true : false, id, tenantId]
  );
  return c.json({ success: true });
});

app.delete("/api/companies/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  await pool.query("DELETE FROM companies WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  return c.json({ success: true });
});

// ============ CATEGORIES ============

app.get("/api/categories", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { rows } = await pool.query("SELECT * FROM categories WHERE tenant_id = $1 ORDER BY kind ASC, name ASC", [tenantId]);
  return c.json(rows);
});

app.get("/api/categories/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { rows } = await pool.query("SELECT * FROM categories WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  if (!rows[0]) return c.json({ error: "Categoria não encontrada" }, 404);
  return c.json(rows[0]);
});

app.post("/api/categories", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { name, kind, notes, parent_id } = await c.req.json();
  if (!name || !kind) return c.json({ error: "Nome e tipo são obrigatórios" }, 400);
  if (kind !== "REVENUE" && kind !== "EXPENSE") return c.json({ error: "Tipo deve ser REVENUE ou EXPENSE" }, 400);
  if (parent_id && (await checkTenantRefs(tenantId, { category_id: parent_id }))) return c.json({ error: "Categoria pai inválida" }, 400);

  const { rows } = await pool.query(
    `INSERT INTO categories (name, kind, notes, parent_id, tenant_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [name, kind, notes || null, parent_id || null, tenantId]
  );
  return c.json({ id: rows[0].id, success: true }, 201);
});

app.put("/api/categories/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { name, kind, notes, parent_id } = await c.req.json();
  if (!name || !kind) return c.json({ error: "Nome e tipo são obrigatórios" }, 400);
  if (parent_id && Number(parent_id) === Number(id)) return c.json({ error: "Uma categoria não pode ser sua própria subcategoria" }, 400);
  if (parent_id && (await checkTenantRefs(tenantId, { category_id: parent_id }))) return c.json({ error: "Categoria pai inválida" }, 400);

  await pool.query(
    `UPDATE categories SET name=$1, kind=$2, notes=$3, parent_id=$4, updated_at=NOW() WHERE id=$5 AND tenant_id=$6`,
    [name, kind, notes || null, parent_id || null, id, tenantId]
  );
  return c.json({ success: true });
});

app.delete("/api/categories/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");

  const { rows: txCheck } = await pool.query(
    "SELECT COUNT(*) as count FROM transactions WHERE category_id = $1 AND tenant_id = $2",
    [id, tenantId]
  );
  if (parseInt(txCheck[0].count) > 0) {
    return c.json({ error: `Não é possível excluir esta categoria pois existem ${txCheck[0].count} lançamento(s) vinculado(s) a ela.` }, 400);
  }

  const { rows: subCheck } = await pool.query(
    `SELECT COUNT(DISTINCT t.id) as count FROM categories c JOIN transactions t ON t.category_id = c.id WHERE c.parent_id = $1 AND c.tenant_id = $2 AND t.tenant_id = $3`,
    [id, tenantId, tenantId]
  );
  if (parseInt(subCheck[0].count) > 0) {
    return c.json({ error: `Não é possível excluir esta categoria pois suas subcategorias possuem ${subCheck[0].count} lançamento(s) vinculado(s).` }, 400);
  }

  await pool.query("DELETE FROM categories WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  return c.json({ success: true });
});

// ============ TRANSACTIONS ============

const TX_DATE_FIELDS = new Set(["date", "due_date", "payment_date"]);

const TX_SORTS: Record<string, string> = {
  date_desc: "t.date DESC, t.id DESC",
  date_asc: "t.date ASC, t.id ASC",
  due_date_asc: "t.due_date ASC NULLS LAST, t.id ASC",
  due_date_desc: "t.due_date DESC NULLS LAST, t.id DESC",
  payment_date_desc: "t.payment_date DESC NULLS LAST, t.id DESC",
  amount_desc: "t.amount DESC, t.id DESC",
  amount_asc: "t.amount ASC, t.id ASC",
  created_desc: "t.created_at DESC, t.id DESC",
};

const TX_FROM = `FROM transactions t
             LEFT JOIN homes h ON t.home_id = h.id
             LEFT JOIN categories c ON t.category_id = c.id
             LEFT JOIN categories pc ON c.parent_id = pc.id
             LEFT JOIN employees e ON t.employee_id = e.id
             LEFT JOIN companies co ON t.company_id = co.id`;

const TX_SELECT = `SELECT t.*, h.name as home_name,
             CASE WHEN pc.name IS NOT NULL THEN pc.name || ' > ' || c.name ELSE c.name END as category_name,
             e.name as employee_name,
             co.name as company_name,
             (SELECT COUNT(*)::int FROM attachments a WHERE a.transaction_id = t.id) as attachment_count
             ${TX_FROM}`;

// Filtros de lançamentos compartilhados por listagem, contagem e resumo.
// Nomes de coluna vêm de listas fixas — nunca do input.
const buildTransactionWhere = (c: any, tenantId: number) => {
  const qs = c.req.query();
  const where: string[] = ["t.tenant_id = $1"];
  const params: any[] = [tenantId];
  const add = (clause: string, value: unknown) => {
    params.push(value);
    where.push(clause.replace("?", `$${params.length}`));
  };
  const addIn = (column: string, values: string[]) => {
    const placeholders = values.map((v) => { params.push(v); return `$${params.length}`; });
    where.push(`${column} IN (${placeholders.join(",")})`);
  };

  const dateField = TX_DATE_FIELDS.has(qs.date_field) ? qs.date_field : "date";
  if (isMonth(qs.month)) {
    const { start, end } = monthRange(qs.month);
    add(`t.${dateField} >= ?`, start);
    add(`t.${dateField} <= ?`, end);
  }
  // Recorte dentro do mês (tela de Lançamentos): mesmo campo de data escolhido em date_field.
  if (isIsoDay(qs.range_start)) add(`t.${dateField} >= ?`, qs.range_start);
  if (isIsoDay(qs.range_end)) add(`t.${dateField} <= ?`, qs.range_end);
  if (qs.start_date) add("t.date >= ?", qs.start_date);
  if (qs.end_date) add("t.date <= ?", qs.end_date);
  if (qs.due_date_start) add("t.due_date >= ?", qs.due_date_start);
  if (qs.due_date_end) add("t.due_date <= ?", qs.due_date_end);
  if (qs.payment_date_start) add("t.payment_date >= ?", qs.payment_date_start);
  if (qs.payment_date_end) add("t.payment_date <= ?", qs.payment_date_end);
  if (qs.home_id) add("t.home_id = ?", qs.home_id);
  const homeIds = c.req.queries("home_ids[]") || [];
  if (homeIds.length > 0) addIn("t.home_id", homeIds);
  if (qs.employee_id) add("t.employee_id = ?", qs.employee_id);
  if (qs.company_id) add("t.company_id = ?", qs.company_id);
  if (qs.category_id) add("t.category_id = ?", qs.category_id);
  const categoryIds = c.req.queries("category_ids[]") || [];
  if (categoryIds.length > 0) addIn("t.category_id", categoryIds);
  if (qs.type) add("t.type = ?", qs.type);
  if (qs.status) add("t.status = ?", qs.status);
  if (qs.payment_method) add("t.payment_method = ?", qs.payment_method);
  if (qs.overdue === "1") where.push("t.status = 'PENDING' AND t.due_date < CURRENT_DATE");
  const search = (qs.q || "").trim();
  if (search) {
    params.push(`%${search}%`);
    const i = params.length;
    where.push(`(t.description ILIKE $${i} OR t.notes ILIKE $${i} OR c.name ILIKE $${i} OR pc.name ILIKE $${i} OR co.name ILIKE $${i} OR e.name ILIKE $${i} OR h.name ILIKE $${i})`);
  }

  return { whereSql: "WHERE " + where.join(" AND "), params, dateField };
};

app.get("/api/transactions", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { whereSql, params } = buildTransactionWhere(c, tenantId);
  const orderBy = TX_SORTS[c.req.query("sort") || "date_desc"] ?? TX_SORTS.date_desc;
  const selectSql = `${TX_SELECT} ${whereSql} ORDER BY ${orderBy}`;

  // Sem `page`: array puro (compatível com os clientes antigos e com exports).
  const pageParam = c.req.query("page");
  if (!pageParam) {
    const { rows } = await pool.query(selectSql, params);
    return c.json(rows);
  }

  const page = Math.max(1, parseInt(pageParam) || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(c.req.query("page_size") || "25") || 25));
  const offset = (page - 1) * pageSize;

  const [itemsRes, countRes, summaryRes] = await Promise.all([
    pool.query(`${selectSql} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, pageSize, offset]),
    pool.query(`SELECT COUNT(*)::int AS total ${TX_FROM} ${whereSql}`, params),
    pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN t.type = 'REVENUE' AND t.status <> 'CANCELED' THEN t.amount END), 0)::float AS receitas,
         COALESCE(SUM(CASE WHEN t.type = 'EXPENSE' AND t.status <> 'CANCELED' THEN t.amount END), 0)::float AS despesas,
         COALESCE(SUM(CASE WHEN t.type = 'REVENUE' AND t.status = 'PENDING' THEN t.amount END), 0)::float AS receitas_pendentes,
         COALESCE(SUM(CASE WHEN t.type = 'EXPENSE' AND t.status = 'PENDING' THEN t.amount END), 0)::float AS despesas_pendentes,
         COUNT(*) FILTER (WHERE t.status = 'PENDING' AND t.due_date < CURRENT_DATE)::int AS atrasados,
         COALESCE(SUM(CASE WHEN t.status = 'PENDING' AND t.due_date < CURRENT_DATE THEN t.amount END), 0)::float AS atrasados_total
       ${TX_FROM} ${whereSql}`,
      params
    ),
  ]);

  const s = summaryRes.rows[0];
  return c.json({
    items: itemsRes.rows,
    total: countRes.rows[0].total,
    page,
    page_size: pageSize,
    summary: { ...s, saldo: s.receitas - s.despesas },
  });
});

app.post("/api/transactions", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { date, type, amount, home_id, category_id, employee_id, company_id, payment_method, status, description, notes, due_date, payment_date } = await c.req.json();

  if (!date || !type || !amount || !home_id || !category_id || !payment_method) {
    return c.json({ error: "Campos obrigatórios: data, tipo, valor, centro de custo, categoria e forma de pagamento" }, 400);
  }
  if (needsDueDate(status || "PENDING") && !resolveDueDate(status || "PENDING", due_date, date)) {
    return c.json({ error: DUE_DATE_REQUIRED_MESSAGE }, 400);
  }
  const refsError = await checkTenantRefs(tenantId, { home_id, category_id, employee_id, company_id }, ["home_id", "category_id"]);
  if (refsError) return c.json({ error: refsError }, 400);

  const id = await createTransaction(tenantId, { date, type, amount, home_id, category_id, employee_id, company_id, payment_method, status, description, notes, due_date, payment_date });
  return c.json({ id, success: true }, 201);
});

// Limite de repetições por frequência: 5 anos de meses ou 2 anos de semanas.
const REPEAT_MAX: Record<RepeatFrequency, number> = { MONTHLY: 60, WEEKLY: 104 };

// Parcelas (installments) ou repetição (repeat, por mês ou por semana) numa única transação SQL,
// ligadas por group_id. Em "installments" amount é o TOTAL (centavos distribuídos sem perda; sempre mensal);
// em "repeat" amount é o valor de cada lançamento e cria count+1 registros, um por mês (padrão) ou por semana
// (frequency: "WEEKLY").
app.post("/api/transactions/batch", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const body = await c.req.json();
  const base = body?.base ?? {};
  const mode = body?.mode;
  const count = parseInt(body?.count);
  const frequency = body?.frequency ?? "MONTHLY";
  const { date, type, amount, home_id, category_id, employee_id, company_id, payment_method, status, description, notes, due_date, payment_date } = base;

  if (!date || !type || !amount || !home_id || !category_id || !payment_method) {
    return c.json({ error: "Campos obrigatórios: data, tipo, valor, centro de custo, categoria e forma de pagamento" }, 400);
  }
  if (mode !== "installments" && mode !== "repeat") {
    return c.json({ error: "mode deve ser 'installments' ou 'repeat'" }, 400);
  }
  if (!isRepeatFrequency(frequency)) {
    return c.json({ error: "frequency deve ser 'MONTHLY' ou 'WEEKLY'" }, 400);
  }
  if (mode === "installments" && frequency !== "MONTHLY") {
    return c.json({ error: "Parcelas são sempre mensais" }, 400);
  }
  const max = mode === "installments" ? 48 : REPEAT_MAX[frequency];
  if (!Number.isFinite(count) || count < 1 || count > max) {
    return c.json({ error: `count deve estar entre 1 e ${max}` }, 400);
  }
  // As ocorrências seguintes nascem pendentes, então o vencimento da primeira é sempre necessário
  // (se ela já nasce paga e nada foi informado, vale a data do lançamento).
  const firstStatus = status || "PENDING";
  const firstDue = resolveDueDate(firstStatus, due_date, date);
  if (!firstDue && needsDueDate(firstStatus)) return c.json({ error: DUE_DATE_REQUIRED_MESSAGE }, 400);
  const refsError = await checkTenantRefs(tenantId, { home_id, category_id, employee_id, company_id }, ["home_id", "category_id"]);
  if (refsError) return c.json({ error: refsError }, 400);

  const total = Number(amount);
  const records = mode === "installments" ? count : count + 1;
  const amounts = mode === "installments"
    ? splitCents(total, count)
    : Array.from({ length: records }, () => Math.round(total * 100) / 100);
  const groupId = randomUUID();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const ids: number[] = [];
    for (let i = 0; i < records; i++) {
      ids.push(
        await insertGroupedTransaction(
          client,
          tenantId,
          {
            date: addInterval(date, frequency, i), type, amount: amounts[i], home_id, category_id, employee_id, company_id, payment_method,
            status: i === 0 ? (status || "PENDING") : "PENDING",
            description, notes,
            due_date: firstDue ? addInterval(firstDue, frequency, i) : null,
            payment_date: i === 0 ? payment_date : null,
          },
          { id: groupId, index: i + 1, count: records, frequency }
        )
      );
    }
    await client.query("COMMIT");
    return c.json({ ids, group_id: groupId, count: records, total: amounts.reduce((a, b) => a + b, 0) }, 201);
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Batch transactions error:", error);
    return c.json({ error: "Erro ao criar lançamentos" }, 500);
  } finally {
    client.release();
  }
});

app.patch("/api/transactions/:id/status", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { status, payment_date } = await c.req.json();
  if (!["PAID", "PENDING", "CANCELED"].includes(status)) {
    return c.json({ error: "status inválido" }, 400);
  }
  const paymentDate = status === "PAID" ? (payment_date || todayISO()) : null;
  const { rowCount } = await pool.query(
    "UPDATE transactions SET status = $1, payment_date = $2, due_date = CASE WHEN $1 IN ('PAID', 'PENDING') THEN COALESCE(due_date, date) ELSE due_date END, updated_at = NOW() WHERE id = $3 AND tenant_id = $4",
    [status, paymentDate, id, tenantId]
  );
  if (!rowCount) return c.json({ error: "Lançamento não encontrado" }, 404);
  return c.json({ success: true, status, payment_date: paymentDate });
});

// Campos que podem se propagar para as outras ocorrências de uma recorrência/parcelamento.
// status e payment_date nunca propagam: cada ocorrência é paga individualmente.
const PROPAGATE_FIELDS = ["amount", "type", "home_id", "category_id", "employee_id", "company_id", "payment_method", "description", "notes", "date", "due_date"] as const;

// `scope`: "one" (padrão) só este lançamento; "following" este e os próximos do grupo;
// "all" todos do grupo. As demais ocorrências só são alteradas se ainda estiverem PENDENTES e
// apenas nos campos listados em `changed` (o que o usuário de fato editou).
app.put("/api/transactions/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const body = await c.req.json();
  const { date, type, amount, home_id, category_id, employee_id, company_id, payment_method, status, description, notes, due_date, payment_date } = body;
  const scope = body.scope === "following" || body.scope === "all" ? body.scope : "one";
  const changed: string[] = Array.isArray(body.changed) ? body.changed.filter((f: unknown) => (PROPAGATE_FIELDS as readonly string[]).includes(f as string)) : [];

  const dueResolved = resolveDueDate(status, due_date, date);
  if (!dueResolved && needsDueDate(status)) return c.json({ error: DUE_DATE_REQUIRED_MESSAGE }, 400);

  const refsError = await checkTenantRefs(tenantId, { home_id, category_id, employee_id, company_id }, ["home_id", "category_id"]);
  if (refsError) return c.json({ error: refsError }, 400);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: curRows } = await client.query(
      "SELECT group_id, group_index, group_frequency, date, due_date FROM transactions WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
      [id, tenantId]
    );
    if (!curRows[0]) {
      await client.query("ROLLBACK");
      return c.json({ error: "Lançamento não encontrado" }, 404);
    }

    await client.query(
      `UPDATE transactions SET date=$1, type=$2, amount=$3, home_id=$4, category_id=$5, employee_id=$6, company_id=$7, payment_method=$8, status=$9, description=$10, notes=$11, due_date=$12, payment_date=$13, updated_at=NOW() WHERE id=$14 AND tenant_id=$15`,
      [date, type, amount, home_id, category_id, employee_id || null, company_id || null, payment_method, status, description || null, notes || null, dueResolved, payment_date || null, id, tenantId]
    );

    let updated = 0;
    const cur = curRows[0];
    if (scope !== "one" && cur.group_id && changed.length > 0) {
      const { rows: siblings } = await client.query(
        `SELECT id, group_index FROM transactions
         WHERE tenant_id = $1 AND group_id = $2 AND id <> $3 AND status = 'PENDING'
           AND ($4 = 'all' OR group_index > $5)`,
        [tenantId, cur.group_id, id, scope, cur.group_index]
      );
      const values: Record<string, unknown> = {
        amount, type, home_id, category_id, employee_id: employee_id || null, company_id: company_id || null,
        payment_method, description: description || null, notes: notes || null,
      };
      // Séries antigas não têm frequência gravada: são mensais.
      const frequency: RepeatFrequency = cur.group_frequency === "WEEKLY" ? "WEEKLY" : "MONTHLY";
      for (const sib of siblings) {
        const sets: string[] = [];
        const params: unknown[] = [];
        for (const field of changed) {
          if (field === "date") {
            params.push(addInterval(date, frequency, sib.group_index - cur.group_index));
          } else if (field === "due_date") {
            params.push(dueResolved ? addInterval(dueResolved, frequency, sib.group_index - cur.group_index) : null);
          } else {
            params.push(values[field]);
          }
          sets.push(`${field} = $${params.length}`);
        }
        params.push(sib.id, tenantId);
        await client.query(
          `UPDATE transactions SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $${params.length - 1} AND tenant_id = $${params.length}`,
          params
        );
        updated++;
      }
    }
    await client.query("COMMIT");
    return c.json({ success: true, updated_others: updated });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Update transaction error:", error);
    return c.json({ error: "Erro ao atualizar lançamento" }, 500);
  } finally {
    client.release();
  }
});

app.delete("/api/transactions/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  await pool.query("DELETE FROM transactions WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  return c.json({ success: true });
});

// ============ STATS ============

app.get("/api/stats", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const monthParam = c.req.query("month");
  const month = isMonth(monthParam) ? monthParam : todayISO().slice(0, 7);
  const { start, end } = monthRange(month);

  const [homes, employees, categories, monthAgg, pendingAgg, overdueAgg, anyTx] = await Promise.all([
    pool.query("SELECT COUNT(*)::int as count FROM homes WHERE tenant_id = $1", [tenantId]),
    pool.query("SELECT COUNT(*)::int as count FROM employees WHERE is_active = true AND tenant_id = $1", [tenantId]),
    pool.query("SELECT COUNT(*)::int as count FROM categories WHERE tenant_id = $1", [tenantId]),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE status <> 'CANCELED')::int AS lancamentos,
              COALESCE(SUM(CASE WHEN type = 'REVENUE' AND status <> 'CANCELED' THEN amount END), 0)::float AS receitas,
              COALESCE(SUM(CASE WHEN type = 'EXPENSE' AND status <> 'CANCELED' THEN amount END), 0)::float AS despesas
       FROM transactions WHERE tenant_id = $1 AND date >= $2 AND date <= $3`,
      [tenantId, start, end]
    ),
    pool.query(
      `SELECT COALESCE(SUM(CASE WHEN type = 'REVENUE' THEN amount END), 0)::float AS receitas_pendentes,
              COALESCE(SUM(CASE WHEN type = 'EXPENSE' THEN amount END), 0)::float AS despesas_pendentes
       FROM transactions
       WHERE tenant_id = $1 AND status = 'PENDING' AND COALESCE(due_date, date) >= $2 AND COALESCE(due_date, date) <= $3`,
      [tenantId, start, end]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS atrasados_count, COALESCE(SUM(amount), 0)::float AS atrasados_total
       FROM transactions WHERE tenant_id = $1 AND type = 'EXPENSE' AND status = 'PENDING' AND due_date < CURRENT_DATE`,
      [tenantId]
    ),
    pool.query("SELECT EXISTS(SELECT 1 FROM transactions WHERE tenant_id = $1) AS has_transactions", [tenantId]),
  ]);

  const m = monthAgg.rows[0];
  const p = pendingAgg.rows[0];
  const o = overdueAgg.rows[0];
  return c.json({
    month,
    centrosCusto: homes.rows[0].count,
    funcionarios: employees.rows[0].count,
    categorias: categories.rows[0].count,
    lancamentos: m.lancamentos,
    receitas: m.receitas,
    despesas: m.despesas,
    saldo: m.receitas - m.despesas,
    receitas_pendentes: p.receitas_pendentes,
    despesas_pendentes: p.despesas_pendentes,
    atrasados_count: o.atrasados_count,
    atrasados_total: o.atrasados_total,
    has_transactions: anyTx.rows[0].has_transactions === true,
  });
});

// ============ REPORTS ============

app.get("/api/reports", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const qs = c.req.query();
  const { start_date, end_date, due_date_start, due_date_end, payment_date_start, payment_date_end, employee_id, company_id, type, status } = qs;
  const homeIdsParam = c.req.queries("home_ids[]") || [];
  const categoryIdsParam = c.req.queries("category_ids[]") || [];

  // Campo de data usado na evolução mensal: explícito ou inferido do filtro de período.
  const dateField = TX_DATE_FIELDS.has(qs.date_field)
    ? qs.date_field
    : (due_date_start || due_date_end) ? "due_date"
    : (payment_date_start || payment_date_end) ? "payment_date"
    : "date";

  let whereClause = "WHERE t.tenant_id = $1";
  const params: any[] = [tenantId];
  let paramIdx = 2;

  if (isMonth(qs.month)) {
    const { start, end } = monthRange(qs.month);
    whereClause += ` AND t.${dateField} >= $${paramIdx++} AND t.${dateField} <= $${paramIdx++}`;
    params.push(start, end);
  }
  if (start_date) { whereClause += ` AND t.date >= $${paramIdx++}`; params.push(start_date); }
  if (end_date) { whereClause += ` AND t.date <= $${paramIdx++}`; params.push(end_date); }
  if (due_date_start) { whereClause += ` AND t.due_date >= $${paramIdx++}`; params.push(due_date_start); }
  if (due_date_end) { whereClause += ` AND t.due_date <= $${paramIdx++}`; params.push(due_date_end); }
  if (payment_date_start) { whereClause += ` AND t.payment_date >= $${paramIdx++}`; params.push(payment_date_start); }
  if (payment_date_end) { whereClause += ` AND t.payment_date <= $${paramIdx++}`; params.push(payment_date_end); }
  if (homeIdsParam.length > 0) {
    const placeholders = homeIdsParam.map(() => `$${paramIdx++}`).join(",");
    whereClause += ` AND t.home_id IN (${placeholders})`;
    params.push(...homeIdsParam);
  }
  if (employee_id) { whereClause += ` AND t.employee_id = $${paramIdx++}`; params.push(employee_id); }
  if (company_id) { whereClause += ` AND t.company_id = $${paramIdx++}`; params.push(company_id); }
  if (categoryIdsParam.length > 0) {
    const placeholders = categoryIdsParam.map(() => `$${paramIdx++}`).join(",");
    whereClause += ` AND t.category_id IN (${placeholders})`;
    params.push(...categoryIdsParam);
  }
  if (type) { whereClause += ` AND t.type = $${paramIdx++}`; params.push(type); }
  if (status) { whereClause += ` AND t.status = $${paramIdx++}`; params.push(status); }

  const [totalsResult, evolutionResult, categoryResult, paymentMethodResult] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(CASE WHEN type = 'REVENUE' AND status <> 'CANCELED' THEN amount END), 0)::float AS receitas,
              COALESCE(SUM(CASE WHEN type = 'EXPENSE' AND status <> 'CANCELED' THEN amount END), 0)::float AS despesas,
              COALESCE(SUM(CASE WHEN type = 'REVENUE' AND status = 'PAID' THEN amount END), 0)::float AS receitas_pagas,
              COALESCE(SUM(CASE WHEN type = 'REVENUE' AND status = 'PENDING' THEN amount END), 0)::float AS receitas_pendentes,
              COALESCE(SUM(CASE WHEN type = 'EXPENSE' AND status = 'PAID' THEN amount END), 0)::float AS despesas_pagas,
              COALESCE(SUM(CASE WHEN type = 'EXPENSE' AND status = 'PENDING' THEN amount END), 0)::float AS despesas_pendentes,
              COUNT(*) FILTER (WHERE status = 'PENDING' AND due_date < CURRENT_DATE)::int AS atrasados,
              COALESCE(SUM(CASE WHEN status = 'PENDING' AND due_date < CURRENT_DATE THEN amount END), 0)::float AS atrasados_total,
              COUNT(*) FILTER (WHERE status <> 'CANCELED')::int AS lancamentos,
              COUNT(*) FILTER (WHERE status = 'CANCELED')::int AS cancelados
       FROM transactions t ${whereClause}`,
      params
    ),
    pool.query(
      `SELECT to_char(t.${dateField}, 'YYYY-MM') AS date,
              COALESCE(SUM(CASE WHEN type = 'REVENUE' AND status <> 'CANCELED' THEN amount END), 0)::float AS receitas,
              COALESCE(SUM(CASE WHEN type = 'EXPENSE' AND status <> 'CANCELED' THEN amount END), 0)::float AS despesas,
              COALESCE(SUM(CASE WHEN type = 'REVENUE' AND status = 'PAID' THEN amount END), 0)::float AS receitas_pagas,
              COALESCE(SUM(CASE WHEN type = 'REVENUE' AND status = 'PENDING' THEN amount END), 0)::float AS receitas_pendentes,
              COALESCE(SUM(CASE WHEN type = 'EXPENSE' AND status = 'PAID' THEN amount END), 0)::float AS despesas_pagas,
              COALESCE(SUM(CASE WHEN type = 'EXPENSE' AND status = 'PENDING' THEN amount END), 0)::float AS despesas_pendentes
       FROM transactions t ${whereClause} AND t.${dateField} IS NOT NULL
       GROUP BY to_char(t.${dateField}, 'YYYY-MM')
       ORDER BY date ASC`,
      params
    ),
    pool.query(
      `SELECT t.type, t.category_id, c.name, c.parent_id, pc.name AS parent_name, SUM(t.amount)::float AS value
       FROM transactions t
       JOIN categories c ON t.category_id = c.id
       LEFT JOIN categories pc ON c.parent_id = pc.id
       ${whereClause} AND t.status <> 'CANCELED'
       GROUP BY t.type, t.category_id, c.name, c.parent_id, pc.name
       ORDER BY value DESC`,
      params
    ),
    pool.query(
      `SELECT t.type, t.payment_method, SUM(t.amount)::float AS value
       FROM transactions t ${whereClause} AND t.status <> 'CANCELED'
       GROUP BY t.type, t.payment_method
       ORDER BY value DESC`,
      params
    ),
  ]);

  const t = totalsResult.rows[0];
  return c.json({
    date_field: dateField,
    totals: {
      ...t,
      saldo: t.receitas - t.despesas,
      realizado: t.receitas_pagas - t.despesas_pagas,
    },
    evolution: evolutionResult.rows,
    byCategory: categoryResult.rows,
    byPaymentMethod: paymentMethodResult.rows,
  });
});

// ============ ATTACHMENTS ============


app.post("/api/transactions/:id/attachments", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const transactionId = c.req.param("id");

  const { rows: txRows } = await pool.query("SELECT id FROM transactions WHERE id = $1 AND tenant_id = $2", [transactionId, tenantId]);
  if (!txRows[0]) return c.json({ error: "Transação não encontrada" }, 404);

  const formData = await c.req.formData();
  const file = formData.get("file") as File | null;
  if (!file) return c.json({ error: "Arquivo não enviado" }, 400);

  const originalName = file.name;
  const contentType = file.type || "application/octet-stream";
  const size = file.size;
  const filename = `transactions/${transactionId}/${Date.now()}-${originalName}`;

  const fullPath = path.join(UPLOADS_DIR, filename);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  const arrayBuffer = await file.arrayBuffer();
  fs.writeFileSync(fullPath, Buffer.from(arrayBuffer));

  const { rows } = await pool.query(
    `INSERT INTO attachments (transaction_id, filename, original_name, content_type, size) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [transactionId, filename, originalName, contentType, size]
  );

  return c.json({ id: rows[0].id, filename, original_name: originalName, content_type: contentType, size, success: true }, 201);
});

app.get("/api/transactions/:id/attachments", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const transactionId = c.req.param("id");
  const { rows } = await pool.query(
    `SELECT a.* FROM attachments a JOIN transactions t ON t.id = a.transaction_id
     WHERE a.transaction_id = $1 AND t.tenant_id = $2 ORDER BY a.created_at DESC`,
    [transactionId, tenantId]
  );
  return c.json(rows);
});

app.get("/api/attachments/:id/download", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");

  const { rows } = await pool.query(
    `SELECT a.* FROM attachments a JOIN transactions t ON a.transaction_id = t.id WHERE a.id = $1 AND t.tenant_id = $2`,
    [id, tenantId]
  );
  if (!rows[0]) return c.json({ error: "Anexo não encontrado" }, 404);

  const fullPath = path.join(UPLOADS_DIR, rows[0].filename);
  if (!fs.existsSync(fullPath)) return c.json({ error: "Arquivo não encontrado no storage" }, 404);

  const fileBuffer = fs.readFileSync(fullPath);
  return new Response(fileBuffer, {
    headers: {
      "Content-Type": rows[0].content_type,
      "Content-Disposition": `inline; filename="${rows[0].original_name}"`,
    },
  });
});

app.delete("/api/attachments/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");

  const { rows } = await pool.query(
    `SELECT a.filename FROM attachments a JOIN transactions t ON a.transaction_id = t.id WHERE a.id = $1 AND t.tenant_id = $2`,
    [id, tenantId]
  );
  if (!rows[0]) return c.json({ error: "Anexo não encontrado" }, 404);

  const fullPath = path.join(UPLOADS_DIR, rows[0].filename);
  if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);

  await pool.query("DELETE FROM attachments WHERE id = $1", [id]);
  return c.json({ success: true });
});

// ============ TIMESHEETS ============

app.get("/api/timesheets", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { employee_id, month, year, status } = c.req.query();

  let sql = `SELECT t.*, e.name as employee_name, e.role as employee_role
             FROM timesheets t LEFT JOIN employees e ON t.employee_id = e.id
             WHERE t.tenant_id = $1`;
  const params: any[] = [tenantId];
  let paramIdx = 2;

  if (employee_id) { sql += ` AND t.employee_id = $${paramIdx++}`; params.push(employee_id); }
  if (month) { sql += ` AND t.month = $${paramIdx++}`; params.push(month); }
  if (year) { sql += ` AND t.year = $${paramIdx++}`; params.push(year); }
  if (status) { sql += ` AND t.status = $${paramIdx++}`; params.push(status); }

  sql += " ORDER BY t.year DESC, t.month DESC, e.name ASC";

  const { rows } = await pool.query(sql, params);
  return c.json(rows);
});

app.get("/api/timesheets/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");

  const { rows: tsRows } = await pool.query(
    `SELECT t.*, e.name as employee_name, e.role as employee_role, e.document,
            e.ctps_numero, e.ctps_serie, e.admission_date, e.work_schedule,
            e.saturday_schedule, e.weekly_rest, e.hours_per_day
     FROM timesheets t LEFT JOIN employees e ON t.employee_id = e.id
     WHERE t.id = $1 AND t.tenant_id = $2`,
    [id, tenantId]
  );
  if (!tsRows[0]) return c.json({ error: "Folha de ponto não encontrada" }, 404);

  const { rows: entries } = await pool.query(
    "SELECT * FROM timesheet_entries WHERE timesheet_id = $1 ORDER BY day ASC",
    [id]
  );
  return c.json({ ...tsRows[0], entries });
});

app.post("/api/timesheets", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const { employee_id, month, year } = await c.req.json();
  if (!employee_id || !month || !year) return c.json({ error: "Funcionário, mês e ano são obrigatórios" }, 400);
  const refsError = await checkTenantRefs(tenantId, { employee_id }, ["employee_id"]);
  if (refsError) return c.json({ error: refsError }, 400);

  const { rows: existing } = await pool.query(
    "SELECT id FROM timesheets WHERE employee_id = $1 AND month = $2 AND year = $3 AND tenant_id = $4",
    [employee_id, month, year, tenantId]
  );
  if (existing[0]) return c.json({ error: "Já existe uma folha de ponto para este funcionário neste mês" }, 400);

  const { rows } = await pool.query(
    `INSERT INTO timesheets (employee_id, month, year, tenant_id) VALUES ($1,$2,$3,$4) RETURNING id`,
    [employee_id, month, year, tenantId]
  );
  return c.json({ id: rows[0].id, success: true }, 201);
});

app.put("/api/timesheets/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  const { status, total_worked, total_expected, total_overtime, notes } = await c.req.json();
  const closed_at = status === "CLOSED" ? new Date().toISOString() : null;

  await pool.query(
    `UPDATE timesheets SET status=$1, total_worked=$2, total_expected=$3, total_overtime=$4, notes=$5, closed_at=$6, updated_at=NOW() WHERE id=$7 AND tenant_id=$8`,
    [status || "OPEN", total_worked || null, total_expected || null, total_overtime || null, notes || null, closed_at, id, tenantId]
  );
  return c.json({ success: true });
});

app.delete("/api/timesheets/:id", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const id = c.req.param("id");
  // Só mexe nas entradas se a folha for deste tenant (antes apagava as entradas de qualquer folha).
  const { rows: owned } = await pool.query("SELECT id FROM timesheets WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  if (owned[0]) {
    await pool.query("DELETE FROM timesheet_entries WHERE timesheet_id = $1", [id]);
    await pool.query("DELETE FROM timesheets WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  }
  return c.json({ success: true });
});

// Folha de ponto do tenant ou null: as rotas de entradas só recebem o id da folha.
const ownedTimesheet = async (tenantId: number, id: string): Promise<boolean> => {
  const { rows } = await pool.query("SELECT id FROM timesheets WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  return !!rows[0];
};

// ============ TIMESHEET ENTRIES ============

app.post("/api/timesheets/:id/entries", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const timesheetId = c.req.param("id");
  const { day, entry1, exit1, entry2, exit2, hours_worked, hours_expected, overtime, observation } = await c.req.json();
  if (!day) return c.json({ error: "Dia é obrigatório" }, 400);
  if (!(await ownedTimesheet(tenantId, timesheetId))) return c.json({ error: "Folha de ponto não encontrada" }, 404);

  const { rows: existing } = await pool.query(
    "SELECT id FROM timesheet_entries WHERE timesheet_id = $1 AND day = $2",
    [timesheetId, day]
  );

  if (existing[0]) {
    await pool.query(
      `UPDATE timesheet_entries SET entry1=$1, exit1=$2, entry2=$3, exit2=$4, hours_worked=$5, hours_expected=$6, overtime=$7, observation=$8, updated_at=NOW() WHERE id=$9`,
      [entry1 || null, exit1 || null, entry2 || null, exit2 || null, hours_worked || null, hours_expected || null, overtime || null, observation || null, existing[0].id]
    );
    return c.json({ id: existing[0].id, success: true });
  } else {
    const { rows } = await pool.query(
      `INSERT INTO timesheet_entries (timesheet_id, day, entry1, exit1, entry2, exit2, hours_worked, hours_expected, overtime, observation) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [timesheetId, day, entry1 || null, exit1 || null, entry2 || null, exit2 || null, hours_worked || null, hours_expected || null, overtime || null, observation || null]
    );
    return c.json({ id: rows[0].id, success: true }, 201);
  }
});

app.put("/api/timesheets/:id/entries", authMiddleware, async (c) => {
  const tenantId = c.get("tenantId") as number;
  const timesheetId = c.req.param("id");
  const { entries } = await c.req.json();
  if (!Array.isArray(entries)) return c.json({ error: "Entries deve ser um array" }, 400);
  if (!(await ownedTimesheet(tenantId, timesheetId))) return c.json({ error: "Folha de ponto não encontrada" }, 404);

  await pool.query("DELETE FROM timesheet_entries WHERE timesheet_id = $1", [timesheetId]);

  for (const entry of entries) {
    if (entry.day) {
      await pool.query(
        `INSERT INTO timesheet_entries (timesheet_id, day, entry1, exit1, entry2, exit2, hours_worked, hours_expected, overtime, observation) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [timesheetId, entry.day, entry.entry1 || null, entry.exit1 || null, entry.entry2 || null, entry.exit2 || null, entry.hours_worked || null, entry.hours_expected || null, entry.overtime || null, entry.observation || null]
      );
    }
  }
  return c.json({ success: true });
});

// ============ STATIC FILES (production) ============

registerIntegrationRoutes(app, authMiddleware);
registerWhatsAppRoutes(app);

const publicDir = path.join(__dirname, "..", "public");
if (fs.existsSync(publicDir)) {
  app.use("/*", serveStatic({ root: "./dist/public" }));
  app.get("/*", (c) => {
    const indexHtml = fs.readFileSync(path.join(publicDir, "index.html"), "utf-8");
    return c.html(indexHtml);
  });
}

// ============ START SERVER ============

const port = parseInt(process.env.PORT || "3000");
console.log(`Server running on port ${port}`);
serve({ fetch: app.fetch, port, hostname: "0.0.0.0" });
startDailyNotices();
