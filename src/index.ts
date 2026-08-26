import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { diagnosisProvider } from "./lib/diagnosis";
import { createAdminSession, destroyAdminSession, isAdminLoggedIn, ADMIN_SESSION_COOKIE } from "./lib/auth";
import {
  claimNextAutomationJob,
  cancelAutomationJob,
  completeAutomationJob,
  createLookupCode,
  createOrder,
  getDashboardCounts,
  getAutomationJobById,
  getAutomationJobByOrderId,
  getOrderById,
  getOrderByNumberAndLookup,
  getOrderTimeline,
  heartbeatAutomationJob,
  listAdminOrders,
  listAdminNotifications,
  confirmAppleTaskVpnReady,
  getAutomationJobByVerificationToken,
  markOrderAutomationTest,
  setOrderArchived,
  failAutomationJob,
  requeueAutomationJob,
  reportAutomationProgress,
  resumeAutomationJob,
  startAppleRegistrationTask,
  submitAppleVerification,
  transitionAutomationToNeedsHuman,
  transitionAutomationToWaitingCustomer,
  updateOrder,
  isValidOrderStatus,
} from "./lib/storage";
import { AutomationStateError, decisionProvider, parseLeaseTtl } from "./lib/automation";
import { generateLookupHash, nowIso } from "./lib/crypto";
import { getTargetRegionDisplayName } from "./lib/regions";
import {
  getAutomationStatusLabel,
  getOrderProgressLabel,
  getPaymentProviderLabel,
  getPaymentStatusLabel,
  getStatusLabel,
  SERVICE_PRICE_CNY,
  SERVICE_TYPES,
  isValidPaymentStatus,
  isValidPaymentProvider,
  type CreateOrderInput,
  type OrderStatus,
  type PaymentStatus,
  type PaymentProvider,
} from "./types";

interface Bindings {
  DB: D1Database;
  ASSETS: {
    fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
  };
  ADMIN_LOGIN_SECRET?: string;
  ADMIN_SESSION_SECRET?: string;
  AUTOMATION_API_TOKEN?: string;
  AUTOMATION_DRY_RUN?: string;
  AUTOMATION_LEASE_TTL_SECONDS?: string;
  LOOKUP_CODE_PEPPER?: string;
  ALIPAY_QR_URL?: string;
  WECHAT_QR_URL?: string;
  NOTIFY_WEBHOOK_URL?: string;
}

type AppEnv = { Bindings: Bindings };

const app = new Hono<AppEnv>();

app.use("*", async (c, next) => {
  const requestId = text(c.req.header("cf-ray")) || crypto.randomUUID();
  (c as any).set?.("requestId", requestId);
  c.header("X-Request-ID", requestId);
  await next();
  setSecurityHeaders(c);
});

interface ApiError {
  code: string;
  message: string;
  details?: string;
}

const sensitiveInput = /密码|账号密码|2fa|two-factor|恢复密钥|银行卡|身份证/i;
const englishNamePattern = /^[A-Za-z][A-Za-z' -]{0,48}$/;
const phonePattern = /^\+?[0-9\s()\-]{6,24}$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_JSON_BODY_BYTES = 16 * 1024;
const APP_VERSION = "idvexa-web-monitoring-v1";
const SYSTEM_ALERT_COOLDOWN_SECONDS = 30 * 60;
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

const fieldLengthLimits: Partial<Record<keyof CreateOrderInput, number>> = {
  service_type: 60,
  device_type: 80,
  target_region: 40,
  first_name: 60,
  last_name: 60,
  issue_type: 120,
  error_message: 300,
  description: 1200,
  phone: 24,
  email: 254,
};

function text(value: unknown): string {
  return String(value ?? "").trim();
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char] || char));
}

function fail(c: any, status: number, code: string, message: string, details?: string) {
  const error: ApiError = { code, message };
  if (details) error.details = details;
  return c.json({ ok: false, error }, status);
}

function ok(c: any, data: unknown, init: ResponseInit = {}) {
  return c.json({ ok: true, data }, init);
}

function clientIp(c: any): string {
  const forwarded = c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "";
  return text(forwarded.split(",")[0]) || "unknown";
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function memoryRateLimit(c: any, bucket: string, limit: number, windowSeconds: number) {
  const now = Date.now();
  if (rateLimitBuckets.size > 1000) {
    for (const [key, value] of rateLimitBuckets.entries()) {
      if (value.resetAt <= now) rateLimitBuckets.delete(key);
    }
  }
  const key = `${bucket}:${clientIp(c)}`;
  const current = rateLimitBuckets.get(key);
  if (!current || current.resetAt <= now) {
    rateLimitBuckets.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
    return null;
  }
  current.count += 1;
  if (current.count > limit) {
    return fail(c, 429, "rate_limited", "请求过于频繁，请稍后再试");
  }
  return null;
}

async function rateLimit(c: any, bucket: string, limit: number, windowSeconds: number) {
  const now = Math.floor(Date.now() / 1000);
  const resetAt = now + windowSeconds;
  const ip = clientIp(c);
  const clientId = await sha256Hex(ip);
  const key = `${bucket}:${clientId}`;

  if (!c.env?.DB) return memoryRateLimit(c, bucket, limit, windowSeconds);

  try {
    const row = (await c.env.DB
      .prepare(
        `insert into rate_limits (rate_key, bucket, client_id, count, reset_at, updated_at)
         values (?, ?, ?, 1, ?, CURRENT_TIMESTAMP)
         on conflict(rate_key) do update set
           count = case when rate_limits.reset_at <= ? then 1 else rate_limits.count + 1 end,
           reset_at = case when rate_limits.reset_at <= ? then excluded.reset_at else rate_limits.reset_at end,
           updated_at = CURRENT_TIMESTAMP
         returning count, reset_at`,
      )
      .bind(key, bucket, clientId, resetAt, now, now)
      .first()) as { count: number | string; reset_at: number | string } | null;
    const count = Number(row?.count || 1);
    if (count > limit) {
      const retryAfter = Math.max(1, Number(row?.reset_at || resetAt) - now);
      c.header("Retry-After", String(retryAfter));
      return fail(c, 429, "rate_limited", "请求过于频繁，请稍后再试");
    }
    return null;
  } catch (error) {
    logServerError("rate_limit_failed", error, { bucket });
    return memoryRateLimit(c, bucket, limit, windowSeconds);
  }
}

function requireSameOrigin(c: any) {
  const method = c.req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;
  const requestOrigin = new URL(c.req.url).origin;
  const origin = text(c.req.header("origin"));
  if (origin && origin !== requestOrigin) return fail(c, 403, "forbidden", "请求来源不被允许");
  const referer = text(c.req.header("referer"));
  if (referer) {
    try {
      if (new URL(referer).origin !== requestOrigin) return fail(c, 403, "forbidden", "请求来源不被允许");
    } catch {
      return fail(c, 403, "forbidden", "请求来源不被允许");
    }
  }
  return null;
}

async function readJsonBody(c: any): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const lengthHeader = text(c.req.header("content-length"));
  const contentLength = lengthHeader ? Number(lengthHeader) : 0;
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    return { ok: false, response: fail(c, 413, "payload_too_large", "提交内容过大，请精简后再试") };
  }
  const value = (await c.req.json().catch(() => ({}))) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: true, value: {} };
  return { ok: true, value: value as Record<string, unknown> };
}

function getRequestId(c: any): string {
  return text(c.get?.("requestId")) || text(c.req?.header?.("cf-ray")) || "unknown";
}

function safeErrorType(value: string): string {
  return value.replace(/[^a-z0-9_:.-]/gi, "_").slice(0, 80) || "server_error";
}

