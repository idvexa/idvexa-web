import { SERVICE_TYPES } from "../types";

export interface DiagnosisInput {
  service_type: string;
  device_type: string;
  target_region: string;
  issue_type: string;
  error_message: string;
}

export interface DiagnosisResult {
  issues: string[];
  checks: string[];
  recommend_human: boolean;
  suggested_automation_step: string;
}

export interface DiagnosisProvider {
  diagnose(input: DiagnosisInput): DiagnosisResult;
}

class LocalRuleDiagnosisProvider implements DiagnosisProvider {
  diagnose(input: DiagnosisInput): DiagnosisResult {
    const lower = `${input.service_type} ${input.device_type} ${input.target_region} ${input.issue_type} ${input.error_message}`.toLowerCase();
    const checks: string[] = [];
    let recommendHuman = false;

    if (/(2fa|验证码|captcha|验证码|验证码|邮箱验证码|短信)/i.test(input.error_message + input.issue_type)) {
      checks.push("页面出现验证码/2FA 提示，建议由客户本人完成该环节。");
      recommendHuman = true;
    }

    if (/(地区|region|country|国家)/i.test(input.issue_type + input.error_message)) {
      checks.push("核对账号与目标应用商店地区设置是否一致，避免地区冲突导致注册失败。");
    }

    if (/(支付|账单|card|银行卡|billing)/i.test(input.error_message)) {
      checks.push("涉及支付/账单信息时通常需要客户本人确认，当前建议转为人工处理。");
      recommendHuman = true;
    }

    if (/(购买|登录|login|register|注册|app store|appstore|更新|下载)/i.test(lower)) {
      checks.push("建议先核对网络、系统时间、App Store 软件版本与当前设备登录状态。");
    }

    if (!checks.length) {
      checks.push("建议先确认当前账号状态、报错时间点和重现步骤，再提交详细截图或报错截屏。");
    }

    const issueList = Array.from(
      new Set([
        "问题描述已纳入处理，建议由 AI 先行给出可执行建议。",
        ...checks,
      ]),
    );

    const serviceStep =
      SERVICE_TYPES.includes(input.service_type as (typeof SERVICE_TYPES)[number])
        ? input.service_type
        : "问题诊断";

    return {
      issues: issueList.slice(0, 3),
      checks,
      recommend_human: recommendHuman,
      suggested_automation_step: `建议按“${serviceStep}”流程执行第一轮排查与人工确认项。`,
    };
  }
}

export const diagnosisProvider: DiagnosisProvider = new LocalRuleDiagnosisProvider();
