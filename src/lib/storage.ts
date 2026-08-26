import { randomCode } from "./crypto";
import { getTargetRegionDisplayName } from "./regions";
import {
  getRetryDelaySeconds,
  AutomationStateError,
  DEFAULT_LEASE_TTL_SECONDS,
} from "./automation";
import {
  AUTOMATION_JOB_STATUSES,
  ORDER_STATUSES,
  SERVICE_PRICE_CNY,
  getOrderProgressLabel,
  getPaymentProviderLabel,
  getPaymentStatusLabel,
  getStatusLabel,
  isAutomationEligibleService,
  isValidAutomationJobStatus,
  type AutomationJobRecord,
  type AutomationJobStatus,
  type CreateOrderInput,
  type AutomationErrorCode,
  type OrderEventRecord,
  type OrderRecord,
  type OrderStatus,
  type PaymentStatus,
  type PaymentProvider,
  type VisibilityType,
} from "../types";

export interface ListAdminOrdersOptions {
  q?: string;
  status?: OrderStatus;
  payment_status?: PaymentStatus;
  service_type?: string;
  quick?: "today_new" | "today_paid";
  archived?: boolean;
  sort?: "asc" | "desc";
  limit?: number;
}

export type AdminNotificationType = "new_order" | "payment_pending";

export interface AdminNotification {
  id: string;
  type: AdminNotificationType;
  title: string;
  message: string;
  order_id: number;
  order_number: string;
  created_at: string;
  updated_at: string;
  priority: "high" | "normal";
}

function getStatusText(status: OrderStatus): string {
  return getStatusLabel(status);
}

function normalizeText(value: string | null | undefined): string {
  return (value ?? "").trim();
}

function normalizeNotes(value: string | null | undefined): string | null {
  const normalized = normalizeText(value);
  return normalized.length ? normalized : null;
}

function isSameValue(left: string | null | undefined, right: string | null | undefined) {
  return normalizeText(left) === normalizeText(right);
}

export async function generateOrderNumber(db: D1Database, now = new Date()): Promise<string> {
  const dateTag = now.toISOString().slice(0, 10).replace(/-/g, "");
  const prefix = `IDV-${dateTag}-`;
  const row = await db
    .prepare("select order_number from orders where order_number like ? order by order_number desc limit 1")
    .bind(`${prefix}%`)
    .first<{ order_number: string }>();

  let seq = 1;
  if (row?.order_number) {
    const tail = Number(row.order_number.split("-").pop());
    if (Number.isInteger(tail)) seq = tail + 1;
  }
  return `${prefix}${String(seq).padStart(4, "0")}`;
}

export function isValidOrderStatus(status: string): status is OrderStatus {
  return ORDER_STATUSES.includes(status as OrderStatus);
}

export function getVisibleEventsSql(visibility: VisibilityType): string {
  return visibility === "internal" ? "visibility in ('customer', 'internal')" : "visibility = 'customer'";
}

export async function createLookupCode(): Promise<string> {
  return randomCode(8);
}

