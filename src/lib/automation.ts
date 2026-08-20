import type { AutomationErrorCode, AutomationJobStatus } from "../types";

export const DEFAULT_LEASE_TTL_SECONDS = 90;
export const MAX_LEASE_TTL_SECONDS = 3600;
export const RETRY_BACKOFF_SECONDS = [30, 120, 600] as const;

export type AutomationDecisionAction =
  | "continue"
  | "retry"
  | "waiting_customer"
  | "needs_human"
  | "fail";

export interface AutomationDecisionInput {
  service_type?: string;
  current_step?: string | null;
  error_code?: AutomationErrorCode | string | null;
  context?: Record<string, string | number | boolean | null>;
}

export interface AutomationDecision {
  action: AutomationDecisionAction;
  reason: string;
}

export interface AutomationDecisionProvider {
  decide(input: AutomationDecisionInput): AutomationDecision;
}

export class RuleBasedDecisionProvider implements AutomationDecisionProvider {
  decide(input: AutomationDecisionInput): AutomationDecision {
    switch (input.error_code) {
      case "NETWORK_TEMPORARY":
      case "UPSTREAM_TEMPORARY":
      case "EXECUTOR_INTERNAL_ERROR":
        return { action: "retry", reason: "检测到临时性错误，稍后自动重试。" };
      case "USER_ACTION_REQUIRED":
      case "CAPTCHA_REQUIRED":
      case "TWO_FACTOR_REQUIRED":
        return { action: "waiting_customer", reason: "需要客户本人完成安全操作后继续。" };
      case "UNEXPECTED_PAGE":
      case "MANUAL_REVIEW_REQUIRED":
        return { action: "needs_human", reason: "页面或情况无法安全自动判断，需要人工处理。" };
      case "INVALID_ORDER_DATA":
        return { action: "fail", reason: "订单资料不完整或不符合处理条件。" };
      default:
        return { action: "needs_human", reason: "无法安全判断当前错误，需要人工处理。" };
    }
  }
}

export const decisionProvider = new RuleBasedDecisionProvider();

export class AutomationStateError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AutomationStateError";
  }
}

export function getRetryDelaySeconds(attempts: number): number {
  const index = Math.max(0, Math.min(RETRY_BACKOFF_SECONDS.length - 1, attempts - 1));
  return RETRY_BACKOFF_SECONDS[index];
}

export function parseLeaseTtl(value: string | undefined): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_LEASE_TTL_SECONDS;
  return Math.min(MAX_LEASE_TTL_SECONDS, Math.floor(parsed));
}

export function isTerminalAutomationStatus(status: AutomationJobStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}
