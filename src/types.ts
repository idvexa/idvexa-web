export const ORDER_STATUSES = [
  "pending",
  "in_review",
  "in_progress",
  "waiting_customer",
  "needs_human",
  "completed",
  "cancelled",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export type VisibilityType = "customer" | "internal";

export const statusLabel: Record<OrderStatus, string> = {
  pending: "待处理",
  in_review: "审核中",
  in_progress: "处理中",
  waiting_customer: "等待客户操作",
  needs_human: "需要人工",
  completed: "已完成",
  cancelled: "已取消",
};

export const automationStatusLabel: Record<string, string> = {
  queued: "等待处理",
  running: "自动处理中",
  waiting_customer: "等待客户",
  needs_human: "需要人工",
  completed: "已完成",
  failed: "执行失败",
};

export const orderProgressLabel: Record<OrderStatus, string> = {
  pending: "订单已提交，等待受理。",
  in_review: "订单已进入审核，正在确认处理方式。",
  in_progress: "订单处理中，正在推进处理步骤。",
  waiting_customer: "订单待客户补充或确认信息。",
  needs_human: "订单需要人工处理，正在安排专人跟进。",
  completed: "订单处理已完成，请按提示确认后续。",
  cancelled: "订单已取消，当前终止处理。",
};

export function getAutomationStatusLabel(status: string): string {
  return automationStatusLabel[status] || "执行中";
}

export function getOrderProgressLabel(status: OrderStatus): string {
  return orderProgressLabel[status] || statusLabel[status];
}

export function getStatusLabel(status: OrderStatus): string {
  return statusLabel[status];
}

export const SERVICE_TYPES = [
  "海外账户注册协助",
  "注册失败处理",
  "App Store / 应用问题",
  "地区设置问题",
  "其他问题",
  "问题诊断",
] as const;

export type ServiceType = (typeof SERVICE_TYPES)[number];

export interface CreateOrderInput {
  service_type: ServiceType;
  device_type: string;
  target_region: string;
  issue_type: string;
  error_message: string;
  description: string;
  contact_type: string;
  contact_value: string;
}

export interface OrderRecord {
  id: number;
  order_number: string;
  service_type: string;
  device_type: string;
  target_region: string;
  issue_type: string;
  error_message: string;
  description: string;
  contact_type: string;
  contact_value: string;
  lookup_code_hash: string;
  status: OrderStatus;
  customer_message: string | null;
  automation_status: string | null;
  current_step: string | null;
  needs_human: number;
  error_code: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  amount: number | null;
  payment_status: string | null;
  payment_provider: string | null;
  internal_notes: string | null;
}

export interface OrderEventRecord {
  id: number;
  order_id: number;
  event_type: string;
  old_status: OrderStatus | null;
  new_status: OrderStatus | null;
  message: string;
  visibility: VisibilityType;
  created_at: string;
}

export interface AutomationJobRecord {
  id: number;
  order_id: number;
  status: string;
  current_step: string | null;
  attempts: number;
  locked_at: string | null;
  locked_by: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}