export async function createOrder(
  db: D1Database,
  payload: CreateOrderInput,
  lookupCodeHash: string,
  now = new Date().toISOString(),
): Promise<{ id: number; order_number: string; created_at: string }> {
  const orderNumber = await generateOrderNumber(db, new Date(now));
  const automationEligible = isAutomationEligibleService(payload.service_type);
  const phone = normalizeText(payload.phone);
  const email = normalizeText(payload.email).toLowerCase();
  const firstName = normalizeText(payload.first_name);
  const lastName = normalizeText(payload.last_name);
  const contactType = normalizeText(payload.contact_type) || "手机和邮箱";
  const contactValue = normalizeText(payload.contact_value) || `${phone} / ${email}`;

  const orderResult = await db
    .prepare(
      `insert into orders(
        order_number,service_type,device_type,target_region,first_name,last_name,issue_type,error_message,description,
        contact_type,contact_value,phone,email,lookup_code_hash,status,customer_message,automation_status,current_step,
        needs_human,error_code,last_error,amount,payment_status,payment_provider,created_at,updated_at,
        completed_at,internal_notes,automation_eligible
      ) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      orderNumber,
      payload.service_type,
      payload.device_type,
      payload.target_region,
      firstName,
      lastName,
      payload.issue_type,
      payload.error_message,
      payload.description,
      contactType,
      contactValue,
      phone,
      email,
      lookupCodeHash,
      "pending",
      null,
        automationEligible ? "queued" : null,
        getStatusLabel("pending"),
        0,
      null,
      null,
      SERVICE_PRICE_CNY,
      "unpaid",
      null,
      now,
      now,
      null,
      null,
      automationEligible ? 1 : 0,
    )
    .run();

  const inserted = await db
    .prepare("select id from orders where order_number = ?")
    .bind(orderNumber)
    .first<{ id: number }>();
  const id = Number(inserted?.id || 0);
  if (!id) {
    throw new Error("订单创建失败");
  }

  await db
    .prepare(
      "insert into order_events(order_id,event_type,old_status,new_status,message,visibility,created_at) values(?,?,?,?,?,?,?)",
    )
    .bind(id, "created", null, "pending", "客户提交订单，等待受理。", "customer", now)
    .run();

  if (automationEligible) {
    await db
      .prepare(
        "insert into automation_jobs(order_id,status,current_step,attempts,max_attempts,locked_at,locked_by,last_error,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?)",
      )
      .bind(id, "queued", getStatusLabel("pending"), 0, 3, null, null, null, now, now)
      .run();
  }

  return { id, order_number: orderNumber, created_at: now };
}

export async function getOrderByNumber(db: D1Database, orderNumber: string): Promise<OrderRecord | null> {
  return (
    await db.prepare("select * from orders where order_number = ?").bind(orderNumber).first<OrderRecord>()
  ) as OrderRecord | null;
}

export async function getOrderById(db: D1Database, orderId: number): Promise<OrderRecord | null> {
  return (await db.prepare("select * from orders where id = ?").bind(orderId).first<OrderRecord>()) as
    | OrderRecord
    | null;
}

export async function getOrderByNumberAndLookup(
  db: D1Database,
  orderNumber: string,
  lookupHash: string,
): Promise<OrderRecord | null> {
  return (await db
    .prepare("select * from orders where order_number = ? and lookup_code_hash = ?")
    .bind(orderNumber, lookupHash)
    .first<OrderRecord>()) as OrderRecord | null;
}

export async function getOrderTimeline(db: D1Database, orderId: number, visibility: VisibilityType): Promise<OrderEventRecord[]> {
  const rows = await db
    .prepare(
      `select id, order_id, event_type, old_status, new_status, message, visibility, created_at
       from order_events
       where order_id = ? and ${getVisibleEventsSql(visibility)}
       order by created_at asc`,
    )
    .bind(orderId)
    .all<OrderEventRecord>();
  return (rows.results || []) as OrderEventRecord[];
}

export async function appendOrderEvent(
  db: D1Database,
  input: {
    order_id: number;
    event_type: string;
    old_status: OrderStatus | null;
    new_status: OrderStatus | null;
    message: string;
    visibility: VisibilityType;
    created_at: string;
  },
): Promise<void> {
  const duplicate = await db
    .prepare(
      `select id from order_events
       where order_id = ? and event_type = ? and ifnull(old_status, '') = ifnull(?, '')
         and ifnull(new_status, '') = ifnull(?, '') and message = ? and visibility = ?
       order by id desc limit 1`,
    )
    .bind(input.order_id, input.event_type, input.old_status, input.new_status, input.message, input.visibility)
    .first<{ id: number }>();
  if (duplicate) return;

  await db
    .prepare(
      "insert into order_events(order_id,event_type,old_status,new_status,message,visibility,created_at) values(?,?,?,?,?,?,?)",
    )
    .bind(
      input.order_id,
      input.event_type,
      input.old_status,
      input.new_status,
      input.message,
      input.visibility,
      input.created_at,
    )
    .run();
}

export async function addStatusEvent(
  db: D1Database,
  orderId: number,
  oldStatus: OrderStatus,
  newStatus: OrderStatus,
  msg = "",
  at = new Date().toISOString(),
): Promise<void> {
  const labelOld = getStatusText(oldStatus);
  const labelNew = getStatusText(newStatus);
  const message = msg || `${labelOld} → ${labelNew}`;

  await appendOrderEvent(db, {
    order_id: orderId,
    event_type: "status_update",
    old_status: oldStatus,
    new_status: newStatus,
    message,
    visibility: "internal",
    created_at: at,
  });
  await appendOrderEvent(db, {
    order_id: orderId,
    event_type: "status_update",
    old_status: oldStatus,
    new_status: newStatus,
    message,
    visibility: "customer",
    created_at: at,
  });
}

export async function updateOrder(
  db: D1Database,
  orderId: number,
  input: {
    status?: OrderStatus;
    customer_message?: string;
    payment_status?: PaymentStatus;
    payment_provider?: PaymentProvider | null;
    automation_status?: string;
    current_step?: string;
    needs_human?: boolean;
    error_code?: string | null;
    last_error?: string | null;
    internal_notes?: string | null;
  },
): Promise<OrderRecord> {
  const order = await getOrderById(db, orderId);
  if (!order) {
    throw new Error("订单不存在");
  }

  const now = new Date().toISOString();
  const status = input.status;
  const statusChanged = typeof status === "string" && status !== order.status;
  const customerInput = typeof input.customer_message === "string" ? normalizeNotes(input.customer_message) : undefined;
  const paymentStatusInput = typeof input.payment_status === "string" ? input.payment_status : undefined;
  const paymentProviderInput =
    typeof input.payment_provider === "string" ? input.payment_provider : input.payment_provider === null ? null : undefined;
  const internalInput = typeof input.internal_notes === "string" ? normalizeNotes(input.internal_notes) : undefined;
  const requestedAutomationInput =
    typeof input.automation_status === "string" ? normalizeText(input.automation_status) : undefined;
  const automationInput =
    requestedAutomationInput ||
    (statusChanged && status === "completed" ? "completed" : undefined) ||
    (statusChanged && status === "cancelled" ? "cancelled" : undefined) ||
    (statusChanged && status === "needs_human" ? "needs_human" : undefined);
  const currentStepInput = typeof input.current_step === "string" ? normalizeNotes(input.current_step) : undefined;
  const needsHumanInput = typeof input.needs_human === "boolean" ? (input.needs_human ? 1 : 0) : undefined;
  const errorCodeInput =
    input.error_code !== undefined ? (input.error_code === null ? null : normalizeNotes(input.error_code)) : undefined;
  const lastErrorInput =
    input.last_error !== undefined ? (input.last_error === null ? null : normalizeNotes(input.last_error)) : undefined;

  const autoProgressMessage =
    statusChanged && typeof customerInput === "undefined" && !order.customer_message ? getOrderProgressLabel(status) : undefined;

  const finalCurrentStep =
    currentStepInput ?? (statusChanged ? getStatusLabel(status as OrderStatus) : order.current_step);
  const finalCustomerMessage = typeof customerInput !== "undefined" ? customerInput : autoProgressMessage;
  const finalInternalNotes = internalInput;

  const changed = {
    status: statusChanged,
    customer_message: typeof finalCustomerMessage !== "undefined" && !isSameValue(finalCustomerMessage, order.customer_message),
    payment_status: typeof paymentStatusInput !== "undefined" && paymentStatusInput !== (order.payment_status || "unpaid"),
    payment_provider: typeof paymentProviderInput !== "undefined" && !isSameValue(paymentProviderInput, order.payment_provider),
    internal_notes: typeof finalInternalNotes !== "undefined" && !isSameValue(finalInternalNotes, order.internal_notes),
    automation_status: typeof automationInput !== "undefined" && !isSameValue(automationInput, order.automation_status),
    current_step: typeof currentStepInput !== "undefined" && !isSameValue(currentStepInput, order.current_step),
    needs_human: typeof needsHumanInput !== "undefined" && needsHumanInput !== order.needs_human,
    error_code: typeof errorCodeInput !== "undefined" && !isSameValue(errorCodeInput, order.error_code),
    last_error: typeof lastErrorInput !== "undefined" && !isSameValue(lastErrorInput, order.last_error),
  };

  const nextStatus = status || order.status;
  const currentStepByStatusChanged =
    statusChanged && typeof currentStepInput === "undefined" && !isSameValue(finalCurrentStep, order.current_step);
  const shouldAutoFillCustomerMessage = typeof autoProgressMessage !== "undefined" && !isSameValue(autoProgressMessage, order.customer_message);

  if (
    !changed.status &&
    !changed.customer_message &&
    !changed.payment_status &&
    !changed.payment_provider &&
    !changed.internal_notes &&
    !changed.automation_status &&
    !changed.current_step &&
    !changed.needs_human &&
    !changed.error_code &&
    !changed.last_error &&
    !currentStepByStatusChanged &&
    !shouldAutoFillCustomerMessage
  ) {
    return (await getOrderById(db, orderId)) as OrderRecord;
  }

  const updates: string[] = ["updated_at = ?"];
  const args: unknown[] = [now];

  if (typeof status === "string") {
    updates.push("status = ?");
    args.push(status);
  }
  if (statusChanged) {
    updates.push("completed_at = ?");
    args.push(status === "completed" || status === "cancelled" ? now : null);
  }
  if (typeof finalCurrentStep !== "undefined") {
    const applyCurrentStepUpdate =
      typeof currentStepInput === "undefined" ? currentStepByStatusChanged : !isSameValue(currentStepInput, order.current_step);
    if (applyCurrentStepUpdate) {
      updates.push("current_step = ?");
      args.push(finalCurrentStep);
    }
  }
  if (typeof finalCustomerMessage !== "undefined") {
    updates.push("customer_message = ?");
    args.push(finalCustomerMessage);
  }
  if (typeof paymentStatusInput !== "undefined") {
    updates.push("payment_status = ?");
    args.push(paymentStatusInput);
  }
  if (typeof paymentProviderInput !== "undefined") {
    updates.push("payment_provider = ?");
    args.push(paymentProviderInput);
  }
  if (typeof finalInternalNotes !== "undefined") {
    updates.push("internal_notes = ?");
    args.push(finalInternalNotes);
  }
  if (typeof automationInput !== "undefined") {
    updates.push("automation_status = ?");
    args.push(automationInput);
  }
  if (typeof needsHumanInput !== "undefined") {
    updates.push("needs_human = ?");
    args.push(needsHumanInput);
  }
  if (typeof errorCodeInput !== "undefined") {
    updates.push("error_code = ?");
    args.push(errorCodeInput);
  }
  if (typeof lastErrorInput !== "undefined") {
    updates.push("last_error = ?");
    args.push(lastErrorInput);
  }

  args.push(orderId);
  if (updates.length > 1) {
    await db.prepare(`update orders set ${updates.join(", ")} where id = ?`).bind(...args).run();
  }

  const updated = (await getOrderById(db, orderId)) as OrderRecord;
  if (!updated) throw new Error("更新失败");

  if (statusChanged) {
    await addStatusEvent(db, orderId, order.status, status, getOrderProgressLabel(status as OrderStatus), now);
  }

  if (changed.customer_message && typeof customerInput !== "undefined") {
    await appendOrderEvent(db, {
      order_id: orderId,
      event_type: "customer_note",
      old_status: nextStatus,
      new_status: nextStatus,
      message: customerInput || "处理备注已清空。",
      visibility: "customer",
      created_at: now,
    });
  }

  if (changed.payment_status && typeof paymentStatusInput !== "undefined") {
    const providerSuffix =
      typeof paymentProviderInput !== "undefined" && paymentProviderInput
        ? `（付款方式：${getPaymentProviderLabel(paymentProviderInput)}）`
        : "";
    await appendOrderEvent(db, {
      order_id: orderId,
      event_type: "payment_status_update",
      old_status: null,
      new_status: null,
      message: `付款状态更新：${getPaymentStatusLabel(order.payment_status)} → ${getPaymentStatusLabel(paymentStatusInput)}${providerSuffix}`,
      visibility: "customer",
      created_at: now,
    });
  }

  if (changed.internal_notes && internalInput) {
      await appendOrderEvent(db, {
        order_id: orderId,
        event_type: "internal_note",
        old_status: nextStatus,
        new_status: nextStatus,
        message: internalInput,
        visibility: "internal",
        created_at: now,
      });
  }

  return updated;
}

export async function setOrderArchived(db: D1Database, orderId: number, archived: boolean): Promise<OrderRecord> {
  const order = await getOrderById(db, orderId);
  if (!order) {
    throw new Error("订单不存在");
  }

  const alreadyArchived = Boolean(order.archived_at);
  if (alreadyArchived === archived) {
    return order;
  }

  const now = new Date().toISOString();
  const nextArchivedAt = archived ? now : null;
  await db.batch([
    db.prepare("update orders set archived_at=?, updated_at=? where id=?").bind(nextArchivedAt, now, orderId),
    db
      .prepare(
        "insert into order_events(order_id,event_type,old_status,new_status,message,visibility,created_at) values(?,?,?,?,?,?,?)",
      )
      .bind(
        orderId,
        archived ? "order_archived" : "order_unarchived",
        order.status,
        order.status,
        archived ? "管理员已将订单归档，订单历史数据和事件日志继续保留。" : "管理员已恢复归档订单，订单重新进入日常运营列表。",
        "internal",
        now,
      ),
  ]);

  const updated = await getOrderById(db, orderId);
  if (!updated) throw new Error("更新失败");
  return updated;
}

export async function listAdminOrders(db: D1Database, options: ListAdminOrdersOptions = {}): Promise<OrderRecord[]> {
  const filters: string[] = [];
  const binds: unknown[] = [];

  filters.push(options.archived ? "archived_at is not null" : "archived_at is null");

  if (options.q) {
    filters.push("(order_number like ? OR contact_value like ? OR phone like ? OR email like ? OR service_type like ? OR target_region like ?)");
    const kw = `%${options.q}%`;
    binds.push(kw, kw, kw, kw, kw, kw);
  }

  if (options.status) {
    filters.push("status = ?");
    binds.push(options.status);
  }

  if (options.payment_status) {
    filters.push("payment_status = ?");
    binds.push(options.payment_status);
  }

  if (options.quick === "today_new") {
    filters.push("substr(created_at, 1, 10) = ?");
    binds.push(new Date().toISOString().slice(0, 10));
  }

  if (options.quick === "today_paid") {
    filters.push("payment_status = 'paid'");
    filters.push("substr(updated_at, 1, 10) = ?");
    binds.push(new Date().toISOString().slice(0, 10));
  }

  if (options.service_type) {
    filters.push("service_type = ?");
    binds.push(options.service_type);
  }

  const sort = options.sort === "asc" ? "asc" : "desc";
  const limit = options.limit && options.limit > 0 ? Math.min(options.limit, 500) : 200;
  const sql = `select * from orders ${filters.length ? `where ${filters.join(" and ")}` : ""} order by created_at ${sort} limit ?`;

  const rows = await db.prepare(sql).bind(...binds, limit).all<OrderRecord>();
  return (rows.results || []) as OrderRecord[];
}

export async function listAdminNotifications(db: D1Database, options: { limit?: number } = {}): Promise<AdminNotification[]> {
  const limit = options.limit && options.limit > 0 ? Math.min(options.limit, 100) : 50;
  const rows = await db
    .prepare(
      `select * from orders
       where archived_at is null and (status not in ('completed','cancelled') or payment_status = 'pending_confirmation')
       order by updated_at desc
       limit ?`,
    )
    .bind(limit)
    .all<OrderRecord>();

  const notifications: AdminNotification[] = [];
  for (const order of (rows.results || []) as OrderRecord[]) {
    const activeOrder = order.status !== "completed" && order.status !== "cancelled";
    if (activeOrder) {
      notifications.push({
        id: `new_order:${order.id}`,
        type: "new_order",
        title: "新订单",
        message: `${order.order_number} · ${order.service_type} · ${getTargetRegionDisplayName(order.target_region) || "地区未填写"}`,
        order_id: order.id,
        order_number: order.order_number,
        created_at: order.created_at,
        updated_at: order.updated_at,
        priority: "normal",
      });
    }

    if ((order.payment_status || "unpaid") === "pending_confirmation") {
      const provider = getPaymentProviderLabel(order.payment_provider) || "未选择付款方式";
      notifications.push({
        id: `payment_pending:${order.id}`,
        type: "payment_pending",
        title: "用户已提交付款，待确认",
        message: `${order.order_number} · ${provider} · ¥${order.amount ?? SERVICE_PRICE_CNY}`,
        order_id: order.id,
        order_number: order.order_number,
        created_at: order.updated_at,
        updated_at: order.updated_at,
        priority: "high",
      });
    }
  }

  return notifications
    .sort((left, right) => {
      if (left.priority !== right.priority) return left.priority === "high" ? -1 : 1;
      return right.updated_at.localeCompare(left.updated_at);
    })
    .slice(0, limit);
}

type AutomationJobWithOrder = AutomationJobRecord & {
  order_number: string;
  service_type: string;
  device_type: string;
  target_region: string;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  email: string | null;
  order_status: OrderStatus;
  order_needs_human: number;
  automation_test: number;
};

const automationJobWithOrderSql = `
  select j.*, o.order_number, o.service_type, o.device_type, o.target_region,
         o.first_name, o.last_name, o.phone, o.email,
         o.status as order_status, o.needs_human as order_needs_human
  from automation_jobs j
  join orders o on o.id = j.order_id
`;

function resultChanges(result: D1Result<unknown>): number {
  return Number(result.meta?.changes || 0);
}

export async function getDashboardCounts(db: D1Database): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  const total = await db.prepare("select count(*) as c from orders where archived_at is null").first<{ c: number }>();
  result.total = Number(total?.c || 0);
  const archived = await db.prepare("select count(*) as c from orders where archived_at is not null").first<{ c: number }>();
  result.archived = Number(archived?.c || 0);

  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0).toISOString();
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0).toISOString();
  const today = await db
    .prepare("select count(*) as c from orders where archived_at is null and created_at >= ? and created_at < ?")
    .bind(start, end)
    .first<{ c: number }>();
  result.today_new = Number(today?.c || 0);

  for (const status of ORDER_STATUSES) {
    const row = await db.prepare("select count(*) as c from orders where archived_at is null and status = ?").bind(status).first<{ c: number }>();
    result[status] = Number(row?.c || 0);
  }

  const jobs = await db
    .prepare(
      `select j.status, count(*) as c
       from automation_jobs j
       join orders o on o.id = j.order_id
       where o.archived_at is null
       group by j.status`,
    )
    .all<{ status: string; c: number }>();
  for (const status of AUTOMATION_JOB_STATUSES) result[`automation_${status}`] = 0;
  for (const row of jobs.results || []) {
    if (isValidAutomationJobStatus(row.status)) result[`automation_${row.status}`] = Number(row.c || 0);
  }

  const leaseAlert = await db
    .prepare(
      `select count(*) as c
       from automation_jobs j
       join orders o on o.id = j.order_id
       where o.archived_at is null and j.status in ('claimed','running') and j.lease_expires_at is not null and j.lease_expires_at <= ?`,
    )
    .bind(now.toISOString())
    .first<{ c: number }>();
  const waitingAlert = await db
    .prepare(
      `select count(*) as c
       from automation_jobs j
       join orders o on o.id = j.order_id
       where o.archived_at is null and j.status = 'waiting_customer' and j.updated_at <= ?`,
    )
    .bind(new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString())
    .first<{ c: number }>();
  result.automation_lease_alerts = Number(leaseAlert?.c || 0);
  result.automation_waiting_customer_alerts = Number(waitingAlert?.c || 0);
  return result;
}

export async function getAutomationJobById(db: D1Database, jobId: number): Promise<AutomationJobRecord | null> {
  return (await db.prepare("select * from automation_jobs where id = ?").bind(jobId).first<AutomationJobRecord>()) as
    | AutomationJobRecord
    | null;
}

export async function getAutomationJobByOrderId(db: D1Database, orderId: number): Promise<AutomationJobRecord | null> {
  return (await db.prepare("select * from automation_jobs where order_id = ?").bind(orderId).first<AutomationJobRecord>()) as
    | AutomationJobRecord
    | null;
}

export async function getAutomationJobByVerificationToken(db: D1Database, token: string): Promise<AutomationJobRecord | null> {
  return (await db
    .prepare("select * from automation_jobs where verification_token = ? and task_type = 'apple_account_registration'")
    .bind(token)
    .first<AutomationJobRecord>()) as AutomationJobRecord | null;
}

async function getAutomationJobWithOrder(db: D1Database, jobId: number): Promise<AutomationJobWithOrder | null> {
  return (await db
    .prepare(`${automationJobWithOrderSql} where j.id = ?`)
    .bind(jobId)
    .first<AutomationJobWithOrder>()) as AutomationJobWithOrder | null;
}

async function getOwnedAutomationJob(db: D1Database, jobId: number, runnerId: string, now: string): Promise<AutomationJobRecord | null> {
  return (await db
    .prepare(
      "select * from automation_jobs where id = ? and locked_by = ? and status in ('claimed','running') and lease_expires_at > ?",
    )
    .bind(jobId, runnerId, now)
    .first<AutomationJobRecord>()) as AutomationJobRecord | null;
}

function requireJob(job: AutomationJobRecord | null): AutomationJobRecord {
  if (!job) throw new AutomationStateError("job_not_found", 404, "自动化任务不存在");
  return job;
}

function requireLease(job: AutomationJobRecord | null): AutomationJobRecord {
  if (!job) throw new AutomationStateError("job_lease_required", 409, "任务租约无效或已过期");
  return job;
}

async function recoverExpiredJobsAtMaxAttempts(db: D1Database, now: string): Promise<void> {
  const rows = await db
    .prepare(
      "select id, order_id from automation_jobs where status in ('claimed','running') and lease_expires_at is not null and lease_expires_at <= ? and attempts >= coalesce(max_attempts, 3)",
    )
    .bind(now)
    .all<{ id: number; order_id: number }>();

  for (const row of rows.results || []) {
    const result = await db
      .prepare(
        "update automation_jobs set status='failed', last_error=?, error_code=?, locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, updated_at=? where id=? and status in ('claimed','running') and lease_expires_at <= ? and attempts >= coalesce(max_attempts,3)",
      )
      .bind("执行器租约超时，已达到最大尝试次数。", "EXECUTOR_INTERNAL_ERROR", now, row.id, now)
      .run();
    if (!resultChanges(result)) continue;

    await updateOrder(db, row.order_id, {
      status: "needs_human",
      automation_status: "failed",
      needs_human: true,
      customer_message: "自动处理未完成，需要人工跟进。",
      internal_notes: "执行器租约超时且达到最大尝试次数。",
      error_code: "EXECUTOR_INTERNAL_ERROR",
      last_error: "执行器租约超时，已达到最大尝试次数。",
    });
    await appendOrderEvent(db, {
      order_id: row.order_id,
      event_type: "job_failed",
      old_status: "needs_human",
      new_status: "needs_human",
      message: "自动化任务失败：执行器租约超时且达到最大尝试次数。",
      visibility: "internal",
      created_at: now,
    });
  }
}

export async function claimNextAutomationJob(
  db: D1Database,
  runnerId: string,
  leaseTtlSeconds = DEFAULT_LEASE_TTL_SECONDS,
  at = new Date(),
  orderId?: number,
  executorMode: "test" | "production" = "production",
): Promise<(AutomationJobRecord & { order_number: string; service_type: string; device_type: string; target_region: string }) | null> {
  const now = at.toISOString();
  const expires = new Date(at.getTime() + leaseTtlSeconds * 1000).toISOString();
  await recoverExpiredJobsAtMaxAttempts(db, now);

  const claimResult = await db
    .prepare(
      `update automation_jobs
       set status='claimed', locked_by=?, locked_at=?, lease_expires_at=?, heartbeat_at=?, attempts=attempts+1, updated_at=?, next_run_at=null
       where id = (
         select j.id from automation_jobs j
         where j.attempts < coalesce(j.max_attempts, 3)
           and (
             j.status = 'queued'
             or (j.status = 'retry_wait' and (j.next_run_at is null or j.next_run_at <= ?))
             or (j.status in ('claimed','running') and j.lease_expires_at is not null and j.lease_expires_at <= ?)
           )
           and (? is null or j.order_id = ?)
           and j.executor_mode = ?
         order by j.created_at asc
         limit 1
       )`,
    )
    .bind(runnerId, now, expires, now, now, now, now, orderId ?? null, orderId ?? null, executorMode)
    .run();
  if (resultChanges(claimResult) !== 1) return null;

  const claimed = await db
    .prepare(`${automationJobWithOrderSql} where j.locked_by = ? and j.status = 'claimed' and j.locked_at = ?`)
    .bind(runnerId, now)
    .first<AutomationJobWithOrder>();
  if (!claimed) return null;

  await updateOrder(db, claimed.order_id, {
    automation_status: "claimed",
    current_step: claimed.current_step || "任务已领取",
    customer_message: "订单已进入自动处理队列。",
  });
  await appendOrderEvent(db, {
    order_id: claimed.order_id,
    event_type: "job_claimed",
    old_status: claimed.order_status,
    new_status: claimed.order_status,
    message: `自动化任务已由执行器 ${runnerId} 领取。`,
    visibility: "internal",
    created_at: now,
  });

  return {
    id: claimed.id,
    order_id: claimed.order_id,
    order_number: claimed.order_number,
    service_type: claimed.service_type,
    device_type: claimed.device_type,
    target_region: claimed.target_region,
    first_name: claimed.first_name,
    last_name: claimed.last_name,
    phone: claimed.phone,
    email: claimed.email,
    status: claimed.status,
    current_step: claimed.current_step,
    attempts: claimed.attempts,
    max_attempts: claimed.max_attempts,
    locked_at: claimed.locked_at,
    locked_by: claimed.locked_by,
    lease_expires_at: claimed.lease_expires_at,
    heartbeat_at: claimed.heartbeat_at,
    next_run_at: claimed.next_run_at,
    last_error: claimed.last_error,
    error_code: claimed.error_code,
    result_json: claimed.result_json,
    created_at: claimed.created_at,
    updated_at: claimed.updated_at,
    completed_at: claimed.completed_at,
    executor_mode: claimed.executor_mode,
    task_type: claimed.task_type,
    verification_token: claimed.verification_token,
    verification_requested_at: claimed.verification_requested_at,
    verification_received_at: claimed.verification_received_at,
  };
}

export async function startAppleRegistrationTask(
  db: D1Database,
  orderId: number,
): Promise<{ order_id: number; created: boolean; job: AutomationJobRecord }> {
  const order = await getOrderById(db, orderId);
  if (!order) throw new AutomationStateError("order_not_found", 404, "订单不存在");
  if (order.service_type !== "海外账户注册协助") {
    throw new AutomationStateError("unsupported_service", 409, "只有海外账户注册协助订单可以开始自动注册");
  }

  const existing = await getAutomationJobByOrderId(db, orderId);
  if (existing) {
    if (existing.task_type !== "apple_account_registration" || existing.executor_mode !== "test") {
      const now = new Date().toISOString();
      await db.batch([
        db
          .prepare(
            `update automation_jobs
             set task_type='apple_account_registration', executor_mode='test',
                 status=case when status in ('completed','cancelled') then status else 'queued' end,
                 current_step=case when status in ('completed','cancelled') then current_step else 'Apple 注册任务待处理' end,
                 attempts=case when status in ('completed','cancelled') then attempts else 0 end,
                 max_attempts=case when coalesce(max_attempts, 0) < 10 then 10 else max_attempts end,
                 locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null,
                 next_run_at=null, last_error=null, error_code=null, updated_at=?
             where id=?`,
          )
          .bind(now, existing.id),
        db
          .prepare("update orders set automation_test=1, automation_eligible=1, automation_status=?, current_step=?, updated_at=? where id=?")
          .bind(existing.status === "completed" ? "completed" : "queued", existing.status === "completed" ? "处理完成" : "Apple 注册任务待处理", now, orderId),
        db
          .prepare("insert into order_events(order_id,event_type,old_status,new_status,message,visibility,created_at) values(?,?,?,?,?,?,?)")
          .bind(orderId, "apple_task_started", order.status, order.status, "管理员已启用 Apple Account 自动注册任务。", "internal", now),
      ]);
    }
    return { order_id: orderId, created: false, job: requireJob(await getAutomationJobByOrderId(db, orderId)) };
  }

  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `insert into automation_jobs(
          order_id,status,current_step,attempts,max_attempts,locked_at,locked_by,last_error,
          created_at,updated_at,executor_mode,task_type
        ) values(?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(orderId, "queued", "Apple 注册任务待处理", 0, 10, null, null, null, now, now, "test", "apple_account_registration"),
    db
      .prepare(
        "update orders set status=?, automation_status=?, current_step=?, automation_test=1, automation_eligible=1, needs_human=0, updated_at=? where id=?",
      )
      .bind("in_progress", "queued", "Apple 注册任务待处理", now, orderId),
    db
      .prepare("insert into order_events(order_id,event_type,old_status,new_status,message,visibility,created_at) values(?,?,?,?,?,?,?)")
      .bind(orderId, "apple_task_started", order.status, "in_progress", "管理员已开始 Apple Account 单账号自动注册任务。", "internal", now),
  ]);

  return { order_id: orderId, created: true, job: requireJob(await getAutomationJobByOrderId(db, orderId)) };
}

