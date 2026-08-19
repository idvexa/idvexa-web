const base = process.env.BASE_URL || "http://127.0.0.1:8787";
const adminSecret = process.env.ADMIN_LOGIN_SECRET || "";
const adminSessionSecret = process.env.ADMIN_SESSION_SECRET || "";
const automationToken = process.env.AUTOMATION_API_TOKEN || "";

function log(step, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${step}${detail ? ` - ${detail}` : ""}`);
}

async function jsonFetch(path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(init.headers || {}),
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { response, data, text };
}

async function main() {
  let ok = true;

  const createPayload = {
    service_type: "注册失败处理",
    device_type: "iPhone 15",
    target_region: "美国",
    issue_type: "注册失败",
    error_message: "应用登录界面报错",
    description: "测试提交",
    contact_type: "微信",
    contact_value: "wx-test-001",
  };

  const createResult = await jsonFetch("/api/orders", {
    method: "POST",
    body: JSON.stringify(createPayload),
  });
  const createPass = createResult.response.ok && createResult.data?.ok && createResult.data.data?.order_number && createResult.data.data?.lookup_code;
  log("创建订单", createPass, createPass ? createResult.data.data.order_number : JSON.stringify(createResult.data || createResult.text));
  ok = ok && createPass;

  const orderNumber = createResult.data?.data?.order_number;
  const lookupCode = createResult.data?.data?.lookup_code;

  const queryResult = await jsonFetch(`/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=${encodeURIComponent(lookupCode || "")}`);
  const queryPass = queryResult.response.ok && queryResult.data?.ok && queryResult.data.data?.order_number === orderNumber;
  log("查询订单", queryPass, queryPass ? `status=${queryResult.data.data.status}` : JSON.stringify(queryResult.data || queryResult.text));
  ok = ok && queryPass;

  const queryWrong = await jsonFetch(`/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=wrong000`);
  const queryWrongPass = !queryWrong.response.ok;
  log("错误查询码应返回失败", queryWrongPass, queryWrongPass ? `status=${queryWrong.response.status}` : "未返回错误");
  ok = ok && queryWrongPass;

  const sensitiveReject = await jsonFetch("/api/orders", {
    method: "POST",
    body: JSON.stringify({
      ...createPayload,
      issue_type: "验证码验证失败",
      error_message: "验证码错误",
    }),
  });
  const sensitivePass = !sensitiveReject.response.ok;
  log("敏感信息提交应被拦截", sensitivePass, sensitivePass ? `status=${sensitiveReject.response.status}` : "未拦截");
  ok = ok && sensitivePass;

  const adminLoginNoSecret = await jsonFetch("/api/admin/login", { method: "POST", body: JSON.stringify({ password: "test" }) });
  log("管理员登录未配密钥应返回配置或未授权提示", adminLoginNoSecret.response.status === 401 || adminLoginNoSecret.response.status === 500, `status=${adminLoginNoSecret.response.status}`);

  const diagResult = await jsonFetch("/api/diagnosis", {
    method: "POST",
    body: JSON.stringify({
      service_type: "注册失败处理",
      device_type: "iPhone",
      target_region: "日本",
      issue_type: "注册失败",
      error_message: "验证码错误",
    }),
  });
  const diagPass = diagResult.response.ok && diagResult.data?.ok && typeof diagResult.data.data?.suggested_automation_step === "string";
  log("问题诊断", diagPass);
  ok = ok && diagPass;

  const autoNoToken = await jsonFetch("/api/automation/jobs");
  const autoNoTokenPass = autoNoToken.response.status === 401;
  log("自动化 API 未带 token 应拒绝", autoNoTokenPass, `status=${autoNoToken.response.status}`);
  ok = ok && autoNoTokenPass;

  if (automationToken) {
    const autoToken = await jsonFetch("/api/automation/jobs", { headers: { Authorization: `Bearer ${automationToken}` } });
    const autoTokenPass = autoToken.response.ok;
    log("自动化 API 带 token 可以访问", autoTokenPass, `status=${autoToken.response.status}`);
    ok = ok && autoTokenPass;
  } else {
    log("自动化 API token 未配置，跳过有效 token 测试", true, "请设置 AUTOMATION_API_TOKEN 后补测");
  }

  const adminMe = await jsonFetch("/api/admin/me");
  log("管理员接口未登录应返回未授权", adminMe.response.status === 401 || adminMe.response.status === 500);

  const orderPage = await jsonFetch("/order");
  const orderPagePass = orderPage.response.ok && orderPage.text.includes("订单查询");
  log("订单查询页可访问", orderPagePass);
  ok = ok && orderPagePass;

  const notFound = await fetch(`${base}/not-exists-page`);
  log("404 页面返回", notFound.status === 404);

  if (!ok) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