function errorLogEntry(c: any, statusCode: number, errorType: string) {
  return {
    time: nowIso(),
    request_id: getRequestId(c),
    path: new URL(c.req.url).pathname,
    status_code: statusCode,
    error_type: safeErrorType(errorType),
  };
}

function logServerError(label: string, _error: unknown, context: Record<string, unknown> = {}) {
  console.error("server_error", {
    time: nowIso(),
    request_id: text(context.request_id) || "unknown",
    path: text(context.path) || "unknown",
    status_code: Number(context.status_code || 500),
    error_type: safeErrorType(label),
  });
}

async function recordSanitizedError(c: any, statusCode: number, errorType: string) {
  const entry = errorLogEntry(c, statusCode, errorType);
  console.error("server_error", entry);
  try {
    await c.env.DB
      .prepare("insert into system_error_logs(request_id,path,status_code,error_type,created_at) values(?,?,?,?,?)")
      .bind(entry.request_id, entry.path, entry.status_code, entry.error_type, entry.time)
      .run();
  } catch {
    return;
  }
  if (statusCode >= 500) {
    const webhookUrl = text(c.env.NOTIFY_WEBHOOK_URL);
    if (webhookUrl) {
      const task = sendSystemAlert(
        c.env.DB,
        webhookUrl,
        `service_error:${entry.path}:${entry.error_type}`,
        "IDVexa 严重服务错误",
        `接口：${entry.path}\n状态码：${statusCode}\n错误类型：${entry.error_type}`,
      );
      if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(task);
    }
  }
}

function applySecurityHeaders(headers: Headers) {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "same-origin");
  headers.set("X-Frame-Options", "DENY");
  headers.set(
    "Content-Security-Policy",
    "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data:; connect-src 'self'; form-action 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
  );
}

function setSecurityHeaders(c: any) {
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "same-origin");
  c.header("X-Frame-Options", "DENY");
  c.header(
    "Content-Security-Policy",
    "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data:; connect-src 'self'; form-action 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
  );
}

function secureResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  applySecurityHeaders(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function statusText(status: string) {
  return getStatusLabel(status as OrderStatus) || "未知状态";
}

function paymentStatusText(status: string | null | undefined) {
  return getPaymentStatusLabel(status);
}

function paymentProviderText(provider: string | null | undefined) {
  return getPaymentProviderLabel(provider);
}

function paymentConfig(c: any) {
  const alipayQrUrl = text(c.env.ALIPAY_QR_URL);
  const wechatQrUrl = text(c.env.WECHAT_QR_URL);
  return {
    alipay_qr_url: alipayQrUrl || null,
    wechat_qr_url: wechatQrUrl || null,
  };
}

type RealtimeNotificationType = "new_order" | "payment_pending";

interface RealtimeNotificationOrder {
  id: number;
  order_number: string;
  amount?: number | null;
  payment_provider?: string | null;
  created_at: string;
  updated_at?: string | null;
}

function realtimeNotificationLabel(type: RealtimeNotificationType): string {
  return type === "payment_pending" ? "用户已提交付款，待确认" : "新订单";
}

function realtimeNotificationTitle(type: RealtimeNotificationType): string {
  return type === "payment_pending" ? "待确认付款" : "新订单";
}

function adminOrderUrl(c: any, orderId: number): string {
  const url = new URL("/admin", c.req.url);
  url.searchParams.set("order_id", String(orderId));
  return url.toString();
}

function realtimeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function queueRealtimeNotification(
  c: any,
  input: {
    type: RealtimeNotificationType;
    order: RealtimeNotificationOrder;
    occurred_at: string;
  },
) {
  const webhookUrl = text(c.env.NOTIFY_WEBHOOK_URL);
  if (!webhookUrl) return;

  const amount = input.order.amount ?? SERVICE_PRICE_CNY;
  const providerText = paymentProviderText(input.order.payment_provider) || "未选择";
  const eventKey =
    input.type === "new_order"
      ? `new_order:${input.order.id}`
      : `payment_pending:${input.order.id}:${input.occurred_at}`;
  const payload = {
    event_key: eventKey,
    type: input.type,
    type_text: realtimeNotificationLabel(input.type),
    order_id: input.order.id,
    order_number: input.order.order_number,
    amount,
    amount_text: `¥${amount}`,
    payment_provider: input.order.payment_provider || null,
    payment_provider_text: providerText,
    occurred_at: input.occurred_at,
    admin_order_url: adminOrderUrl(c, input.order.id),
  };

  const task = sendRealtimeNotification(c.env.DB, webhookUrl, payload);
  if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(task);
}

async function sendRealtimeNotification(
  db: D1Database,
  webhookUrl: string,
  payload: {
    event_key: string;
    type: RealtimeNotificationType;
    order_id: number;
    order_number: string;
    [key: string]: unknown;
  },
): Promise<void> {
  const now = nowIso();
  try {
    const inserted = await db
      .prepare(
        `insert into notification_webhook_deliveries(event_key,type,order_id,status,attempts,last_error,created_at,updated_at)
         values(?,?,?,?,?,?,?,?)
         on conflict(event_key) do nothing`,
      )
      .bind(payload.event_key, payload.type, payload.order_id, "queued", 0, null, now, now)
      .run();
    if (Number(inserted.meta?.changes || 0) !== 1) return;

    const barkRequest = buildBarkRequest(webhookUrl, payload);
    const response = barkRequest
      ? await fetch(barkRequest.url, barkRequest.init)
      : await fetch(webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
    if (!response.ok) {
      const errorText = `HTTP ${response.status}`;
      await db
        .prepare("update notification_webhook_deliveries set status=?, attempts=1, last_error=?, updated_at=? where event_key=?")
        .bind("failed", errorText, nowIso(), payload.event_key)
        .run();
      console.error("server_error", {
        time: nowIso(),
        request_id: "background",
        path: "notification_webhook",
        status_code: response.status,
        error_type: "notify_webhook_failed",
      });
      await recordNotificationFailure(db, webhookUrl, "notify_webhook_failed");
      return;
    }

    await db
      .prepare("update notification_webhook_deliveries set status=?, attempts=1, last_error=null, updated_at=? where event_key=?")
      .bind("sent", nowIso(), payload.event_key)
      .run();
    await resetNotificationFailure(db);
  } catch {
    console.error("server_error", {
      time: nowIso(),
      request_id: "background",
      path: "notification_webhook",
      status_code: 502,
      error_type: "notify_webhook_failed",
    });
    await recordNotificationFailure(db, webhookUrl, "notify_webhook_exception");
  }
}

async function sendSystemAlert(db: D1Database, webhookUrl: string, alertKey: string, title: string, body: string): Promise<void> {
  const now = nowIso();
  const existing = await db.prepare("select last_sent_at from system_alert_state where alert_key=?").bind(alertKey).first<{ last_sent_at: string | null }>();
  if (existing?.last_sent_at && Date.now() - Date.parse(existing.last_sent_at) < SYSTEM_ALERT_COOLDOWN_SECONDS * 1000) return;

  await db
    .prepare(
      `insert into system_alert_state(alert_key,last_sent_at,failure_count,updated_at)
       values(?,?,0,?)
       on conflict(alert_key) do update set last_sent_at=excluded.last_sent_at, updated_at=excluded.updated_at`,
    )
    .bind(alertKey, now, now)
    .run();

  try {
    const barkRequest = buildBarkSystemRequest(webhookUrl, title, body);
    const response = barkRequest
      ? await fetch(barkRequest.url, barkRequest.init)
      : await fetch(webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title, body, occurred_at: now }),
        });
    if (!response.ok) {
      console.error("server_error", {
        time: nowIso(),
        request_id: "background",
        path: "system_alert",
        status_code: response.status,
        error_type: "system_alert_failed",
      });
    }
  } catch {
    console.error("server_error", {
      time: nowIso(),
      request_id: "background",
      path: "system_alert",
      status_code: 502,
      error_type: "system_alert_failed",
    });
  }
}