export async function markOrderAutomationTest(
  db: D1Database,
  orderId: number,
  enabled: boolean,
): Promise<{ order_id: number; automation_test: boolean; executor_mode: string; job_id: number | null; job_status: string | null }> {
  const order = await getOrderById(db, orderId);
  if (!order) throw new AutomationStateError("order_not_found", 404, "订单不存在");
  const job = await getAutomationJobByOrderId(db, orderId);
  const now = new Date().toISOString();
  const running = job && ["claimed", "running"].includes(job.status);
  const currentEnabled = Number(order.automation_test) === 1;

  if (!enabled && running && job?.executor_mode === "test") {
    throw new AutomationStateError("test_job_running", 409, "测试任务正在运行，请先停止测试任务后再关闭测试标记");
  }

  if (enabled && currentEnabled && job?.executor_mode === "test" && job.status !== "cancelled") {
    return {
      order_id: orderId,
      automation_test: true,
      executor_mode: "test",
      job_id: job.id,
      job_status: job.status,
    };
  }

  if (!enabled && !currentEnabled && (!job || job.executor_mode !== "test")) {
    return {
      order_id: orderId,
      automation_test: false,
      executor_mode: "production",
      job_id: job?.id || null,
      job_status: job?.status || null,
    };
  }

  const statements: D1PreparedStatement[] = [];
  const mode = enabled ? "test" : "production";
  statements.push(db.prepare("update orders set automation_test=?, updated_at=? where id=?").bind(enabled ? 1 : 0, now, orderId));

  if (enabled) {
    if (running) {
      throw new AutomationStateError("automation_job_running", 409, "自动化任务正在运行，请先停止后再切换为测试任务");
    }
    if (job) {
      statements.push(
        db.prepare(
          "update automation_jobs set status='queued', executor_mode='test', current_step='测试任务待处理', attempts=0, locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, next_run_at=null, last_error=null, error_code=null, result_json=null, completed_at=null, updated_at=? where id=?",
        ).bind(now, job.id),
      );
    } else {
      statements.push(
        db.prepare(
          "insert into automation_jobs(order_id,status,current_step,attempts,max_attempts,locked_at,locked_by,last_error,created_at,updated_at,executor_mode) values(?,?,?,?,?,?,?,?,?,?,?)",
        ).bind(orderId, "queued", "测试任务待处理", 0, 3, null, null, null, now, now, "test"),
      );
    }
  } else if (job?.executor_mode === "test") {
    statements.push(
      db.prepare(
        "update automation_jobs set status=case when status in ('completed','cancelled') then status else 'cancelled' end, executor_mode='production', locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, next_run_at=null, updated_at=? where id=?",
      ).bind(now, job.id),
    );
  }

  statements.push(
    db.prepare(
      "insert into order_events(order_id,event_type,old_status,new_status,message,visibility,created_at) values(?,?,?,?,?,?,?)",
    ).bind(
      orderId,
      "automation_test_mode",
      order.status,
      order.status,
      enabled
        ? (job ? "管理员已将订单标记为本地 Executor 测试任务并复用测试任务。" : "管理员已将订单标记为本地 Executor 测试任务并创建测试任务。")
        : "管理员已取消订单的 Executor 测试标记并关闭测试任务。",
      "internal",
      now,
    ),
  );

  await db.batch(statements);
  const savedOrder = await getOrderById(db, orderId);
  const savedJob = await getAutomationJobByOrderId(db, orderId);
  if (!savedOrder) throw new AutomationStateError("order_not_found", 404, "订单不存在");
  return {
    order_id: orderId,
    automation_test: Number(savedOrder.automation_test) === 1,
    executor_mode: savedOrder.automation_test ? savedJob?.executor_mode || mode : "production",
    job_id: savedJob?.id || null,
    job_status: savedJob?.status || null,
  };
}

