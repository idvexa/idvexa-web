import { randomCode } from "./crypto";
import {
  ORDER_STATUSES,
  statusLabel,
  type AutomationJobRecord,
  type CreateOrderInput,
  type OrderEventRecord,
  type OrderRecord,
  type OrderStatus,
  type VisibilityType,
} from "../types";

export interface ListAdminOrdersOptions {
  q?: string;
  status?: OrderStatus;
  service_type?: string;
  sort?: "asc" | "desc";
  limit?: number;
}

function getStatusText(status: OrderStatus): string {
  return statusLabel[status];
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

  const orderResult = await db
    .prepare(
      `insert into orders(
        order_number,service_type,device_type,target_region,issue_type,error_message,description,
        contact_type,contact_value,lookup_code_hash,status,customer_message,automation_status,current_step,
        needs_human,error_code,last_error,amount,payment_status,payment_provider,created_at,updated_at,
        completed_at,internal_notes
      ) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      orderNumber,
      payload.service_type,
      payload.device_type,
      payload.target_region,
      payload.issue_type,
      payload.error_message,
      payload.description,
      payload.contact_type,
      payload.contact_value,
      lookupCodeHash,
      "pending",
      null,
      "queued",
      "submitted",
      0,
      null,
      null,
      null,
      "unpaid",
      null,
      now,
      now,
      null,
      null,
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

  await db
    .prepare(
      "insert into automation_jobs(order_id,status,current_step,attempts,locked_at,locked_by,last_error,created_at,updated_at) values(?,?,?,?,?,?,?,?,?)",
    )
    .bind(id, "queued", "submitted", 0, null, null, null, now, now)
    .run();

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
  const updates: string[] = ["updated_at = ?"];
  const args: unknown[] = [now];
  const finalStatus = input.status || order.status;

  if (typeof input.customer_message !== "undefined") {
    updates.push("customer_message = ?");
    args.push(input.customer_message);
  }
  if (typeof input.internal_notes !== "undefined") {
    updates.push("internal_notes = ?");
    args.push(input.internal_notes);
  }
  if (typeof input.automation_status !== "undefined") {
    updates.push("automation_status = ?");
    args.push(input.automation_status);
  }
  if (typeof input.current_step !== "undefined") {
    updates.push("current_step = ?");
    args.push(input.current_step);
  }
  if (typeof input.needs_human !== "undefined") {
    updates.push("needs_human = ?");
    args.push(input.needs_human ? 1 : 0);
  }
  if (typeof input.error_code !== "undefined") {
    updates.push("error_code = ?");
    args.push(input.error_code);
  }
  if (typeof input.last_error !== "undefined") {
    updates.push("last_error = ?");
    args.push(input.last_error);
  }

  if (input.status) {
    updates.push("status = ?");
    args.push(input.status);
    if (input.status !== order.status) {
      updates.push(input.status === "completed" || input.status === "cancelled" ? "completed_at = ?" : "completed_at = ?");
      args.push(input.status === "completed" || input.status === "cancelled" ? now : null);
    }
  }

  args.push(orderId);
  await db.prepare(`update orders set ${updates.join(", ")} where id = ?`).bind(...args).run();

  const updated = (await getOrderById(db, orderId)) as OrderRecord;
  if (!updated) throw new Error("更新失败");

  if (input.status && input.status !== order.status) {
    await addStatusEvent(db, orderId, order.status, input.status, "", now);
  }

  if (typeof input.customer_message === "string" && input.customer_message.trim()) {
    await appendOrderEvent(db, {
      order_id: orderId,
      event_type: "customer_note",
      old_status: finalStatus,
      new_status: finalStatus,
      message: input.customer_message,
      visibility: "customer",
      created_at: now,
    });
  }

  if (typeof input.internal_notes === "string" && input.internal_notes.trim()) {
    await appendOrderEvent(db, {
      order_id: orderId,
      event_type: "internal_note",
      old_status: finalStatus,
      new_status: finalStatus,
      message: input.internal_notes,
      visibility: "internal",
      created_at: now,
    });
  }

  return updated;
}

export async function listAdminOrders(db: D1Database, options: ListAdminOrdersOptions = {}): Promise<OrderRecord[]> {
  const filters: string[] = [];
  const binds: unknown[] = [];

  if (options.q) {
    filters.push("(order_number like ? OR contact_value like ? OR service_type like ?)");
    const kw = `%${options.q}%`;
    binds.push(kw, kw, kw);
  }

  if (options.status) {
    filters.push("status = ?");
    binds.push(options.status);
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

export async function getDashboardCounts(db: D1Database): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  const total = await db.prepare("select count(*) as c from orders").first<{ c: number }>();
  result.total = Number(total?.c || 0);

  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0).toISOString();
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0).toISOString();
  const today = await db
    .prepare("select count(*) as c from orders where created_at >= ? and created_at < ?")
    .bind(start, end)
    .first<{ c: number }>();
  result.today_new = Number(today?.c || 0);

  for (const status of ORDER_STATUSES) {
    const row = await db.prepare("select count(*) as c from orders where status = ?").bind(status).first<{ c: number }>();
    result[status] = Number(row?.c || 0);
  }
  return result;
}

export async function claimNextAutomationJob(
  db: D1Database,
  runnerId: string,
): Promise<(AutomationJobRecord & { order_number: string }) | null> {
  const candidate = await db
    .prepare(
      `
      select j.*, o.order_number
      from automation_jobs j
      join orders o on o.id = j.order_id
      where j.status = 'queued'
      order by j.created_at asc
      limit 1
      `,
    )
    .first<(AutomationJobRecord & { order_number: string })>();
  if (!candidate) return null;

  const now = new Date().toISOString();
  const claimResult = await db
    .prepare("update automation_jobs set status='running', locked_by=?, locked_at=?, updated_at=? where id = ? and status='queued'")
    .bind(runnerId, now, now, candidate.id)
    .run();
  if (!claimResult.success) return null;

  return (await db
    .prepare(
      `
      select j.*, o.order_number
      from automation_jobs j
      join orders o on o.id = j.order_id
      where j.id = ?
      `,
    )
    .bind(candidate.id)
    .first<(AutomationJobRecord & { order_number: string })>()) as (AutomationJobRecord & { order_number: string }) | null;
}

export async function reportAutomationProgress(
  db: D1Database,
  jobId: number,
  payload: {
    status?: string;
    current_step?: string;
    last_error?: string;
    needs_human?: boolean;
    attempts_increment?: number;
    order_status?: OrderStatus;
  },
): Promise<void> {
  const job = await db
    .prepare("select id, order_id, status, attempts, current_step from automation_jobs where id = ?")
    .bind(jobId)
    .first<{
      id: number;
      order_id: number;
      status: string;
      attempts: number;
      current_step: string | null;
    }>();
  if (!job) {
    throw new Error("任务不存在");
  }

  const now = new Date().toISOString();
  const attempts = job.attempts + Math.max(0, Math.floor(payload.attempts_increment || 0));
  const sets: string[] = ["updated_at = ?", "attempts = ?"];
  const args: unknown[] = [now, attempts];

  if (payload.status) {
    sets.push("status = ?");
    args.push(payload.status);
  }
  if (payload.current_step !== undefined) {
    sets.push("current_step = ?");
    args.push(payload.current_step || null);
  }
  if (payload.last_error !== undefined) {
    sets.push("last_error = ?");
    args.push(payload.last_error);
  }

  args.push(jobId);
  await db.prepare(`update automation_jobs set ${sets.join(", ")} where id = ?`).bind(...args).run();

  if (payload.order_status) {
    await updateOrder(db, job.order_id, {
      status: payload.order_status,
      automation_status: payload.status || job.status,
      current_step: payload.current_step,
      needs_human: payload.needs_human,
      last_error: payload.last_error,
      customer_message: payload.last_error ? `自动化执行状态：${payload.last_error}` : undefined,
      internal_notes: payload.last_error ? `自动化执行状态：${payload.last_error}` : undefined,
    });
  } else if (payload.needs_human !== undefined || payload.last_error !== undefined) {
    await updateOrder(db, job.order_id, {
      needs_human: payload.needs_human,
      last_error: payload.last_error,
    });
  }

  await appendOrderEvent(db, {
    order_id: job.order_id,
    event_type: "automation_progress",
    old_status: null,
    new_status: null,
    message: `自动化任务更新：${payload.current_step || payload.status || "状态同步"}`,
    visibility: "internal",
    created_at: now,
  });
}