async function recordNotificationFailure(db: D1Database, webhookUrl: string, errorType: string): Promise<void> {
  const row = await db
    .prepare(
      `insert into system_alert_state(alert_key,last_sent_at,failure_count,updated_at)
       values('bark_delivery_failure',null,1,?)
       on conflict(alert_key) do update set failure_count=failure_count+1, updated_at=excluded.updated_at
       returning failure_count`,
    )
    .bind(nowIso())
    .first<{ failure_count: number | string }>();
  if (Number(row?.failure_count || 0) >= 3) {
    await sendSystemAlert(db, webhookUrl, "bark_delivery_failure", "IDVexa Bark 推送连续失败", `通知系统连续失败，请检查 Bark 配置。\n错误类型：${safeErrorType(errorType)}`);
  }
}

async function resetNotificationFailure(db: D1Database): Promise<void> {
  await db.prepare("update system_alert_state set failure_count=0, updated_at=? where alert_key='bark_delivery_failure'").bind(nowIso()).run();
}

function buildBarkRequest(
  webhookUrl: string,
  payload: {
    type: RealtimeNotificationType;
    order_number: string;
    amount?: unknown;
    amount_text?: unknown;
    payment_provider_text?: unknown;
    admin_order_url?: unknown;
  },
): { url: string; init: RequestInit } | null {
  try {
    const original = new URL(webhookUrl);
    if (original.hostname !== "api.day.app") return null;

    const deviceKey = original.pathname.split("/").filter(Boolean)[0];
    if (!deviceKey) return null;

    const title = realtimeNotificationTitle(payload.type);
    const amountText = text(payload.amount_text) || `¥${payload.amount ?? SERVICE_PRICE_CNY}`;
    const providerText = text(payload.payment_provider_text) || "未选择";
    const body = [`订单号：${payload.order_number}`, `金额：${amountText}`, `付款方式：${providerText}`].join("\n");
    const barkUrl = new URL(
      `/${encodeURIComponent(deviceKey)}/${encodeURIComponent(title)}/${encodeURIComponent(body)}`,
      original.origin,
    );

    original.searchParams.forEach((value, key) => {
      barkUrl.searchParams.set(key, value);
    });

    const adminUrl = text(payload.admin_order_url);
    if (adminUrl) barkUrl.searchParams.set("url", adminUrl);

    return {
      url: barkUrl.toString(),
      init: { method: "GET" },
    };
  } catch {
    return null;
  }
}

function buildBarkSystemRequest(webhookUrl: string, title: string, body: string): { url: string; init: RequestInit } | null {
  try {
    const original = new URL(webhookUrl);
    if (original.hostname !== "api.day.app") return null;
    const deviceKey = original.pathname.split("/").filter(Boolean)[0];
    if (!deviceKey) return null;
    const barkUrl = new URL(`/${encodeURIComponent(deviceKey)}/${encodeURIComponent(title)}/${encodeURIComponent(body)}`, original.origin);
    original.searchParams.forEach((value, key) => {
      barkUrl.searchParams.set(key, value);
    });
    return { url: barkUrl.toString(), init: { method: "GET" } };
  } catch {
    return null;
  }
}

async function checkSystemStatus(c: any) {
  const now = nowIso();
  let d1Status: "ok" | "error" = "ok";
  try {
    await c.env.DB.prepare("select 1 as ok").first();
  } catch {
    d1Status = "error";
  }

  const webhookConfigured = Boolean(text(c.env.NOTIFY_WEBHOOK_URL));
  const recentFailed = (await c.env.DB
    .prepare("select count(*) as count from notification_webhook_deliveries where status='failed' and created_at >= datetime('now','-24 hours')")
    .first()
    .catch(() => ({ count: 0 }))) as { count: number | string } | null;
  const alertState = (await c.env.DB
    .prepare("select failure_count, last_sent_at from system_alert_state where alert_key='bark_delivery_failure'")
    .first()
    .catch(() => null)) as { failure_count: number | string; last_sent_at: string | null } | null;
  const errors = (await c.env.DB
    .prepare(
      `select
        sum(case when created_at >= datetime('now','-1 hour') then 1 else 0 end) as last_hour,
        count(*) as last_24h
       from system_error_logs
       where created_at >= datetime('now','-24 hours')`,
    )
    .first()
    .catch(() => ({ last_hour: 0, last_24h: 0 }))) as { last_hour: number | string | null; last_24h: number | string | null } | null;
  const consecutiveFailures = Number(alertState?.failure_count || 0);

  return {
    version: APP_VERSION,
    checked_at: now,
    worker: { status: "ok", version: APP_VERSION },
    d1: { status: d1Status },
    notifications: {
      status: webhookConfigured ? (consecutiveFailures >= 3 ? "degraded" : "ok") : "disabled",
      provider: webhookConfigured ? "bark_or_webhook" : "not_configured",
      configured: webhookConfigured,
      recent_failed_count: Number(recentFailed?.count || 0),
      consecutive_failed_count: consecutiveFailures,
      last_alert_at: alertState?.last_sent_at || null,
    },
    recent_errors: {
      last_hour: Number(errors?.last_hour || 0),
      last_24h: Number(errors?.last_24h || 0),
    },
  };
}

function progressTextFromOrder(order: { status: OrderStatus; customer_message: string | null }): string {
  const custom = text(order.customer_message).trim();
  return custom || getOrderProgressLabel(order.status);
}

function publicProgressStep(step: unknown): string {
  const value = text(step).trim();
  if (!value) return "正在为您处理。";
  if (value.includes("注册任务待处理") || value.includes("测试任务待处理")) return "已进入办理队列，正在准备注册。";
  if (value.includes("邮箱/短信验证已提交")) return "已收到验证信息，正在继续办理。";
  if (value.includes("等待客户完成 Apple 验证")) return "正在等待您完成 Apple 验证。";
  if (value.includes("等待目标地区 VPN 确认")) return "已选择目标地区，正在等待网络环境确认。";
  if (value.includes("目标地区 VPN 已确认")) return "网络环境已确认，正在继续办理。";
  if (value.includes("任务已领取")) return "正在启动办理流程。";
  if (value.includes("处理完成") || value.toLowerCase() === "completed") return "办理完成。";
  if (/executor|automation|needs_human|dry run|test mode|locked_by|captcha|required/i.test(value)) return "正在为您处理。";
  return value;
}