export async function heartbeatAutomationJob(
  db: D1Database,
  jobId: number,
  runnerId: string,
  leaseTtlSeconds = DEFAULT_LEASE_TTL_SECONDS,
  at = new Date(),
): Promise<AutomationJobRecord> {
  requireJob(await getAutomationJobById(db, jobId));
  const now = at.toISOString();
  const expires = new Date(at.getTime() + leaseTtlSeconds * 1000).toISOString();
  const result = await db
    .prepare(
      "update automation_jobs set lease_expires_at=?, heartbeat_at=?, updated_at=? where id=? and locked_by=? and status in ('claimed','running') and lease_expires_at > ?",
    )
    .bind(expires, now, now, jobId, runnerId, now)
    .run();
  if (resultChanges(result) !== 1) {
    requireLease(null);
  }
  return requireJob(await getAutomationJobById(db, jobId));
}

export async function reportAutomationProgress(
  db: D1Database,
  jobId: number,
  runnerId: string,
  payload: {
    status?: string;
    current_step?: string;
    customer_message?: string;
    internal_message?: string;
    last_error?: string | null;
    error_code?: AutomationErrorCode | string | null;
  },
): Promise<{ job: AutomationJobRecord; changed: boolean }> {
  const current = requireJob(await getAutomationJobById(db, jobId));
  if (current.status === "completed") return { job: current, changed: false };
  const owned = requireLease(await getOwnedAutomationJob(db, jobId, runnerId, new Date().toISOString()));
  const nextStatus = payload.status ? payload.status : owned.status === "claimed" ? "running" : owned.status;
  if (!isValidAutomationJobStatus(nextStatus) || !["claimed", "running"].includes(nextStatus)) {
    throw new AutomationStateError("invalid_transition", 409, "当前状态不允许上报该进度");
  }

  const currentStep = payload.current_step !== undefined ? normalizeNotes(payload.current_step) : owned.current_step;
  const lastError = payload.last_error !== undefined ? normalizeNotes(payload.last_error) : owned.last_error;
  const errorCode = payload.error_code !== undefined ? normalizeNotes(payload.error_code) : owned.error_code;
  const linkedOrder = await getOrderById(db, owned.order_id);
  if (!linkedOrder) throw new AutomationStateError("order_not_found", 404, "订单不存在");
  const nextOrderStatus = linkedOrder.status === "pending" || linkedOrder.status === "in_review" ? "in_progress" : linkedOrder.status;
  const jobFieldsChanged =
    owned.status !== nextStatus ||
    !isSameValue(owned.current_step, currentStep) ||
    !isSameValue(owned.last_error, lastError) ||
    !isSameValue(owned.error_code, errorCode);
  const customerMessageChanged =
    payload.customer_message !== undefined && !isSameValue(linkedOrder.customer_message, normalizeNotes(payload.customer_message));
  const internalMessageChanged =
    payload.internal_message !== undefined && !isSameValue(linkedOrder.internal_notes, normalizeNotes(payload.internal_message));
  const changed = jobFieldsChanged || customerMessageChanged || internalMessageChanged || nextOrderStatus !== linkedOrder.status;

  const now = new Date().toISOString();
  const result = await db
    .prepare(
      "update automation_jobs set status=?, current_step=?, last_error=?, error_code=?, heartbeat_at=?, lease_expires_at=?, updated_at=? where id=? and locked_by=? and status in ('claimed','running') and lease_expires_at > ?",
    )
    .bind(
      nextStatus,
      currentStep,
      lastError,
      errorCode,
      now,
      new Date(Date.now() + DEFAULT_LEASE_TTL_SECONDS * 1000).toISOString(),
      now,
      jobId,
      runnerId,
      now,
    )
    .run();
  if (resultChanges(result) !== 1) requireLease(null);

  if (changed) {
    await updateOrder(db, owned.order_id, {
      status: nextOrderStatus !== linkedOrder.status ? nextOrderStatus : undefined,
      automation_status: nextStatus,
      current_step: currentStep || undefined,
      customer_message: payload.customer_message,
      internal_notes: payload.internal_message,
      last_error: lastError,
      error_code: errorCode,
    });
    if (jobFieldsChanged) {
      await appendOrderEvent(db, {
        order_id: owned.order_id,
        event_type: "step_changed",
        old_status: linkedOrder.status,
        new_status: nextOrderStatus,
        message: payload.internal_message || `自动化步骤：${currentStep || "状态同步"}`,
        visibility: "internal",
        created_at: now,
      });
    }
  }
  return { job: requireJob(await getAutomationJobById(db, jobId)), changed };
}

