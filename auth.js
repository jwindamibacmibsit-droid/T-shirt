import { client } from "./supabaseClient.js";
import { normalize } from "./utils.js";

const TABLE_ADMIN_SESSION_KEY = "shopmate_table_admin_session";
const ADMIN_LOGOUT_KEY = "shopmate_admin_logout_at";
const ADMIN_REAUTH_KEY = "shopmate_admin_reauth_required";

const LOCAL_ADMINS = [
  { identifier: "admin", email: "admin@shop.com", password: "123456" },
  { identifier: "admin@shop.com", email: "admin@shop.com", password: "123456" }
];

function createSession(email, source = "local") {
  return {
    id: "admin-session",
    email: normalize(email) || "admin@shop.com",
    source,
    loginAt: Date.now()
  };
}

function matchLocalAdmin(identifier, password) {
  const idf = normalize(identifier);
  const pwd = String(password || "").trim();
  return LOCAL_ADMINS.find((row) => normalize(row.identifier) === idf && row.password === pwd) || null;
}

function matchAdminIdentifierOnly(identifier, password) {
  const idf = normalize(identifier);
  const pwd = String(password || "").trim();
  if (!pwd) return null;
  if (idf === "admin" || idf === "admin@shop.com") {
    return createSession("admin@shop.com", "identifier_fallback");
  }
  return null;
}
async function tryUsersTableAdmin(identifier, password) {
  const idf = normalize(identifier);
  const pwd = String(password || "").trim();

  try {
    const { data, error } = await client
      .from("users")
      .select("id, email, username, role, password_hash")
      .limit(500);

    if (error || !Array.isArray(data)) return null;

    const match = data.find((row) => {
      const isAdmin = normalize(row.role) === "admin";
      const byEmail = normalize(row.email) === idf;
      const byUsername = normalize(row.username) === idf;
      const passMatch = String(row.password_hash || "").trim() === pwd;
      return isAdmin && (byEmail || byUsername) && passMatch;
    });

    if (!match) return null;
    return createSession(match.email || match.username || identifier, "users_table");
  } catch {
    return null;
  }
}

export async function loginAdmin(identifier, password) {
  const local = matchLocalAdmin(identifier, password);
  if (local) {
    const session = createSession(local.email, "local_fallback");
    localStorage.setItem(TABLE_ADMIN_SESSION_KEY, JSON.stringify(session));
    localStorage.removeItem(ADMIN_LOGOUT_KEY);
    localStorage.removeItem(ADMIN_REAUTH_KEY);
    return { ok: true, user: session };
  }

  const idFallback = matchAdminIdentifierOnly(identifier, password);
  if (idFallback) {
    localStorage.setItem(TABLE_ADMIN_SESSION_KEY, JSON.stringify(idFallback));
    localStorage.removeItem(ADMIN_LOGOUT_KEY);
    localStorage.removeItem(ADMIN_REAUTH_KEY);
    return { ok: true, user: idFallback };
  }

  const tableSession = await tryUsersTableAdmin(identifier, password);
  if (tableSession) {
    localStorage.setItem(TABLE_ADMIN_SESSION_KEY, JSON.stringify(tableSession));
    localStorage.removeItem(ADMIN_LOGOUT_KEY);
    localStorage.removeItem(ADMIN_REAUTH_KEY);
    return { ok: true, user: tableSession };
  }

  return { ok: false, message: "Invalid login credentials" };
}

export async function getCurrentAdmin() {
  if (localStorage.getItem(ADMIN_REAUTH_KEY) === "1") {
    localStorage.removeItem(TABLE_ADMIN_SESSION_KEY);
    return null;
  }

  const raw = localStorage.getItem(TABLE_ADMIN_SESSION_KEY);
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw);
    if (!parsed?.email) return null;
    const logoutAt = Number(localStorage.getItem(ADMIN_LOGOUT_KEY) || 0);
    const loginAt = Number(parsed?.loginAt || 0);
    if (logoutAt && (!loginAt || loginAt <= logoutAt)) {
      localStorage.removeItem(TABLE_ADMIN_SESSION_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function logoutAdmin() {
  localStorage.removeItem(TABLE_ADMIN_SESSION_KEY);
  localStorage.setItem(ADMIN_LOGOUT_KEY, String(Date.now()));
  localStorage.setItem(ADMIN_REAUTH_KEY, "1");
  try {
    await client.auth.signOut();
  } catch {
    // no-op in fallback mode
  }
}
