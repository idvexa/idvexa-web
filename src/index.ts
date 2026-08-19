import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { diagnosisProvider } from "./lib/diagnosis";
import { createAdminSession, destroyAdminSession, isAdminLoggedIn, ADMIN_SESSION_COOKIE } from "./lib/auth";
import {
  claimNextAutomationJob,
  createLookupCode,
  createOrder,
  getDashboardCounts,
  getOrderById,
  getOrderByNumberAndLookup,
  getOrderTimeline,
  listAdminOrders,
  reportAutomationProgress,
  updateOrder,
  isValidOrderStatus,
} from "./lib/storage";
import { generateLookupHash, nowIso } from "./lib/crypto";
import {
  getAutomationStatusLabel,
  getOrderProgressLabel,
  getStatusLabel,
  SERVICE_TYPES,
  type CreateOrderInput,
  type OrderStatus,
} from "./types";

interface Bindings {
  DB: D1Database;
  ASSETS: {
    fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
  };
  ADMIN_LOGIN_SECRET?: string;
  ADMIN_SESSION_SECRET?: string;
  AUTOMATION_API_TOKEN?: string;
  LOOKUP_CODE_PEPPER?: string;
}

type AppEnv = { Bindings: Bindings };

const app = new Hono<AppEnv>();

interface ApiError {
  code: string;
  message: string;
  details?: string;
}

const sensitiveInput = /密码|账号密码|验证码|2fa|two-factor|恢复密钥|银行卡|身份证/i;
const contactTypeSet = ["微信", "QQ", "手机", "其他"];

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
    "contact_type",
    "contact_value",
  ];

  const errors: string[] = [];
  for (const key of required) {
    if (!text(payload[key])) errors.push(`${key} 为必填项`);
  }

  if (payload.service_type && !SERVICE_TYPES.includes(payload.service_type as (typeof SERVICE_TYPES)[number])) {
    errors.push("服务类型不在允许范围内");
  }

  if (text(payload.contact_type) && !contactTypeSet.includes(text(payload.contact_type))) {
    errors.push("联系方式类型不支持");
  }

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
  if (token.slice(7) !== expect) return fail(c, 403, "forbidden", "Token 无效");
  return null;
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

  const lookupCode = await createLookupCode();
  const lookupCodeHash = await generateLookupHash(lookupCode, c.env.LOOKUP_CODE_PEPPER || "");
  try {
    const { order_number, created_at } = await createOrder(c.env.DB, body as CreateOrderInput, lookupCodeHash, nowIso());
    return ok(c, {
      order_number,
      lookup_code: lookupCode,
      created_at,
      status: "pending",
      status_text: statusText("pending"),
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
    status: order.status,
    status_text: statusText(order.status),
    created_at: order.created_at,
    updated_at: order.updated_at,
    progress: progressTextFromOrder(order),
    timeline: timeline.map((entry) => ({
      step: entry.message,
      at: entry.created_at,
    })),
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
  return ok(c, {
    total: counts.total,
    today_new: counts.today_new,
    pending: counts.pending,
    in_review: counts.in_review,
    in_progress: counts.in_progress,
    waiting_customer: counts.waiting_customer,
    needs_human: counts.needs_human,
    completed: counts.completed,
    cancelled: counts.cancelled,
  });
});

app.get("/api/admin/orders", async (c) => {
  const q = text(c.req.query("q"));
  const status = text(c.req.query("status")) as OrderStatus;
  const service_type = text(c.req.query("service"));
  const sort = c.req.query("sort") === "asc" ? "asc" : "desc";

  if (status && !isValidOrderStatus(status)) {
    return fail(c, 400, "bad_request", "状态参数非法");
  }

  const orders = await listAdminOrders(c.env.DB, {
    q: q || undefined,
    status: status || undefined,
    service_type: service_type || undefined,
    sort,
    limit: 200,
  });
  return ok(
    c,
    orders.map((item) => ({
      id: item.id,
      order_number: item.order_number,
      service_type: item.service_type,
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
  return ok(c, {
    order: {
      ...order,
      status_text: statusText(order.status),
      automation_status_text: getAutomationStatusLabel(order.automation_status || ""),
      current_step_text: order.current_step || statusText(order.status),
      needs_human_text: order.needs_human ? "是" : "否",
      progress: progressTextFromOrder(order),
    },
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
    updated_at: updated.updated_at,
  });
});

app.get("/api/automation/health", (c) => ok(c, { ok: true, service: "automation", timestamp: nowIso() }));

app.get("/api/automation/jobs", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;
  const rows = await c.env.DB.prepare("select * from automation_jobs order by updated_at desc limit 100").all();
  return ok(c, rows.results || []);
});

app.post("/api/automation/jobs/claim", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const runnerId = text(body.runner_id) || "worker";
  const job = await claimNextAutomationJob(c.env.DB, runnerId);
  return ok(c, job ? { job } : { job: null, message: "当前无待执行任务" });
});

app.patch("/api/automation/jobs/:id", async (c) => {
  const tokenErr = requireAutomationToken(c);
  if (tokenErr) return tokenErr;

  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return fail(c, 400, "bad_request", "任务ID非法");

  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const payload: {
    status?: string;
    current_step?: string;
    last_error?: string;
    needs_human?: boolean;
    attempts_increment?: number;
    order_status?: OrderStatus;
  } = {};

  if (typeof body.status === "string") payload.status = text(body.status);
  if (typeof body.current_step === "string") payload.current_step = text(body.current_step);
  if (Object.prototype.hasOwnProperty.call(body, "last_error")) payload.last_error = body.last_error === null ? "" : text(body.last_error);
  if (body.needs_human === true || body.needs_human === false) payload.needs_human = body.needs_human;
  if (typeof body.attempts_increment === "number") payload.attempts_increment = body.attempts_increment;
  if (typeof body.order_status === "string" && isValidOrderStatus(body.order_status)) payload.order_status = body.order_status;

  await reportAutomationProgress(c.env.DB, id, payload);
  return ok(c, { ok: true });
});

app.notFound((c) => renderAsset(c, "/404.html"));

export default app;