function customerFeedbackForOrder(order: any, automationJob?: any | null) {
  const paymentStatus = order.payment_status || "unpaid";
  const orderStatus = order.status || "pending";
  const jobStatus = automationJob?.status || "";
  const updatedAt = automationJob?.updated_at || order.updated_at || order.created_at || null;
  const verificationUrl =
    automationJob?.verification_url || (automationJob?.verification_token ? `/verify/${automationJob.verification_token}` : null);

  if (orderStatus === "cancelled") {
    return {
      title: "订单已取消",
      message: "这笔订单已取消，如需继续办理请重新提交。",
      progress: "订单已取消。",
      updated_at: updatedAt,
      poll: false,
      poll_interval_ms: 0,
    };
  }
  if (paymentStatus === "refunded") {
    return {
      title: "已退款",
      message: "这笔订单已完成退款处理。",
      progress: "退款已处理。",
      updated_at: updatedAt,
      poll: false,
      poll_interval_ms: 0,
    };
  }
  if (orderStatus === "completed" || jobStatus === "completed") {
    return {
      title: "办理完成",
      message: "您的订单已办理完成，请按页面提示核对结果。",
      progress: "办理完成。",
      updated_at: updatedAt,
      poll: false,
      poll_interval_ms: 0,
    };
  }
  if (paymentStatus === "unpaid") {
    return {
      title: "等待付款",
      message: "请完成付款后点击“我已付款”，我们会尽快确认。",
      progress: "等待您完成付款。",
      updated_at: updatedAt,
      poll: true,
      poll_interval_ms: 5000,
    };
  }
  if (paymentStatus === "pending_confirmation") {
    return {
      title: "付款待确认",
      message: "已收到您的付款提交，工作人员确认后会继续处理。",
      progress: "等待工作人员确认付款。",
      updated_at: updatedAt,
      poll: true,
      poll_interval_ms: 5000,
    };
  }
  if (jobStatus === "waiting_customer") {
    const step = text(automationJob?.current_step);
    if (step.includes("验证") && verificationUrl) {
      return {
        title: "需要您完成验证",
        message: "办理过程中需要您完成一次验证，请点击下方入口提交收到的验证信息。",
        progress: "等待您完成验证后继续办理。",
        updated_at: updatedAt,
        poll: true,
        poll_interval_ms: 5000,
        action: {
          label: "打开验证入口",
          url: verificationUrl,
        },
      };
    }
    return {
      title: "等待确认后继续",
      message: "当前步骤需要确认后继续，我们会按流程推进。",
      progress: publicProgressStep(step),
      updated_at: updatedAt,
      poll: true,
      poll_interval_ms: 5000,
    };
  }
  if (jobStatus === "needs_human" || jobStatus === "failed" || orderStatus === "needs_human") {
    return {
      title: "需要人工处理",
      message: "订单办理中遇到需要人工确认的情况，工作人员会继续跟进。",
      progress: "工作人员正在处理，请留意后续进度。",
      updated_at: updatedAt,
      poll: true,
      poll_interval_ms: 5000,
    };
  }
  if (jobStatus === "queued") {
    return {
      title: "付款已确认，正在为您处理",
      message: "付款已确认，订单已进入办理队列。",
      progress: publicProgressStep(automationJob?.current_step || "Apple 注册任务待处理"),
      updated_at: updatedAt,
      poll: true,
      poll_interval_ms: 5000,
    };
  }
  if (jobStatus === "in_progress" || orderStatus === "in_progress" || paymentStatus === "paid") {
    return {
      title: "付款已确认，正在为您处理",
      message: "付款已确认，工作人员和系统正在继续办理。",
      progress: publicProgressStep(automationJob?.current_step || order.current_step),
      updated_at: updatedAt,
      poll: true,
      poll_interval_ms: 5000,
    };
  }
  return {
    title: "正在为您处理",
    message: "订单已收到，我们会按流程继续处理。",
    progress: progressTextFromOrder(order),
    updated_at: updatedAt,
    poll: true,
    poll_interval_ms: 5000,
  };
}

function validateOrder(payload: Partial<CreateOrderInput>): string[] {
  const required: Array<keyof CreateOrderInput> = [
    "service_type",
    "device_type",
    "target_region",
    "first_name",
    "last_name",
    "phone",
    "email",
  ];

  const errors: string[] = [];
  for (const key of required) {
    if (!text(payload[key])) errors.push(`${key} 为必填项`);
  }

  if (payload.service_type && !SERVICE_TYPES.includes(payload.service_type as (typeof SERVICE_TYPES)[number])) {
    errors.push("服务类型不在允许范围内");
  }

  const deviceType = text(payload.device_type);
  if (deviceType && !["iPhone", "iPad", "Mac"].includes(deviceType)) {
    errors.push("使用设备只能选择 iPhone、iPad 或 Mac");
  }

  for (const [key, max] of Object.entries(fieldLengthLimits) as Array<[keyof CreateOrderInput, number]>) {
    if (text(payload[key]).length > max) errors.push(`${key} 长度过长`);
  }

  if (text(payload.first_name) && !englishNamePattern.test(text(payload.first_name))) errors.push("英文 First Name 格式不正确");
  if (text(payload.last_name) && !englishNamePattern.test(text(payload.last_name))) errors.push("英文 Last Name 格式不正确");
  if (text(payload.phone) && !phonePattern.test(text(payload.phone))) errors.push("手机号格式不正确");
  if (text(payload.email) && !emailPattern.test(text(payload.email))) errors.push("邮箱格式不正确");

  const sensitiveText = `${text(payload.service_type)} ${text(payload.device_type)} ${text(payload.target_region)} ${text(payload.first_name)} ${text(payload.last_name)} ${text(payload.error_message)} ${text(payload.description)} ${text(payload.issue_type)}`;
  if (sensitiveInput.test(sensitiveText)) {
    errors.push("请勿提交密码、恢复密钥、银行卡或身份证相关敏感信息");
  }
  return errors;
}

async function renderAsset(c: any, path: string) {
  if (!c.env.ASSETS) return fail(c, 500, "assets_not_configured", "ASSETS 未配置");
  const url = new URL(path, c.req.url);
  const response = await c.env.ASSETS.fetch(
    new Request(url.toString(), {
      method: "GET",
      headers: c.req.raw.headers,
    }),
  );
  return secureResponse(response);
}

async function isConfiguredAdmin(c: any): Promise<boolean> {
  return !!(c.env.ADMIN_LOGIN_SECRET && c.env.ADMIN_SESSION_SECRET);
}

async function ensureAdminSecret(c: any) {
  if (!(await isConfiguredAdmin(c))) {
    return fail(
      c,
      500,
      "admin_not_configured",
      "后台暂不可用，请稍后再试。",
    );
  }
  return null;
}

async function checkAdminSession(c: any): Promise<boolean> {
  if (!(await isConfiguredAdmin(c))) return false;
  const token = getCookie(c, ADMIN_SESSION_COOKIE);
  if (!token) return false;
  return isAdminLoggedIn(c);
}

function requireAdmin(c: any) {
  return checkAdminSession(c).then((ok) => {
    if (!ok) return fail(c, 401, "unauthorized", "未登录");
    return null;
  });
}

function requireAutomationToken(c: any) {
  const token = c.req.header("authorization") || "";
  const expect = c.env.AUTOMATION_API_TOKEN;
  if (!expect) return fail(c, 500, "automation_not_configured", "AUTOMATION_API_TOKEN 未配置");
  if (!token.startsWith("Bearer ")) return fail(c, 401, "unauthorized", "缺少 Authorization: Bearer");
  if (!constantTimeEquals(token.slice(7), expect)) return fail(c, 403, "forbidden", "Token 无效");
  return null;
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) diff |= (a[i] || 0) ^ (b[i] || 0);
  return diff === 0;
}

function automationJobView(job: any) {
  if (!job) return null;
  const { verification_token: verificationToken, ...safeJob } = job;
  return {
    ...safeJob,
    status_text: getAutomationStatusLabel(job.status),
    verification_url: verificationToken ? `/verify/${verificationToken}` : null,
  };
}

function renderVerificationPage(input: { order_number?: string | null; status?: string | null; message?: string; error?: boolean }) {
  const title = input.error ? "验证暂不可用" : "客户验证中心";
  const message = input.message || "请输入 Apple 发送到邮箱或手机的验证码。验证码只用于继续当前任务，不会保存。";
  return new Response(
    `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} - IDVexa</title>
  <link rel="stylesheet" href="/style.css" />
</head>
<body>
  <main class="page-wrap">
    <section class="panel">
      <span class="eyebrow">APPLE ACCOUNT</span>
      <h1>${escapeHtml(title)}</h1>
      ${input.order_number ? `<p><strong>订单号：</strong>${escapeHtml(input.order_number)}</p>` : ""}
      <p>${escapeHtml(message)}</p>
      ${input.error ? "" : `
        <form method="post" class="order-form">
          <label>验证码
            <input name="verification_code" inputmode="numeric" autocomplete="one-time-code" required />
          </label>
          <p class="muted">遇到 CAPTCHA、Apple 风控或不确定内容时，请停止并联系人工处理。</p>
          <button class="btn" type="submit">提交并继续任务</button>
        </form>
      `}
    </section>
  </main>
</body>
</html>`,
    { headers: { "content-type": "text/html; charset=utf-8" }, status: input.error ? 404 : 200 },
  );
}