export async function transitionAutomationToWaitingCustomer(
  db: D1Database,
  jobId: number,
  runnerId: string | null,
  input: { current_step?: string; customer_message?: string; internal_message?: string },
  force = false,
): Promise<{ job: AutomationJobRecord; changed: boolean }> {
  const current = requireJob(await getAutomationJobById(db, jobId));
  if (current.status === "waiting_customer") return { job: current, changed: false };
  if (current.status === "completed" || current.status === "cancelled") {
    throw new AutomationStateError("invalid_transition", 409, "已结束的任务不能等待客户操作");
  }
  if (!force) requireLease(await getOwnedAutomationJob(db, jobId, runnerId || "", new Date().toISOString()));
  const now = new Date().toISOString();
  const currentStep = normalizeNotes(input.current_step) || "等待客户操作";
  const shouldCreateVerification =
    current.task_type === "apple_account_registration" &&
    currentStep.includes("Apple 验证") &&
    !current.verification_received_at;
  const verificationToken = shouldCreateVerification ? current.verification_token || crypto.randomUUID() : current.verification_token;
  const verificationRequestedAt = shouldCreateVerification ? current.verification_requested_at || now : current.verification_requested_at;
  const result = await db
    .prepare(
      force
        ? "update automation_jobs set status='waiting_customer', current_step=?, verification_token=?, verification_requested_at=?, locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, updated_at=? where id=? and status not in ('completed','cancelled')"
        : "update automation_jobs set status='waiting_customer', current_step=?, verification_token=?, verification_requested_at=?, locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, updated_at=? where id=? and locked_by=? and status in ('claimed','running')",
    )
    .bind(
      currentStep,
      verificationToken,
      verificationRequestedAt,
      now,
      jobId,
      ...(force ? [] : [runnerId]),
    )
    .run();
  if (resultChanges(result) !== 1) requireLease(null);

  const message = normalizeNotes(input.customer_message) || "请完成客户本人需要进行的操作后，再继续处理订单。";
  await updateOrder(db, current.order_id, {
    status: "waiting_customer",
    automation_status: "waiting_customer",
    current_step: currentStep,
    customer_message: message,
    internal_notes: input.internal_message,
  });
  await appendOrderEvent(db, {
    order_id: current.order_id,
    event_type: "waiting_customer",
    old_status: "waiting_customer",
    new_status: "waiting_customer",
    message: input.internal_message || "自动化任务暂停，等待客户本人操作。",
    visibility: "internal",
    created_at: now,
  });
  return { job: requireJob(await getAutomationJobById(db, jobId)), changed: true };
}

