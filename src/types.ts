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
  in_review: "正在审核",
  in_progress: "处理中",
  waiting_customer: "等待客户操作",
  needs_human: "需要人工",
  completed: "已完成",
  cancelled: "已取消",
};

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