function automationErrorResponse(c: any, error: unknown) {
  if (error instanceof AutomationStateError) return fail(c, error.status, error.code, error.message);
  throw error;
}

app.get("/", (c) => renderAsset(c, "/index.html"));
app.get("/order", (c) => renderAsset(c, "/order.html"));
app.get("/privacy", (c) => renderAsset(c, "/privacy.html"));
app.get("/terms", (c) => renderAsset(c, "/terms.html"));
app.get("/healthz", async (c) => ok(c, await checkSystemStatus(c)));
app.get("/verify/:token", async (c) => {
  const token = text(c.req.param("token"));
  if (!token || token.length > 80) return renderVerificationPage({ error: true, message: "验证链接格式不正确。" });
  const job = await getAutomationJobByVerificationToken(c.env.DB, token);
  if (!job) return renderVerificationPage({ error: true, message: "验证链接不存在或已失效。" });
  const order = await getOrderById(c.env.DB, job.order_id);
  return renderVerificationPage({ order_number: order?.order_number || "", status: job.status });
});
app.post("/verify/:token", async (c) => {
  const token = text(c.req.param("token"));
  if (!token || token.length > 80) return renderVerificationPage({ error: true, message: "验证链接格式不正确。" });
  const contentType = text(c.req.header("content-type"));
  let verificationCode = "";
  if (contentType.includes("application/json")) {
    const json = await readJsonBody(c);
    if (!json.ok) return json.response;
    verificationCode = text(json.value.verification_code);
  } else {
    const form = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    verificationCode = text(form.verification_code);
  }
  if (!verificationCode) {
    return new Response(renderVerificationPage({ error: false, message: "请输入验证码后再提交。" }).body, {
      status: 400,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
  try {
    const result = await submitAppleVerification(c.env.DB, token);
    const order = await getOrderById(c.env.DB, result.job.order_id);
    return renderVerificationPage({
      order_number: order?.order_number || "",
      message: result.changed ? "已收到验证信息，任务会自动继续。" : "验证信息此前已收到，请勿重复提交。",
    });
  } catch (error) {
    if (error instanceof AutomationStateError) {
      return new Response(
        `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><link rel="stylesheet" href="/style.css" /><title>验证暂不可用</title></head><body><main class="page-wrap"><section class="panel"><h1>验证暂不可用</h1><p>${escapeHtml(error.message)}</p></section></main></body></html>`,
        { status: error.status, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    throw error;
  }
});
app.get("/admin/login", (c) => renderAsset(c, "/admin_login.html"));
app.get("/admin", async (c) => {
  if (!(await checkAdminSession(c))) return c.redirect("/admin/login");
  return renderAsset(c, "/admin.html");
});
app.get("/admin.html", async (c) => {
  if (!(await checkAdminSession(c))) return c.redirect("/admin/login");
  return renderAsset(c, "/admin.html");
});

app.use("/api/*", async (c, next) => {
  try {
    await next();
  } catch (err) {
    await recordSanitizedError(c, 500, "api_server_error");
    logServerError("api_server_error", err, { request_id: getRequestId(c), path: new URL(c.req.url).pathname, status_code: 500 });
    return fail(c, 500, "server_error", "服务器异常，请稍后重试");
  }
});

app.post("/api/diagnosis", async (c) => {
  const limited = await rateLimit(c, "diagnosis", 60, 60);
  if (limited) return limited;
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const payload = json.value;
  const input = {
    service_type: text(payload.service_type),
    device_type: text(payload.device_type),
    target_region: text(payload.target_region),
    issue_type: text(payload.issue_type),
    error_message: text(payload.error_message),
  };
  if (!input.device_type || !input.target_region || !input.issue_type || !input.error_message) {
    return fail(c, 400, "bad_request", "缺少诊断必填字段");
  }
  if (input.device_type.length > 80 || input.target_region.length > 40 || input.issue_type.length > 120 || input.error_message.length > 300) {
    return fail(c, 400, "bad_request", "诊断内容过长，请精简后再试");
  }
  return ok(c, diagnosisProvider.diagnose(input));
});

app.post("/api/orders", async (c) => {
  const limited = await rateLimit(c, "orders:create", 30, 600);
  if (limited) return limited;
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value as Partial<CreateOrderInput>;
  const errors = validateOrder(body);
  if (errors.length) return fail(c, 400, "bad_request", errors.join("；"));

  const phone = text(body.phone);
  const email = text(body.email).toLowerCase();
  const serviceType = (text(body.service_type) || "海外账户注册协助") as CreateOrderInput["service_type"];
    const input: CreateOrderInput = {
      service_type: serviceType,
      device_type: text(body.device_type),
      target_region: text(body.target_region),
      first_name: text(body.first_name),
      last_name: text(body.last_name),
      issue_type: "账户注册协助",
      error_message: "无",
      description: "用户通过精简表单提交海外账户注册协助需求。",
      phone,
      email,
      contact_type: "手机和邮箱",
      contact_value: `${phone} / ${email}`,
    };

  const lookupCode = await createLookupCode();
  const lookupCodeHash = await generateLookupHash(lookupCode, c.env.LOOKUP_CODE_PEPPER || "");
  try {
    const duplicateWindowStart = new Date(Date.now() - 60 * 1000).toISOString();
    const duplicate = await c.env.DB
      .prepare(
        `select id from orders
         where phone = ? and email = ? and service_type = ? and target_region = ?
           and issue_type = ? and error_message = ? and description = ? and created_at >= ?
         order by id desc limit 1`,
      )
      .bind(phone, email, input.service_type, input.target_region, input.issue_type, input.error_message, input.description, duplicateWindowStart)
      .first<{ id: number }>();
    if (duplicate) return fail(c, 409, "duplicate_order", "刚刚已提交过相同需求，请勿重复提交");

    const { id, order_number, created_at } = await createOrder(c.env.DB, input, lookupCodeHash, nowIso());
    queueRealtimeNotification(c, {
      type: "new_order",
      order: {
        id,
        order_number,
        amount: SERVICE_PRICE_CNY,
        payment_provider: null,
        created_at,
        updated_at: created_at,
      },
      occurred_at: created_at,
    });
    return ok(c, {
      id,
      order_number,
      lookup_code: lookupCode,
      created_at,
      target_region: input.target_region,
      target_region_display: getTargetRegionDisplayName(input.target_region),
      device_type: input.device_type,
      first_name: input.first_name,
      last_name: input.last_name,
      price_cny: SERVICE_PRICE_CNY,
      currency: "CNY",
      status: "pending",
      status_text: statusText("pending"),
    payment_status: "unpaid",
    payment_status_text: paymentStatusText("unpaid"),
    payment_provider: null,
    payment_provider_text: null,
    customer_feedback: customerFeedbackForOrder({
      status: "pending",
      payment_status: "unpaid",
      customer_message: null,
      current_step: null,
      created_at,
      updated_at: created_at,
    }),
    ...paymentConfig(c),
    });
  } catch (error) {
    logServerError("create_order_failed", error);
    return fail(c, 500, "server_error", "创建订单失败");
  }
});

app.get("/api/orders/lookup", async (c) => {
  const limited = await rateLimit(c, "orders:lookup", 80, 600);
  if (limited) return limited;
  const order_number = text(c.req.query("order_number"));
  const lookup_code = text(c.req.query("lookup_code"));
  if (!order_number || !lookup_code) return fail(c, 400, "bad_request", "请填写订单号与查询码");
  if (order_number.length > 32 || lookup_code.length > 32) return fail(c, 400, "bad_request", "订单号或查询码格式不正确");

  const hash = await generateLookupHash(lookup_code, c.env.LOOKUP_CODE_PEPPER || "");
  const order = await getOrderByNumberAndLookup(c.env.DB, order_number, hash);
  if (!order) return fail(c, 404, "not_found", "订单号或查询码错误");

  const timeline = await getOrderTimeline(c.env.DB, order.id, "customer");
  const automationJob = await getAutomationJobByOrderId(c.env.DB, order.id);
  return ok(c, {
    order_number: order.order_number,
    service_type: order.service_type,
    target_region: order.target_region,
    target_region_display: getTargetRegionDisplayName(order.target_region),
    amount: order.amount ?? SERVICE_PRICE_CNY,
    price_cny: order.amount ?? SERVICE_PRICE_CNY,
    currency: "CNY",
    status: order.status,
    status_text: statusText(order.status),
    payment_status: order.payment_status || "unpaid",
    payment_status_text: paymentStatusText(order.payment_status),
    payment_provider: order.payment_provider || null,
    payment_provider_text: paymentProviderText(order.payment_provider),
    ...paymentConfig(c),
    created_at: order.created_at,
    updated_at: order.updated_at,
    progress: progressTextFromOrder(order),
    processing_note: progressTextFromOrder(order),
    customer_feedback: customerFeedbackForOrder(order, automationJob),
    timeline: timeline.map((entry) => ({
      step: entry.message,
      at: entry.created_at,
    })),
  });
});

app.post("/api/orders/payment-submitted", async (c) => {
  const limited = await rateLimit(c, "orders:payment", 40, 600);
  if (limited) return limited;
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const orderNumber = text(body.order_number);
  const lookupCode = text(body.lookup_code);
  const paymentProvider = text(body.payment_provider);
  if (!orderNumber || !lookupCode) return fail(c, 400, "bad_request", "请填写订单号与查询码");
  if (orderNumber.length > 32 || lookupCode.length > 32) return fail(c, 400, "bad_request", "订单号或查询码格式不正确");
  if (!isValidPaymentProvider(paymentProvider)) return fail(c, 400, "bad_request", "请选择支付宝或微信支付");

  const hash = await generateLookupHash(lookupCode, c.env.LOOKUP_CODE_PEPPER || "");
  const order = await getOrderByNumberAndLookup(c.env.DB, orderNumber, hash);
  if (!order) return fail(c, 404, "not_found", "订单号或查询码错误");
  if ((order.payment_status || "unpaid") !== "unpaid") {
    return fail(c, 409, "payment_already_submitted", "当前付款状态不是待付款，请勿重复提交");
  }

  const updated = await updateOrder(c.env.DB, order.id, {
    payment_status: "pending_confirmation",
    payment_provider: paymentProvider,
  });
  queueRealtimeNotification(c, {
    type: "payment_pending",
    order: {
      id: updated.id,
      order_number: updated.order_number,
      amount: updated.amount ?? SERVICE_PRICE_CNY,
      payment_provider: updated.payment_provider,
      created_at: updated.created_at,
      updated_at: updated.updated_at,
    },
    occurred_at: updated.updated_at,
  });
  return ok(c, {
    order_number: updated.order_number,
    amount: updated.amount ?? SERVICE_PRICE_CNY,
    price_cny: updated.amount ?? SERVICE_PRICE_CNY,
    currency: "CNY",
    payment_status: updated.payment_status || "pending_confirmation",
    payment_status_text: paymentStatusText(updated.payment_status),
    payment_provider: updated.payment_provider || null,
    payment_provider_text: paymentProviderText(updated.payment_provider),
    customer_feedback: customerFeedbackForOrder(updated),
    updated_at: updated.updated_at,
  });
});

app.post("/api/admin/login", async (c) => {
  const limited = await rateLimit(c, "admin:login", 10, 600);
  if (limited) return limited;
  const configErr = await ensureAdminSecret(c);
  if (configErr) return configErr;
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const password = text(body.password);
  if (!password) return fail(c, 400, "bad_request", "请输入管理员登录凭证");
  if (!constantTimeEquals(password, c.env.ADMIN_LOGIN_SECRET || "")) return fail(c, 401, "unauthorized", "登录失败");
  await createAdminSession(c);
  return ok(c, { logged_in: true });
});

app.post("/api/admin/logout", (c) => {
  const originErr = requireSameOrigin(c);
  if (originErr) return originErr;
  destroyAdminSession(c);
  return ok(c, { ok: true });
});

app.get("/api/admin/me", async (c) => {
  const configErr = await ensureAdminSecret(c);
  if (configErr) return configErr;
  const adminErr = await requireAdmin(c);
  if (adminErr) return adminErr;
  return ok(c, { logged_in: true });
});

app.use("/api/admin/*", async (c, next) => {
  const configErr = await ensureAdminSecret(c);
  if (configErr) return configErr;
  const adminErr = await requireAdmin(c);
  if (adminErr) return adminErr;
  const originErr = requireSameOrigin(c);
  if (originErr) return originErr;
  await next();
});

app.get("/api/admin/dashboard", async (c) => {
  const counts = await getDashboardCounts(c.env.DB);
  const today = nowIso().slice(0, 10);
  const paymentStats = await c.env.DB
    .prepare(
      `select
        sum(case when payment_status = 'pending_confirmation' then 1 else 0 end) as payment_pending,
        coalesce(sum(case when payment_status = 'paid' and substr(updated_at, 1, 10) = ? then amount else 0 end), 0) as today_paid_amount
       from orders
       where archived_at is null`,
    )
    .bind(today)
    .first<{ payment_pending: number | null; today_paid_amount: number | null }>();
  return ok(c, {
    total: counts.total,
    archived: counts.archived,
    today_new: counts.today_new,
    pending: counts.pending,
    payment_pending: Number(paymentStats?.payment_pending || 0),
    today_paid_amount: Number(paymentStats?.today_paid_amount || 0),
    in_review: counts.in_review,
    in_progress: counts.in_progress,
    waiting_customer: counts.waiting_customer,
    needs_human: counts.needs_human,
    completed: counts.completed,
    cancelled: counts.cancelled,
    automation_queued: counts.automation_queued,
    automation_claimed: counts.automation_claimed,
    automation_running: counts.automation_running,
    automation_waiting_customer: counts.automation_waiting_customer,
    automation_retry_wait: counts.automation_retry_wait,
    automation_needs_human: counts.automation_needs_human,
    automation_completed: counts.automation_completed,
    automation_failed: counts.automation_failed,
    automation_lease_alerts: counts.automation_lease_alerts,
    automation_waiting_customer_alerts: counts.automation_waiting_customer_alerts,
  });
});

app.get("/api/admin/notifications", async (c) => {
  const notifications = await listAdminNotifications(c.env.DB, { limit: 80 });
  const highPriorityCount = notifications.filter((item) => item.priority === "high").length;
  return ok(c, {
    unhandled_count: notifications.length,
    high_priority_count: highPriorityCount,
    items: notifications,
  });
});

app.get("/api/admin/system-status", async (c) => ok(c, await checkSystemStatus(c)));

app.post("/api/admin/system-status/test-error", async (c) => {
  await recordSanitizedError(c, 500, "monitoring_test_error");
  return fail(c, 500, "monitoring_test_error", "监控测试错误已记录");
});

app.get("/api/admin/orders", async (c) => {
  const q = text(c.req.query("q"));
  const status = text(c.req.query("status")) as OrderStatus;
  const payment_status = text(c.req.query("payment_status")) as PaymentStatus;
  const service_type = text(c.req.query("service"));
  const quick = text(c.req.query("quick"));
  const archived = text(c.req.query("archived"));
  const sort = c.req.query("sort") === "asc" ? "asc" : "desc";

  if (status && !isValidOrderStatus(status)) {
    return fail(c, 400, "bad_request", "状态参数非法");
  }
  if (payment_status && !isValidPaymentStatus(payment_status)) {
    return fail(c, 400, "bad_request", "付款状态参数非法");
  }
  if (quick && quick !== "today_new" && quick !== "today_paid") {
    return fail(c, 400, "bad_request", "快捷筛选参数非法");
  }
  if (archived && archived !== "1" && archived !== "true") {
    return fail(c, 400, "bad_request", "归档筛选参数非法");
  }

  const orders = await listAdminOrders(c.env.DB, {
    q: q || undefined,
    status: status || undefined,
    payment_status: payment_status || undefined,
    service_type: service_type || undefined,
    quick: quick === "today_new" || quick === "today_paid" ? quick : undefined,
    archived: archived === "1" || archived === "true",
    sort,
    limit: 200,
  });
  return ok(
    c,
    orders.map((item) => ({
      id: item.id,
      order_number: item.order_number,
      service_type: item.service_type,
      target_region: item.target_region,
      target_region_display: getTargetRegionDisplayName(item.target_region),
      phone: item.phone,
      email: item.email,
      contact_type: item.contact_type,
      contact_value: item.contact_value,
      amount: item.amount,
      payment_status: item.payment_status || "unpaid",
      payment_status_text: paymentStatusText(item.payment_status),
      payment_provider: item.payment_provider || null,
      payment_provider_text: paymentProviderText(item.payment_provider),
      status: item.status,
      status_text: statusText(item.status),
      archived_at: item.archived_at || null,
      archived: Boolean(item.archived_at),
      created_at: item.created_at,
      updated_at: item.updated_at,
    })),
  );
});

app.get("/api/admin/orders/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "订单ID非法");
  const order = await getOrderById(c.env.DB, id);
  if (!order) return fail(c, 404, "not_found", "订单不存在");

  const events = await getOrderTimeline(c.env.DB, id, "internal");
  const automationJob = await getAutomationJobByOrderId(c.env.DB, id);
  return ok(c, {
    order: {
      ...order,
      archived: Boolean(order.archived_at),
      target_region_display: getTargetRegionDisplayName(order.target_region),
      status_text: statusText(order.status),
      payment_status: order.payment_status || "unpaid",
      payment_status_text: paymentStatusText(order.payment_status),
      payment_provider: order.payment_provider || null,
      payment_provider_text: paymentProviderText(order.payment_provider),
      automation_status_text: getAutomationStatusLabel(order.automation_status || ""),
      current_step_text: order.current_step || statusText(order.status),
      needs_human_text: order.needs_human ? "是" : "否",
      progress: progressTextFromOrder(order),
    },
    automation: automationJob
      ? {
          ...automationJobView(automationJob),
          current_step_text: automationJob.current_step || "等待处理",
          executor: automationJob.locked_by || "未领取",
          needs_human: order.needs_human ? true : false,
        }
      : null,
    timeline: events.map((item) => ({
      ...item,
      visibility_text: item.visibility === "customer" ? "客户可见" : "内部可见",
      at: item.created_at,
    })),
  });
});

app.post("/api/admin/orders/:id/archive", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "订单ID非法");
  try {
    const updated = await setOrderArchived(c.env.DB, id, true);
    return ok(c, {
      id,
      archived: Boolean(updated.archived_at),
      archived_at: updated.archived_at || null,
      updated_at: updated.updated_at,
    });
  } catch {
    return fail(c, 404, "not_found", "订单不存在");
  }
});

app.post("/api/admin/orders/:id/unarchive", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "订单ID非法");
  try {
    const updated = await setOrderArchived(c.env.DB, id, false);
    return ok(c, {
      id,
      archived: Boolean(updated.archived_at),
      archived_at: updated.archived_at || null,
      updated_at: updated.updated_at,
    });
  } catch {
    return fail(c, 404, "not_found", "订单不存在");
  }
});

app.patch("/api/admin/orders/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "订单ID非法");

  const order = await getOrderById(c.env.DB, id);
  if (!order) return fail(c, 404, "not_found", "订单不存在");

  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const payload: {
    status?: OrderStatus;
    customer_message?: string;
    payment_status?: PaymentStatus;
    payment_provider?: PaymentProvider | null;
    internal_notes?: string;
    automation_status?: string;
    current_step?: string;
    needs_human?: boolean;
    error_code?: string | null;
    last_error?: string | null;
  } = {};

  if (typeof body.status === "string") {
    if (!isValidOrderStatus(body.status)) return fail(c, 400, "bad_request", "状态非法");
    payload.status = body.status;
  }
  if (typeof body.customer_message === "string") payload.customer_message = text(body.customer_message);
  if (typeof body.payment_status === "string") {
    const paymentStatus = text(body.payment_status);
    if (!isValidPaymentStatus(paymentStatus)) return fail(c, 400, "bad_request", "付款状态非法");
    payload.payment_status = paymentStatus;
  }
  if (typeof body.payment_provider === "string") {
    const provider = text(body.payment_provider);
    if (!isValidPaymentProvider(provider)) return fail(c, 400, "bad_request", "付款方式非法");
    payload.payment_provider = provider;
  }
  if (typeof body.internal_notes === "string") payload.internal_notes = text(body.internal_notes);
  if (typeof body.automation_status === "string") payload.automation_status = text(body.automation_status);
  if (typeof body.current_step === "string") payload.current_step = text(body.current_step);
  if (typeof body.needs_human === "boolean") payload.needs_human = body.needs_human;
  if (Object.prototype.hasOwnProperty.call(body, "error_code")) payload.error_code = body.error_code === null ? null : text(body.error_code);
  if (Object.prototype.hasOwnProperty.call(body, "last_error")) payload.last_error = body.last_error === null ? null : text(body.last_error);

  if (!Object.keys(payload).length) return fail(c, 400, "bad_request", "请填写至少一个可修改字段");

  const updated = await updateOrder(c.env.DB, id, payload);
  let finalOrder = updated;
  let appleTask: { created: boolean; job: ReturnType<typeof automationJobView> } | null = null;
  if (payload.payment_status === "paid" && order.service_type === "海外账户注册协助") {
    try {
      const result = await startAppleRegistrationTask(c.env.DB, id);
      appleTask = { created: result.created, job: automationJobView(result.job) };
      finalOrder = (await getOrderById(c.env.DB, id)) || updated;
    } catch (error) {
      return automationErrorResponse(c, error);
    }
  }
  return ok(c, {
    id,
    status: finalOrder.status,
    status_text: statusText(finalOrder.status),
    payment_status: finalOrder.payment_status || "unpaid",
    payment_status_text: paymentStatusText(finalOrder.payment_status),
    payment_provider: finalOrder.payment_provider || null,
    payment_provider_text: paymentProviderText(finalOrder.payment_provider),
    updated_at: finalOrder.updated_at,
    apple_task: appleTask,
  });
});