export async function submitAppleVerification(
  db: D1Database,
  token: string,
): Promise<{ job: AutomationJobRecord; changed: boolean }> {
  const current = requireJob(await getAutomationJobByVerificationToken(db, token));
  if (current.verification_received_at && current.status !== "waiting_customer") {
    return { job: current, changed: false };
  }
  if (current.status !== "waiting_customer" || !(current.current_step || "").includes("Apple 验证")) {
    throw new AutomationStateError("verification_not_waiting", 409, "当前任务不在等待 Apple 验证状态");
  }
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `update automation_jobs
       set status='queued', current_step='邮箱/短信验证已提交', verification_received_at=?,
           next_run_at=?, locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null,
           last_error=null, error_code=null, updated_at=?
       where id=? and status='waiting_customer' and verification_received_at is null`,
    )
    .bind(now, now, now, current.id)
    .run();
  if (resultChanges(result) !== 1) return { job: requireJob(await getAutomationJobById(db, current.id)), changed: false };
  await updateOrder(db, current.order_id, {
    status: "in_progress",
    automation_status: "queued",
    needs_human: false,
    current_step: "邮箱/短信验证已提交",
    customer_message: "已收到验证信息，自动注册任务将继续处理。",
  });
  await appendOrderEvent(db, {
    order_id: current.order_id,
    event_type: "customer_verification_submitted",
    old_status: "in_progress",
    new_status: "in_progress",
    message: "客户已提交 Apple 验证信息，验证码未保存。",
    visibility: "internal",
    created_at: now,
  });
  return { job: requireJob(await getAutomationJobById(db, current.id)), changed: true };
}

