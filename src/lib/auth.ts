import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { verifySession, signSession } from "./crypto";
export const ADMIN_SESSION_COOKIE = "idvexa_admin_session";

export async function isAdminLoggedIn(c: any): Promise<boolean> {
  const secret = c.env.ADMIN_SESSION_SECRET;
  if (!secret) return false;

  const token = getCookie(c, ADMIN_SESSION_COOKIE);
  if (!token) return false;

  const payload = await verifySession(token, secret);
  if (!payload || typeof payload.exp !== "number") return false;

  return payload.exp > Date.now() / 1000;
}

export async function createAdminSession(c: any): Promise<void> {
  const secret = c.env.ADMIN_SESSION_SECRET;
  if (!secret) return;

  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: "admin",
    iat: now,
    exp: now + 8 * 60 * 60,
    tokenType: "admin-session",
  };

  const token = await signSession(secret, payload);
  const isHttps = new URL(c.req.url).protocol === "https:";

  setCookie(c, ADMIN_SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    secure: isHttps,
    sameSite: "Lax",
    maxAge: 8 * 60 * 60,
  });
}

export function destroyAdminSession(c: any): void {
  const cookie = c.req.raw.headers.get("cookie") || "";
  if (!cookie.includes(ADMIN_SESSION_COOKIE)) {
    return;
  }

  deleteCookie(c, ADMIN_SESSION_COOKIE, {
    path: "/",
  });
}