app.post("/api/admin/orders/:id/automation-test", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "订单ID非法");
  if (c.env.AUTOMATION_DRY_RUN === "false") return fail(c, 409, "dry_run_required", "只有 AUTOMATION_DRY_RUN=true 才能标记测试任务");
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const enabled = typeof body.automation_test === "boolean" ? body.automation_test : body.enabled !== false;
  const requestedMode = typeof body.executor_mode === "string" ? text(body.executor_mode) : "";
  const expectedMode = enabled ? "test" : "production";
  if (requestedMode && requestedMode !== expectedMode) {
    return fail(c, 400, "bad_request", `测试订单与执行器模式不匹配，应为 ${expectedMode}`);
  }
  try {
    return ok(c, await markOrderAutomationTest(c.env.DB, id, enabled));
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/admin/orders/:id/apple-task/start", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "订单ID非法");
  if (c.env.AUTOMATION_DRY_RUN === "false") return fail(c, 409, "dry_run_required", "当前只允许在 Dry Run 下启动 Apple 自动注册任务");
  try {
    const result = await startAppleRegistrationTask(c.env.DB, id);
    return ok(c, { created: result.created, job: automationJobView(result.job) });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/admin/automation/jobs/:id/pause", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  try {
    const result = await transitionAutomationToWaitingCustomer(c.env.DB, id, null, {
      current_step: "管理员暂停处理",
      customer_message: "订单暂时暂停处理，工作人员会继续跟进。",
      internal_message: "管理员手动暂停自动化任务。",
    }, true);
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/admin/automation/jobs/:id/resume", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  try {
    const result = await resumeAutomationJob(c.env.DB, id);
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/admin/automation/jobs/:id/vpn-ready", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  try {
    const result = await confirmAppleTaskVpnReady(c.env.DB, id);
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/admin/automation/jobs/:id/requeue", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  try {
    const result = await requeueAutomationJob(c.env.DB, id);
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/admin/automation/jobs/:id/needs-human", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  try {
    const result = await transitionAutomationToNeedsHuman(c.env.DB, id, null, text(body.reason) || "管理员标记需要人工处理。", true);
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/admin/automation/jobs/:id/cancel", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  try {
    const result = await cancelAutomationJob(c.env.DB, id);
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.get("/api/automation/health", (c) => ok(c, { ok: true, service: "automation", timestamp: nowIso() }));

app.get("/api/automation/jobs", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;
  const rows = await c.env.DB.prepare("select * from automation_jobs order by updated_at desc limit 100").all();
  return ok(c, (rows.results || []).map((job: any) => automationJobView(job)));
});

app.post("/api/automation/jobs/claim", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const runnerId = text(body.runner_id) || "worker";
  const requestedLease = typeof body.lease_seconds === "number" ? String(body.lease_seconds) : c.env.AUTOMATION_LEASE_TTL_SECONDS;
  const requestedOrderId = typeof body.order_id === "number" && Number.isInteger(body.order_id) ? body.order_id : undefined;
  const requestedMode = body.executor_mode === "test" ? "test" : "production";
  const job = await claimNextAutomationJob(c.env.DB, runnerId, parseLeaseTtl(requestedLease), new Date(), requestedOrderId, requestedMode);
  return ok(c, {
    job: automationJobView(job),
    dry_run: c.env.AUTOMATION_DRY_RUN !== "false",
    message: job ? undefined : "当前无待执行任务",
  });
});