export async function confirmAppleTaskVpnReady(db: D1Database, jobId: number): Promise<{ job: AutomationJobRecord; changed: boolean }> {
  const current = requireJob(await getAutomationJobById(db, jobId));
  if (current.task_type !== "apple_account_registration") {
    throw new AutomationStateError("not_apple_task", 409, "当前任务不是 Apple Account 自动注册任务");
  }
  if (current.status !== "waiting_customer" || !(current.current_step || "").includes("VPN")) {
    throw new AutomationStateError("vpn_not_waiting", 409, "当前任务不在等待 VPN 确认状态");
  }
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `update automation_jobs
       set status='queued', current_step='目标地区 VPN 已确认', next_run_at=?,
           locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null,
           last_error=null, error_code=null, updated_at=?
       where id=? and status='waiting_customer'`,
    )
    .bind(now, now, jobId)
    .run();
  if (resultChanges(result) !== 1) return { job: current, changed: false };
  await updateOrder(db, current.order_id, {
    status: "in_progress",
    automation_status: "queued",
    needs_human: false,
    current_step: "目标地区 VPN 已确认",
    customer_message: "目标地区网络环境已确认，自动注册任务将继续处理。",
  });
  await appendOrderEvent(db, {
    order_id: current.order_id,
    event_type: "apple_vpn_confirmed",
    old_status: "in_progress",
    new_status: "in_progress",
    message: "管理员已确认目标地区 VPN，Apple Account 任务重新入队。",
    visibility: "internal",
    created_at: now,
  });
  return { job: requireJob(await getAutomationJobById(db, jobId)), changed: true };
}

export async function resumeAutomationJob(db: D1Database, jobId: number): Promise<{ job: AutomationJobRecord; changed: boolean }> {
  const current = requireJob(await getAutomationJobById(db, jobId));
  if (!["waiting_customer", "needs_human"].includes(current.status)) return { job: current, changed: false };
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      "update automation_jobs set status='queued', current_step='继续处理', next_run_at=?, last_error=null, error_code=null, locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, updated_at=? where id=? and status in ('waiting_customer','needs_human')",
    )
    .bind(now, now, jobId)
    .run();
  if (resultChanges(result) !== 1) return { job: requireJob(await getAutomationJobById(db, jobId)), changed: false };
  await updateOrder(db, current.order_id, {
    status: "in_progress",
    automation_status: "queued",
    needs_human: false,
    current_step: "继续处理",
    customer_message: "已恢复处理，等待自动化继续。",
  });
  await appendOrderEvent(db, {
    order_id: current.order_id,
    event_type: "manual_resume",
    old_status: "in_progress",
    new_status: "in_progress",
    message: "自动化任务已恢复，重新等待执行器领取。",
    visibility: "internal",
    created_at: now,
  });
  return { job: requireJob(await getAutomationJobById(db, jobId)), changed: true };
}

export async function requeueAutomationJob(db: D1Database, jobId: number): Promise<{ job: AutomationJobRecord; changed: boolean }> {
  const current = requireJob(await getAutomationJobById(db, jobId));
  if (current.status === "completed" || current.status === "cancelled") {
    throw new AutomationStateError("invalid_transition", 409, "已完成或已取消的任务不能重新排队");
  }
  if (current.status === "queued") return { job: current, changed: false };
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      "update automation_jobs set status='queued', current_step='重新排队', attempts=0, next_run_at=?, last_error=null, error_code=null, locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, updated_at=? where id=? and status not in ('completed','cancelled')",
    )
    .bind(now, now, jobId)
    .run();
  if (resultChanges(result) !== 1) return { job: requireJob(await getAutomationJobById(db, jobId)), changed: false };
  await updateOrder(db, current.order_id, {
    status: "in_progress",
    automation_status: "queued",
    needs_human: false,
    current_step: "重新排队",
    customer_message: "任务已重新排队，等待自动化继续。",
  });
  await appendOrderEvent(db, {
    order_id: current.order_id,
    event_type: "job_requeued",
    old_status: "in_progress",
    new_status: "in_progress",
    message: "管理员已将自动化任务重新加入队列。",
    visibility: "internal",
    created_at: now,
  });
  return { job: requireJob(await getAutomationJobById(db, jobId)), changed: true };
}

