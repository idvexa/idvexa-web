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

export const PAYMENT_STATUSES = [
  "unpaid",
  "pending_confirmation",
  "paid",
  "refunded",
] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_PROVIDERS = [
  "alipay",
  "wechat",
] as const;

export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

export const AUTOMATION_JOB_STATUSES = [
  "queued",
  "claimed",
  "running",
  "waiting_customer",
  "retry_wait",
  "needs_human",
  "completed",
  "failed",
  "cancelled",
] as const;

export type AutomationJobStatus = (typeof AUTOMATION_JOB_STATUSES)[number];

export const AUTOMATION_ERROR_CODES = [
  "NETWORK_TEMPORARY",
  "UPSTREAM_TEMPORARY",
  "USER_ACTION_REQUIRED",
  "CAPTCHA_REQUIRED",
  "TWO_FACTOR_REQUIRED",
  "UNEXPECTED_PAGE",
  "INVALID_ORDER_DATA",
  "EXECUTOR_INTERNAL_ERROR",
  "MANUAL_REVIEW_REQUIRED",
] as const;

export type AutomationErrorCode = (typeof AUTOMATION_ERROR_CODES)[number];

export const AUTOMATION_ELIGIBLE_SERVICE_TYPES = [
  "注册失败处理",
  "App Store / 应用问题",
  "地区设置问题",
  "问题诊断",
] as const;

export const statusLabel: Record<OrderStatus, string> = {
  pending: "待处理",
  in_review: "审核中",
  in_progress: "处理中",
  waiting_customer: "等待客户操作",
  needs_human: "异常",
  completed: "已完成",
  cancelled: "已取消",
};

export const automationStatusLabel: Record<string, string> = {
  queued: "等待处理",
  claimed: "已领取",
  running: "自动处理中",
  waiting_customer: "等待客户",
  retry_wait: "等待重试",
  needs_human: "需要人工",
  completed: "已完成",
  failed: "执行失败",
  cancelled: "已取消",
};

export const orderProgressLabel: Record<OrderStatus, string> = {
  pending: "订单已提交，等待受理。",
  in_review: "订单已进入审核，正在确认处理方式。",
  in_progress: "订单处理中，正在推进处理步骤。",
  waiting_customer: "订单待客户补充或确认信息。",
  needs_human: "订单处理出现异常，工作人员正在人工跟进。",
  completed: "订单处理已完成，请按提示确认后续。",
  cancelled: "订单已取消，当前终止处理。",
};

export const paymentStatusLabel: Record<PaymentStatus, string> = {
  unpaid: "待付款",
  pending_confirmation: "待确认",
  paid: "已付款",
  refunded: "已退款",
};

export const paymentProviderLabel: Record<PaymentProvider, string> = {
  alipay: "支付宝",
  wechat: "微信支付",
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

export function getPaymentStatusLabel(status: string | null | undefined): string {
  return paymentStatusLabel[(status || "unpaid") as PaymentStatus] || "待付款";
}

export function getPaymentProviderLabel(provider: string | null | undefined): string | null {
  if (!provider) return null;
  return paymentProviderLabel[provider as PaymentProvider] || null;
}

export function isValidAutomationJobStatus(status: string): status is AutomationJobStatus {
  return AUTOMATION_JOB_STATUSES.includes(status as AutomationJobStatus);
}

export function isValidPaymentStatus(status: string): status is PaymentStatus {
  return PAYMENT_STATUSES.includes(status as PaymentStatus);
}

export function isValidPaymentProvider(provider: string): provider is PaymentProvider {
  return PAYMENT_PROVIDERS.includes(provider as PaymentProvider);
}

export function isAutomationEligibleService(serviceType: string): boolean {
  return AUTOMATION_ELIGIBLE_SERVICE_TYPES.includes(serviceType as (typeof AUTOMATION_ELIGIBLE_SERVICE_TYPES)[number]);
}

export const SERVICE_PRICE_CNY = 29.9;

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
  first_name: string;
  last_name: string;
  issue_type: string;
  error_message: string;
  description: string;
  phone: string;
  email: string;
  contact_type?: string;
  contact_value?: string;
}

export interface OrderRecord {
  id: number;
  order_number: string;
  service_type: string;
  device_type: string;
  target_region: string;
  first_name: string | null;
  last_name: string | null;
  issue_type: string;
  error_message: string;
  description: string;
  contact_type: string;
  contact_value: string;
  phone: string | null;
  email: string | null;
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
  archived_at: string | null;
  amount: number | null;
  payment_status: PaymentStatus | null;
  payment_provider: PaymentProvider | null;
  internal_notes: string | null;
  automation_eligible: number;
  automation_test: number;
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
  status: AutomationJobStatus;
  current_step: string | null;
  attempts: number;
  max_attempts: number;
  locked_at: string | null;
  locked_by: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  next_run_at: string | null;
  last_error: string | null;
  error_code: AutomationErrorCode | string | null;
  result_json: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  executor_mode: "test" | "production" | string;
  task_type: string | null;
  verification_token: string | null;
  verification_requested_at: string | null;
  verification_received_at: string | null;
  order_number?: string;
  service_type?: string;
  device_type?: string;
  target_region?: string;
  first_name?: string | null;
  last_name?: string | null;
  phone?: string | null;
  email?: string | null;
}
