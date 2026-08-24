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
  markOrderAutomationTest,
  failAutomationJob,
  requeueAutomationJob,
  reportAutomationProgress,
  resumeAutomationJob,
  transitionAutomationToNeedsHuman,
  transitionAutomationToWaitingCustomer,
  updateOrder,
  isValidOrderStatus,
} from "./lib/storage";
import { AutomationStateError, decisionProvider, parseLeaseTtl } from "./lib/automation";
import { generateLookupHash, nowIso } from "./lib/crypto";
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

interface ApiError {
  code: string;
  message: string;
  details?: string;
}

const sensitiveInput = /密码|账号密码|验证码|2fa|two-factor|恢复密钥|银行卡|身份证/i;
const phonePattern = /^\+?[0-9\s()\-]{6,24}$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function text(value: unknown): string {
  return String(value ?? "").trim();
}

function fail(c: any, status: number, code: string, message: string, details?: string) {
  const error: ApiError = { code, message };
  if (details) error.details = details;
  return c.json({ ok: false, error }, status);
}

function ok(c: any, data: unknown, init: ResponseInit = {}) {
  return c.json({ ok: true, data }, init);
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
      console.error("notify_webhook_failed", {
        type: payload.type,
        order_number: payload.order_number,
        error: errorText,
      });
      return;
    }

    await db
      .prepare("update notification_webhook_deliveries set status=?, attempts=1, last_error=null, updated_at=? where event_key=?")
      .bind("sent", nowIso(), payload.event_key)
      .run();
  } catch (error) {
    console.error("notify_webhook_failed", {
      type: payload.type,
      order_number: payload.order_number,
      error: realtimeErrorMessage(error),
    });
  }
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

function progressTextFromOrder(order: { status: OrderStatus; customer_message: string | null }): string {
  const custom = text(order.customer_message).trim();
  return custom || getOrderProgressLabel(order.status);
}

function validateOrder(payload: Partial<CreateOrderInput>): string[] {
  const required: Array<keyof CreateOrderInput> = [
    "service_type",
    "device_type",
    "target_region",
    "issue_type",
    "error_message",
    "description",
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

  if (text(payload.phone) && !phonePattern.test(text(payload.phone))) errors.push("手机号格式不正确");
  if (text(payload.email) && !emailPattern.test(text(payload.email))) errors.push("邮箱格式不正确");

  const sensitiveText = `${text(payload.error_message)} ${text(payload.description)} ${text(payload.issue_type)}`;
  if (sensitiveInput.test(sensitiveText)) {
    errors.push("请勿提交密码、验证码、恢复密钥、银行卡或身份证相关敏感信息");
  }
  return errors;
}

async function renderAsset(c: any, path: string) {
  if (!c.env.ASSETS) return fail(c, 500, "assets_not_configured", "ASSETS 未配置");
  const url = new URL(path, c.req.url);
  return c.env.ASSETS.fetch(
    new Request(url.toString(), {
      method: "GET",
      headers: c.req.raw.headers,
    }),
  );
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
      "管理员密码与会话密钥未配置，请先设置 ADMIN_LOGIN_SECRET 与 ADMIN_SESSION_SECRET。",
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
  return {
    ...job,
    status_text: getAutomationStatusLabel(job.status),
  };
}

function automationErrorResponse(c: any, error: unknown) {
  if (error instanceof AutomationStateError) return fail(c, error.status, error.code, error.message);
  throw error;
}

app.get("/", (c) => renderAsset(c, "/index.html"));
app.get("/order", (c) => renderAsset(c, "/order.html"));
app.get("/privacy", (c) => renderAsset(c, "/privacy.html"));
app.get("/terms", (c) => renderAsset(c, "/terms.html"));
app.get("/admin/login", (c) => renderAsset(c, "/admin_login.html"));
app.get("/admin", async (c) => {
  if (!(await checkAdminSession(c))) return c.redirect("/admin/login");
  return renderAsset(c, "/admin.html");
});

app.use("/api/*", async (c, next) => {
  try {
    await next();
  } catch (err) {
    console.error(err);
    return fail(c, 500, "server_error", "服务器异常，请稍后重试");
  }
});

app.post("/api/diagnosis", async (c) => {
  const payload = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
  return ok(c, diagnosisProvider.diagnose(input));
});

app.post("/api/orders", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Partial<CreateOrderInput>;
  const errors = validateOrder(body);
  if (errors.length) return fail(c, 400, "bad_request", errors.join("；"));

  const phone = text(body.phone);
  const email = text(body.email).toLowerCase();
  const input: CreateOrderInput = {
    ...(body as CreateOrderInput),
    phone,
    email,
    contact_type: "手机和邮箱",
    contact_value: `${phone} / ${email}`,
  };

  const lookupCode = await createLookupCode();
  const lookupCodeHash = await generateLookupHash(lookupCode, c.env.LOOKUP_CODE_PEPPER || "");
  try {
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
      price_cny: SERVICE_PRICE_CNY,
      currency: "CNY",
      status: "pending",
      status_text: statusText("pending"),
    payment_status: "unpaid",
    payment_status_text: paymentStatusText("unpaid"),
    payment_provider: null,
    payment_provider_text: null,
    ...paymentConfig(c),
    });
  } catch (error) {
    console.error(error);
    return fail(c, 500, "server_error", "创建订单失败");
  }
});