export async function transitionAutomationToNeedsHuman(
  db: D1Database,
  jobId: number,
  runnerId: string | null,
  reason: string,
  force = false,
): Promise<{ job: AutomationJobRecord; changed: boolean }> {
  const current = requireJob(await getAutomationJobById(db, jobId));
  if (current.status === "needs_human") return { job: current, changed: false };
  if (current.status === "completed" || current.status === "cancelled") {
    throw new AutomationStateError("invalid_transition", 409, "已结束的任务不能转人工");
  }
  if (!force) requireLease(await getOwnedAutomationJob(db, jobId, runnerId || "", new Date().toISOString()));
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      force
        ? "update automation_jobs set status='needs_human', last_error=?, error_code='MANUAL_REVIEW_REQUIRED', locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, updated_at=? where id=? and status not in ('completed','cancelled')"
        : "update automation_jobs set status='needs_human', last_error=?, error_code='MANUAL_REVIEW_REQUIRED', locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, updated_at=? where id=? and locked_by=? and status in ('claimed','running')",
    )
    .bind(reason || "自动化无法安全继续，需要人工处理。", now, jobId, ...(force ? [] : [runnerId]))
    .run();
  if (resultChanges(result) !== 1) requireLease(null);
  await updateOrder(db, current.order_id, {
    status: "needs_human",
    automation_status: "needs_human",
    needs_human: true,
    customer_message: "订单需要人工处理，工作人员会继续跟进。",
    internal_notes: reason || "自动化无法安全继续。",
    error_code: "MANUAL_REVIEW_REQUIRED",
    last_error: reason || "自动化无法安全继续。",
  });
  await appendOrderEvent(db, {
    order_id: current.order_id,
    event_type: "needs_human",
    old_status: "needs_human",
    new_status: "needs_human",
    message: `自动化转人工：${reason || "无法安全继续"}`,
    visibility: "internal",
    created_at: now,
  });
  return { job: requireJob(await getAutomationJobById(db, jobId)), changed: true };
}

export async function completeAutomationJob(
  db: D1Database,
  jobId: number,
  runnerId: string,
  resultJson?: string,
): Promise<{ job: AutomationJobRecord; changed: boolean }> {
  const current = requireJob(await getAutomationJobById(db, jobId));
  if (current.status === "completed") return { job: current, changed: false };
  if (current.status === "cancelled" || current.status === "failed") {
    throw new AutomationStateError("invalid_transition", 409, "当前任务不能标记为完成");
  }
  requireLease(await getOwnedAutomationJob(db, jobId, runnerId, new Date().toISOString()));
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      "update automation_jobs set status='completed', current_step='处理完成', result_json=?, completed_at=?, locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, updated_at=? where id=? and locked_by=? and status in ('claimed','running')",
    )
    .bind(resultJson || null, now, now, jobId, runnerId)
    .run();
  if (resultChanges(result) !== 1) requireLease(null);
  await updateOrder(db, current.order_id, {
    status: "completed",
    automation_status: "completed",
    current_step: "处理完成",
    needs_human: false,
    customer_message: "订单处理已完成。",
  });
  await appendOrderEvent(db, {
    order_id: current.order_id,
    event_type: "job_completed",
    old_status: "completed",
    new_status: "completed",
    message: "自动化任务已完成。",
    visibility: "internal",
    created_at: now,
  });
  return { job: requireJob(await getAutomationJobById(db, jobId)), changed: true };
}

export async function failAutomationJob(
  db: D1Database,
  jobId: number,
  runnerId: string,
  input: {
    action: "retry" | "waiting_customer" | "needs_human" | "fail";
    reason: string;
    error_code?: AutomationErrorCode | string | null;
    retry_delay_seconds?: number;
  },
): Promise<{ job: AutomationJobRecord; changed: boolean }> {
  const current = requireJob(await getAutomationJobById(db, jobId));
  if (current.status === "failed") return { job: current, changed: false };
  if (input.action === "waiting_customer") return transitionAutomationToWaitingCustomer(db, jobId, runnerId, { internal_message: input.reason }, false);
  if (input.action === "needs_human") return transitionAutomationToNeedsHuman(db, jobId, runnerId, input.reason, false);
  requireLease(await getOwnedAutomationJob(db, jobId, runnerId, new Date().toISOString()));

  const now = new Date().toISOString();
  const maxAttempts = current.max_attempts || 3;
  if (input.action === "retry" && current.attempts < maxAttempts) {
    const delay = input.retry_delay_seconds && input.retry_delay_seconds > 0
      ? Math.min(600, Math.floor(input.retry_delay_seconds))
      : getRetryDelaySeconds(current.attempts);
    const nextRun = new Date(Date.now() + delay * 1000).toISOString();
    const result = await db
      .prepare(
        "update automation_jobs set status='retry_wait', next_run_at=?, last_error=?, error_code=?, locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, updated_at=? where id=? and locked_by=? and status in ('claimed','running')",
      )
      .bind(nextRun, input.reason, input.error_code || null, now, jobId, runnerId)
      .run();
    if (resultChanges(result) !== 1) requireLease(null);
    await updateOrder(db, current.order_id, {
      automation_status: "retry_wait",
      customer_message: "自动处理遇到临时问题，系统将在稍后重试。",
      internal_notes: input.reason,
      error_code: input.error_code || null,
      last_error: input.reason,
    });
    await appendOrderEvent(db, {
      order_id: current.order_id,
      event_type: "retry_scheduled",
      old_status: null,
      new_status: null,
      message: `自动化将在 ${delay} 秒后重试：${input.reason}`,
      visibility: "internal",
      created_at: now,
    });
    return { job: requireJob(await getAutomationJobById(db, jobId)), changed: true };
  }

  const result = await db
    .prepare(
      "update automation_jobs set status='failed', last_error=?, error_code=?, locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, updated_at=? where id=? and locked_by=? and status in ('claimed','running')",
    )
    .bind(input.reason, input.error_code || "EXECUTOR_INTERNAL_ERROR", now, jobId, runnerId)
    .run();
  if (resultChanges(result) !== 1) requireLease(null);
  await updateOrder(db, current.order_id, {
    status: "needs_human",
    automation_status: "failed",
    needs_human: true,
    customer_message: "自动处理未完成，需要人工跟进。",
    internal_notes: input.reason,
    error_code: input.error_code || "EXECUTOR_INTERNAL_ERROR",
    last_error: input.reason,
  });
  await appendOrderEvent(db, {
    order_id: current.order_id,
    event_type: "job_failed",
    old_status: "needs_human",
    new_status: "needs_human",
    message: `自动化任务失败：${input.reason}`,
    visibility: "internal",
    created_at: now,
  });
  return { job: requireJob(await getAutomationJobById(db, jobId)), changed: true };
}

export async function cancelAutomationJob(db: D1Database, jobId: number): Promise<{ job: AutomationJobRecord; changed: boolean }> {
  const current = requireJob(await getAutomationJobById(db, jobId));
  if (current.status === "cancelled") return { job: current, changed: false };
  if (current.status === "completed") throw new AutomationStateError("invalid_transition", 409, "已完成的任务不能取消");
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      "update automation_jobs set status='cancelled', locked_at=null, locked_by=null, lease_expires_at=null, heartbeat_at=null, updated_at=? where id=? and status <> 'completed'",
    )
    .bind(now, jobId)
    .run();
  if (resultChanges(result) !== 1) return { job: requireJob(await getAutomationJobById(db, jobId)), changed: false };
  await updateOrder(db, current.order_id, {
    status: "cancelled",
    automation_status: "cancelled",
    current_step: "已取消",
    customer_message: "订单已取消，当前停止处理。",
  });
  await appendOrderEvent(db, {
    order_id: current.order_id,
    event_type: "job_cancelled",
    old_status: "cancelled",
    new_status: "cancelled",
    message: "自动化任务已取消。",
    visibility: "internal",
    created_at: now,
  });
  return { job: requireJob(await getAutomationJobById(db, jobId)), changed: true };
}