app.post("/api/automation/jobs/:id/heartbeat", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const runnerId = text(body.runner_id);
  if (!runnerId) return fail(c, 400, "bad_request", "runner_id 为必填项");
  try {
    const job = await heartbeatAutomationJob(c.env.DB, id, runnerId, parseLeaseTtl(c.env.AUTOMATION_LEASE_TTL_SECONDS));
    return ok(c, { job: automationJobView(job) });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/automation/jobs/:id/progress", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const runnerId = text(body.runner_id);
  if (!runnerId) return fail(c, 400, "bad_request", "runner_id 为必填项");
  try {
    const result = await reportAutomationProgress(c.env.DB, id, runnerId, {
      status: typeof body.status === "string" ? text(body.status) : undefined,
      current_step: typeof body.current_step === "string" ? text(body.current_step) : undefined,
      customer_message: typeof body.customer_message === "string" ? text(body.customer_message) : undefined,
      internal_message: typeof body.internal_message === "string" ? text(body.internal_message) : undefined,
      last_error: Object.prototype.hasOwnProperty.call(body, "last_error") ? text(body.last_error) : undefined,
      error_code: Object.prototype.hasOwnProperty.call(body, "error_code") ? text(body.error_code) : undefined,
    });
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/automation/jobs/:id/waiting-customer", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const runnerId = text(body.runner_id);
  if (!runnerId) return fail(c, 400, "bad_request", "runner_id 为必填项");
  try {
    const result = await transitionAutomationToWaitingCustomer(c.env.DB, id, runnerId, {
      current_step: typeof body.current_step === "string" ? text(body.current_step) : undefined,
      customer_message: typeof body.customer_message === "string" ? text(body.customer_message) : undefined,
      internal_message: typeof body.internal_message === "string" ? text(body.internal_message) : undefined,
    });
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/automation/jobs/:id/resume", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  try {
    const result = await resumeAutomationJob(c.env.DB, id);
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/automation/jobs/:id/needs-human", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const runnerId = text(body.runner_id);
  if (!runnerId) return fail(c, 400, "bad_request", "runner_id 为必填项");
  try {
    const result = await transitionAutomationToNeedsHuman(c.env.DB, id, runnerId, text(body.reason) || "自动化无法安全继续，需要人工处理。");
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/automation/jobs/:id/complete", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const runnerId = text(body.runner_id);
  if (!runnerId) return fail(c, 400, "bad_request", "runner_id 为必填项");
  try {
    const result = await completeAutomationJob(c.env.DB, id, runnerId, typeof body.result_json === "string" ? text(body.result_json) : undefined);
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.post("/api/automation/jobs/:id/fail", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");
  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const runnerId = text(body.runner_id);
  if (!runnerId) return fail(c, 400, "bad_request", "runner_id 为必填项");
  const errorCode = text(body.error_code) || "EXECUTOR_INTERNAL_ERROR";
  const decision = decisionProvider.decide({ error_code: errorCode });
  try {
    const result = await failAutomationJob(c.env.DB, id, runnerId, {
      action: decision.action === "retry" || decision.action === "waiting_customer" || decision.action === "needs_human" ? decision.action : "fail",
      reason: text(body.reason) || decision.reason,
      error_code: errorCode,
      retry_delay_seconds: typeof body.retry_delay_seconds === "number" ? body.retry_delay_seconds : undefined,
    });
    return ok(c, { job: automationJobView(result.job), changed: result.changed, decision });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.patch("/api/automation/jobs/:id", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;

  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");

  const json = await readJsonBody(c);
  if (!json.ok) return json.response;
  const body = json.value;
  const payload: Record<string, unknown> = {};

  if (typeof body.status === "string") payload.status = text(body.status);
  if (typeof body.current_step === "string") payload.current_step = text(body.current_step);
  if (Object.prototype.hasOwnProperty.call(body, "last_error")) payload.last_error = body.last_error === null ? "" : text(body.last_error);
  if (body.needs_human === true) {
    const result = await transitionAutomationToNeedsHuman(c.env.DB, id, text(body.runner_id) || "worker", text(body.last_error) || "自动化需要人工处理。");
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  }
  try {
    const result = await reportAutomationProgress(c.env.DB, id, text(body.runner_id) || "worker", {
      status: typeof payload.status === "string" ? text(payload.status) : undefined,
      current_step: typeof payload.current_step === "string" ? text(payload.current_step) : undefined,
      last_error: typeof payload.last_error === "string" ? text(payload.last_error) : undefined,
    });
    return ok(c, { job: automationJobView(result.job), changed: result.changed });
  } catch (error) {
    return automationErrorResponse(c, error);
  }
});

app.notFound((c) => renderAsset(c, "/404.html"));

export default app;