app.get("/api/orders/lookup", async (c) => {
  const order_number = text(c.req.query("order_number"));
  const lookup_code = text(c.req.query("lookup_code"));
  if (!order_number || !lookup_code) return fail(c, 400, "bad_request", "请填写订单号与查询码");

  const hash = await generateLookupHash(lookup_code, c.env.LOOKUP_CODE_PEPPER || "");
  const order = await getOrderByNumberAndLookup(c.env.DB, order_number, hash);
  if (!order) return fail(c, 404, "not_found", "订单号或查询码错误");

  const timeline = await getOrderTimeline(c.env.DB, order.id, "customer");
  return ok(c, {
    order_number: order.order_number,
    service_type: order.service_type,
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
    timeline: timeline.map((entry) => ({
      step: entry.message,
      at: entry.created_at,
    })),
  });
});

app.post("/api/orders/payment-submitted", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const orderNumber = text(body.order_number);
  const lookupCode = text(body.lookup_code);
  const paymentProvider = text(body.payment_provider);
  if (!orderNumber || !lookupCode) return fail(c, 400, "bad_request", "请填写订单号与查询码");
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
    updated_at: updated.updated_at,
  });
});

app.post("/api/admin/login", async (c) => {
  const configErr = await ensureAdminSecret(c);
  if (configErr) return configErr;
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const password = text(body.password);
  if (!password) return fail(c, 400, "bad_request", "请输入管理员登录凭证");
  if (password !== c.env.ADMIN_LOGIN_SECRET) return fail(c, 401, "unauthorized", "登录失败");
  await createAdminSession(c);
  return ok(c, { logged_in: true });
});

app.post("/api/admin/logout", (c) => {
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
       from orders`,
    )
    .bind(today)
    .first<{ payment_pending: number | null; today_paid_amount: number | null }>();
  return ok(c, {
    total: counts.total,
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

app.get("/api/admin/orders", async (c) => {
  const q = text(c.req.query("q"));
  const status = text(c.req.query("status")) as OrderStatus;
  const payment_status = text(c.req.query("payment_status")) as PaymentStatus;
  const service_type = text(c.req.query("service"));
  const quick = text(c.req.query("quick"));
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

  const orders = await listAdminOrders(c.env.DB, {
    q: q || undefined,
    status: status || undefined,
    payment_status: payment_status || undefined,
    service_type: service_type || undefined,
    quick: quick === "today_new" || quick === "today_paid" ? quick : undefined,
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

app.patch("/api/admin/orders/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "订单ID非法");

  const order = await getOrderById(c.env.DB, id);
  if (!order) return fail(c, 404, "not_found", "订单不存在");

  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
  return ok(c, {
    id,
    status: updated.status,
    status_text: statusText(updated.status),
    payment_status: updated.payment_status || "unpaid",
    payment_status_text: paymentStatusText(updated.payment_status),
    payment_provider: updated.payment_provider || null,
    payment_provider_text: paymentProviderText(updated.payment_provider),
    updated_at: updated.updated_at,
  });
});

app.post("/api/admin/orders/:id/automation-test", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "订单ID非法");
  if (c.env.AUTOMATION_DRY_RUN === "false") return fail(c, 409, "dry_run_required", "只有 AUTOMATION_DRY_RUN=true 才能标记测试任务");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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

  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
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
