const base = process.env.BASE_URL || "http://127.0.0.1:8787";
const adminSecret = process.env.ADMIN_LOGIN_SECRET || "";
const adminSessionSecret = process.env.ADMIN_SESSION_SECRET || "";
const automationToken = process.env.AUTOMATION_API_TOKEN || "";
const testMarker = `SMOKE_${Date.now()}`;
const testDigits = String(Date.now()).slice(-8);

function log(step, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${step}${detail ? ` - ${detail}` : ""}`);
}

async function jsonFetch(path, init = {}, extraHeaders = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(init.headers || {}),
      ...(extraHeaders || {}),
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

async function tryAdminLogin() {
  if (!adminSecret || !adminSessionSecret) {
    return { enabled: false, cookie: null, reason: "admin env not set" };
  }

  const login = await jsonFetch("/api/admin/login", {
    method: "POST",
    body: JSON.stringify({ password: adminSecret }),
  });

  if (!login.response.ok || !login.data?.ok) {
    return {
      enabled: false,
      cookie: null,
      reason: `admin login failed: ${login.response.status}`,
    };
  }

  const cookie = login.response.headers.get("set-cookie") || null;
  const sessionCookie = cookie ? cookie.split(";")[0] : null;
  return { enabled: Boolean(sessionCookie), cookie: sessionCookie, reason: "" };
}

async function adminFetch(cookie, path, init = {}) {
  if (!cookie) return { response: { ok: false, status: 401 }, data: null, text: "no admin cookie" };
  return jsonFetch(path, init, { Cookie: cookie });
}

async function main() {
  let ok = true;

  const createPayload = {
    service_type: "海外账户注册协助",
    device_type: "iPhone",
    target_region: "United States",
    first_name: "Alex",
    last_name: "Morgan",
    phone: `+86 138${testDigits}`,
    email: `smoke-user-${testDigits}@example.com`,
  };

  const createResult = await jsonFetch("/api/orders", {
    method: "POST",
    body: JSON.stringify(createPayload),
  });
  const createPass = createResult.response.ok && createResult.data?.ok && createResult.data.data?.order_number && createResult.data.data?.lookup_code;
  log("创建订单", createPass, createPass ? createResult.data.data.order_number : JSON.stringify(createResult.data || createResult.text));
  ok = ok && createPass;

  const pricePass = createResult.data?.data?.price_cny === 29.9 && createResult.data?.data?.currency === "CNY";
  log("统一服务价格为 29.9 元", pricePass);
  ok = ok && pricePass;

  const regionDisplayPass = createResult.data?.data?.target_region === "United States" && createResult.data?.data?.target_region_display === "美国";
  log("创建订单返回中文目标地区且内部值不变", regionDisplayPass);
  ok = ok && regionDisplayPass;

  const duplicateCreate = await jsonFetch("/api/orders", {
    method: "POST",
    body: JSON.stringify(createPayload),
  });
  const duplicatePass = duplicateCreate.response.status === 409 && duplicateCreate.data?.error?.code === "duplicate_order";
  log("重复提交相同需求应被拦截", duplicatePass, `status=${duplicateCreate.response.status}`);
  ok = ok && duplicatePass;

  const defaultPaymentPass = createResult.data?.data?.payment_status === "unpaid" &&
    createResult.data?.data?.payment_status_text === "待付款" &&
    createResult.data?.data?.payment_provider === null &&
    createResult.data?.data?.payment_provider_text === null;
  log("新订单默认付款状态为待付款", defaultPaymentPass);
  ok = ok && defaultPaymentPass;

  const defaultPaymentQrPass = (
    createResult.data?.data?.alipay_qr_url === null ||
    typeof createResult.data?.data?.alipay_qr_url === "string"
  ) && (
    createResult.data?.data?.wechat_qr_url === null ||
    typeof createResult.data?.data?.wechat_qr_url === "string"
  );
  log("创建订单返回当前收款二维码配置状态", defaultPaymentQrPass);
  ok = ok && defaultPaymentQrPass;

  const orderNumber = createResult.data?.data?.order_number;
  const lookupCode = createResult.data?.data?.lookup_code;

  const queryResult = await jsonFetch(`/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=${encodeURIComponent(lookupCode || "")}`);
  const queryPass = queryResult.response.ok && queryResult.data?.ok && queryResult.data.data?.order_number === orderNumber;
  log("查询订单", queryPass, queryPass ? `status=${queryResult.data.data.status}` : JSON.stringify(queryResult.data || queryResult.text));
  ok = ok && queryPass;

  const queryPricePass = queryResult.data?.data?.price_cny === 29.9 && queryResult.data?.data?.currency === "CNY";
  log("客户查询接口显示 29.9 CNY", queryPricePass);
  ok = ok && queryPricePass;

  const queryPaymentPass = queryResult.data?.data?.payment_status === "unpaid" &&
    queryResult.data?.data?.payment_status_text === "待付款" &&
    queryResult.data?.data?.payment_provider === null &&
    queryResult.data?.data?.payment_provider_text === null;
  log("客户查询接口显示默认付款状态", queryPaymentPass);
  ok = ok && queryPaymentPass;

  const queryPaymentQrPass = (
    queryResult.data?.data?.alipay_qr_url === null ||
    typeof queryResult.data?.data?.alipay_qr_url === "string"
  ) && (
    queryResult.data?.data?.wechat_qr_url === null ||
    typeof queryResult.data?.data?.wechat_qr_url === "string"
  );
  log("客户查询接口返回当前收款二维码配置状态", queryPaymentQrPass);
  ok = ok && queryPaymentQrPass;

  const publicContactHidden = !Object.prototype.hasOwnProperty.call(queryResult.data?.data || {}, "phone") &&
    !Object.prototype.hasOwnProperty.call(queryResult.data?.data || {}, "email");
  log("客户查询接口不暴露联系方式", publicContactHidden);
  ok = ok && publicContactHidden;

  const queryData = queryResult.data?.data || {};
  const containsSubmitted =
    /submitted/i.test(queryData.progress || queryData.current_step || "") ||
    (queryData.timeline || []).some((item) => /submitted/i.test(item.step || ""));
  const progressPass = !containsSubmitted;
  log("订单进度不再出现 submitted", progressPass, progressPass ? "" : "检测到技术字段");
  ok = ok && progressPass;

  const queryWrong = await jsonFetch(`/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=wrong000`);
  const queryWrongPass = !queryWrong.response.ok;
  log("错误查询码应返回失败", queryWrongPass, queryWrongPass ? `status=${queryWrong.response.status}` : "未返回错误");
  ok = ok && queryWrongPass;

  const queryOnlyOrderNumber = await jsonFetch(`/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}`);
  const queryOnlyOrderNumberPass = queryOnlyOrderNumber.response.status === 400;
  log("仅知道订单号不能查询订单", queryOnlyOrderNumberPass, `status=${queryOnlyOrderNumber.response.status}`);
  ok = ok && queryOnlyOrderNumberPass;

  const queryOnlyLookupCode = await jsonFetch(`/api/orders/lookup?lookup_code=${encodeURIComponent(lookupCode || "")}`);
  const queryOnlyLookupCodePass = queryOnlyLookupCode.response.status === 400;
  log("缺少订单号的查询必须拒绝", queryOnlyLookupCodePass, `status=${queryOnlyLookupCode.response.status}`);
  ok = ok && queryOnlyLookupCodePass;

  const otherOrderPayload = {
    ...createPayload,
    description: `另一笔订单 ${testMarker}`,
    phone: "+86 13800000002",
    email: `other-${testMarker}@example.com`,
  };
  const otherCreate = await jsonFetch("/api/orders", {
    method: "POST",
    body: JSON.stringify(otherOrderPayload),
  });
  const otherOrderNumber = otherCreate.data?.data?.order_number;
  const otherLookupCode = otherCreate.data?.data?.lookup_code;
  const otherCreatePass = otherCreate.response.ok && otherOrderNumber && otherLookupCode;
  log("创建第二笔订单用于越权验证", otherCreatePass, otherOrderNumber || `status=${otherCreate.response.status}`);
  ok = ok && otherCreatePass;

  const crossOrderQuery = await jsonFetch(
    `/api/orders/lookup?order_number=${encodeURIComponent(otherOrderNumber || "")}&lookup_code=${encodeURIComponent(lookupCode || "")}`,
  );
  const crossOrderQueryPass = crossOrderQuery.response.status === 404;
  log("订单号与其他订单查询码混用必须拒绝", crossOrderQueryPass, `status=${crossOrderQuery.response.status}`);
  ok = ok && crossOrderQueryPass;

  const sensitiveReject = await jsonFetch("/api/orders", {
    method: "POST",
    body: JSON.stringify({
      ...createPayload,
      target_region: "密码",
    }),
  });
  const sensitivePass = !sensitiveReject.response.ok;
  log("敏感信息提交应被拦截", sensitivePass, sensitivePass ? `status=${sensitiveReject.response.status}` : "未拦截");
  ok = ok && sensitivePass;

  const missingContact = await jsonFetch("/api/orders", {
    method: "POST",
    body: JSON.stringify({ ...createPayload, phone: "", email: "" }),
  });
  const contactRequiredPass = missingContact.response.status === 400;
  log("手机号和邮箱均为必填项", contactRequiredPass, `status=${missingContact.response.status}`);
  ok = ok && contactRequiredPass;

  const invalidContact = await jsonFetch("/api/orders", {
    method: "POST",
    body: JSON.stringify({ ...createPayload, phone: "abc", email: "invalid-email" }),
  });
  const contactFormatPass = invalidContact.response.status === 400;
  log("手机号和邮箱格式校验", contactFormatPass, `status=${invalidContact.response.status}`);
  ok = ok && contactFormatPass;

  const tooLongOrder = await jsonFetch("/api/orders", {
    method: "POST",
    body: JSON.stringify({ ...createPayload, email: `long-${testMarker}@example.com`, target_region: "x".repeat(1300) }),
  });
  const tooLongPass = tooLongOrder.response.status === 400;
  log("下单字段长度限制", tooLongPass, `status=${tooLongOrder.response.status}`);
  ok = ok && tooLongPass;

  const oversizedOrder = await jsonFetch("/api/orders", {
    method: "POST",
    body: JSON.stringify({ ...createPayload, email: `oversized-${testMarker}@example.com`, description: "x".repeat(20000) }),
  });
  const oversizedPass = oversizedOrder.response.status === 413;
  log("下单请求体大小限制", oversizedPass, `status=${oversizedOrder.response.status}`);
  ok = ok && oversizedPass;

  const adminLoginNoSecret = await jsonFetch("/api/admin/login", { method: "POST", body: JSON.stringify({ password: "test" }) });
  log("管理员登录未配密钥应返回配置或未授权提示", adminLoginNoSecret.response.status === 401 || adminLoginNoSecret.response.status === 500, `status=${adminLoginNoSecret.response.status}`);

  const diagResult = await jsonFetch("/api/diagnosis", {
    method: "POST",
    body: JSON.stringify({
      service_type: "海外账户注册协助",
      device_type: "iPhone",
      target_region: "日本",
      issue_type: "账户注册协助",
      error_message: "无",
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

  const homePage = await jsonFetch("/");
  const targetRegionSelect = homePage.text.match(/<select name="target_region" required>([\s\S]*?)<\/select>/)?.[1] || "";
  const targetRegionOptionCount = (targetRegionSelect.match(/<option value="(?!")/g) || []).length;
  const homeRegionPass = targetRegionOptionCount === 142 &&
    targetRegionSelect.includes('value="Bahrain">巴林</option>') &&
    targetRegionSelect.includes('value="United States">美国</option>');
  const orderStatusScript = await jsonFetch("/order_status.js");
  const homeFlowPass = homePage.response.ok && orderStatusScript.response.ok && homePage.text.includes("统一服务价") &&
    homePage.text.includes('name="target_region"') && homePage.text.includes('name="phone"') &&
    homePage.text.includes('name="email"') && homePage.text.includes('name="first_name"') &&
    homePage.text.includes('name="last_name"') && homePage.text.includes('/order_status.js') &&
    orderStatusScript.text.includes("付款方式暂未开放") &&
    orderStatusScript.text.includes("支付宝") && orderStatusScript.text.includes("微信支付") &&
    orderStatusScript.text.includes("/api/orders/payment-submitted") && homeRegionPass;
  const homePricePass = homePage.text.includes("¥29.9") && homePage.text.includes("29.9 元");
  log("首页展示 29.9 元办理流程和双联系方式表单", homeFlowPass && homePricePass);
  ok = ok && homePricePass;
  ok = ok && homeFlowPass;

  const securityHeadersPass =
    (homePage.response.headers.get("content-security-policy") || "").includes("frame-ancestors 'none'") &&
    homePage.response.headers.get("x-content-type-options") === "nosniff" &&
    homePage.response.headers.get("x-frame-options") === "DENY";
  log("页面返回基础安全响应头", securityHeadersPass);
  ok = ok && securityHeadersPass;

  const healthz = await jsonFetch("/healthz");
  const healthText = JSON.stringify(healthz.data || {});
  const healthzPass = healthz.response.ok &&
    healthz.data?.data?.worker?.status === "ok" &&
    ["ok", "error"].includes(healthz.data?.data?.d1?.status) &&
    typeof healthz.data?.data?.version === "string" &&
    !/ADMIN_|SECRET|TOKEN|LOOKUP|QR_URL|AUTOMATION_API_TOKEN|@|\\+86|lookup_code|wechat\\.jpg|alipay\\.jpg/i.test(healthText);
  log("公开健康检查只返回脱敏系统状态", healthzPass);
  ok = ok && healthzPass;

  const customerXssEscapePass =
    orderStatusScript.text.includes("escapeHtml(feedback.title)") &&
    orderStatusScript.text.includes("escapeHtml(feedback.message)") &&
    orderStatusScript.text.includes("escapeHtml(data.order_number)") &&
    orderStatusScript.text.includes("escapeHtml(method.qr)");
  log("用户端动态字段渲染已转义", customerXssEscapePass);
  ok = ok && customerXssEscapePass;

  const directAdminHtml = await fetch(`${base}/admin.html`, { redirect: "manual" });
  const directAdminHtmlPass = [301, 302, 303, 307, 308].includes(directAdminHtml.status);
  log("未登录直连 admin.html 不应返回后台页面", directAdminHtmlPass, `status=${directAdminHtml.status}`);
  ok = ok && directAdminHtmlPass;

  const notFound = await fetch(`${base}/not-exists-page`);
  log("404 页面返回", notFound.status === 404);

  const adminSession = await tryAdminLogin();
  if (adminSession.enabled && adminSession.cookie) {
    const adminPageWithSession = await adminFetch(adminSession.cookie, "/admin");
    const adminStatusUiPass = adminPageWithSession.response.ok &&
      adminPageWithSession.text.includes('<option value="pending">待处理</option>') &&
      adminPageWithSession.text.includes('<option value="in_progress">处理中</option>') &&
      adminPageWithSession.text.includes('<option value="completed">已完成</option>') &&
      adminPageWithSession.text.includes('<option value="needs_human">异常</option>') &&
      adminPageWithSession.text.includes('<option value="paid">已付款</option>') &&
      adminPageWithSession.text.includes("今日运营总览") &&
      adminPageWithSession.text.includes("今日新订单") &&
      adminPageWithSession.text.includes("待确认付款") &&
      adminPageWithSession.text.includes("今日已付款金额") &&
      adminPageWithSession.text.includes('data-payment-status="pending_confirmation"') &&
      adminPageWithSession.text.includes("复制手机号") &&
      adminPageWithSession.text.includes("复制邮箱") &&
      adminPageWithSession.text.includes("常用快捷文案") &&
      adminPageWithSession.text.includes("标记处理中") &&
      adminPageWithSession.text.includes("确认已付款") &&
      adminPageWithSession.text.includes("标记完成") &&
      adminPageWithSession.text.includes("标记异常") &&
      adminPageWithSession.text.includes("showToast") &&
      !adminPageWithSession.text.includes("alert(") &&
      adminPageWithSession.text.includes("未处理通知") &&
      adminPageWithSession.text.includes("系统状态") &&
      adminPageWithSession.text.includes("/api/admin/system-status") &&
      adminPageWithSession.text.includes("查看归档订单") &&
      adminPageWithSession.text.includes("历史订单管理") &&
      adminPageWithSession.text.includes("/api/admin/orders/${id}/archive") &&
      adminPageWithSession.text.includes("处理备注");
    log("后台支持运营首页、复制、快捷操作、通知和处理备注", adminStatusUiPass);
    ok = ok && adminStatusUiPass;

    const systemStatus = await adminFetch(adminSession.cookie, "/api/admin/system-status");
    const systemStatusText = JSON.stringify(systemStatus.data || {});
    const systemStatusPass = systemStatus.response.ok &&
      systemStatus.data?.data?.worker?.status === "ok" &&
      ["ok", "error"].includes(systemStatus.data?.data?.d1?.status) &&
      typeof systemStatus.data?.data?.recent_errors?.last_24h === "number" &&
      Object.prototype.hasOwnProperty.call(systemStatus.data?.data?.notifications || {}, "recent_failed_count") &&
      !/ADMIN_|SECRET|TOKEN|LOOKUP|QR_URL|AUTOMATION_API_TOKEN|@|\\+86|lookup_code|wechat\\.jpg|alipay\\.jpg/i.test(systemStatusText);
    log("后台系统状态返回脱敏运行监控", systemStatusPass);
    ok = ok && systemStatusPass;

    const orderList = await adminFetch(adminSession.cookie, `/api/admin/orders?q=${encodeURIComponent(orderNumber || "")}`);
    const listData = Array.isArray(orderList.data?.data) ? orderList.data.data : (Array.isArray(orderList.data) ? orderList.data : []);
    const firstOrder = listData?.[0];
    if (!firstOrder?.id) {
      log("管理员订单列表查询", false, "未取到刚创建订单");
      ok = false;
    } else {
      const orderId = firstOrder.id;
      const orderDetail = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`);
      const orderPayload = orderDetail.data || {};
      const adminOrder = orderPayload.order || orderPayload.data?.order || {};
      const orderEvents = Array.isArray(orderPayload.timeline)
        ? orderPayload.timeline
        : (Array.isArray(orderPayload.data?.timeline) ? orderPayload.data.timeline : []);

      if (!adminOrder.id) {
        log("管理员订单详情查询", false, "详情数据异常");
        ok = false;
      } else {
        const adminContactPass = adminOrder.phone === createPayload.phone && adminOrder.email === createPayload.email &&
          adminOrder.first_name === createPayload.first_name && adminOrder.last_name === createPayload.last_name &&
          adminOrder.amount === 29.9;
        log("后台清晰保存英文姓名、手机号、邮箱和 29.9 元价格", adminContactPass);
        ok = ok && adminContactPass;

        const adminPaymentDefaultPass = adminOrder.payment_status === "unpaid" && adminOrder.payment_status_text === "待付款";
        log("后台订单详情显示默认付款状态", adminPaymentDefaultPass);
        ok = ok && adminPaymentDefaultPass;

        const initialNotifications = await adminFetch(adminSession.cookie, "/api/admin/notifications");
        const initialNotificationData = initialNotifications.data?.data || initialNotifications.data || {};
        const initialNotificationItems = initialNotificationData.items || [];
        const newOrderNotificationPass = initialNotifications.response.ok &&
          initialNotificationData.unhandled_count >= 1 &&
          initialNotificationItems.some((item) =>
            item.type === "new_order" && item.order_id === orderId && item.order_number === orderNumber,
          );
        log("后台通知显示未处理新订单", newOrderNotificationPass);
        ok = ok && newOrderNotificationPass;

        const dashboardBeforeArchive = await adminFetch(adminSession.cookie, "/api/admin/dashboard");
        const dashboardBeforeArchiveData = dashboardBeforeArchive.data?.data || dashboardBeforeArchive.data || {};
        const archiveOrder = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}/archive`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        const archiveDetail = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`);
        const archivedOrder = archiveDetail.data?.order || archiveDetail.data?.data?.order || {};
        const archivedEvents = Array.isArray(archiveDetail.data?.timeline)
          ? archiveDetail.data.timeline
          : (Array.isArray(archiveDetail.data?.data?.timeline) ? archiveDetail.data.data.timeline : []);
        const archivedActiveList = await adminFetch(adminSession.cookie, `/api/admin/orders?q=${encodeURIComponent(orderNumber || "")}`);
        const archivedActiveData = Array.isArray(archivedActiveList.data?.data)
          ? archivedActiveList.data.data
          : (Array.isArray(archivedActiveList.data) ? archivedActiveList.data : []);
        const archivedOnlyList = await adminFetch(adminSession.cookie, `/api/admin/orders?archived=1&q=${encodeURIComponent(orderNumber || "")}`);
        const archivedOnlyData = Array.isArray(archivedOnlyList.data?.data)
          ? archivedOnlyList.data.data
          : (Array.isArray(archivedOnlyList.data) ? archivedOnlyList.data : []);
        const notificationsAfterArchive = await adminFetch(adminSession.cookie, "/api/admin/notifications");
        const notificationsAfterArchiveData = notificationsAfterArchive.data?.data || notificationsAfterArchive.data || {};
        const dashboardAfterArchive = await adminFetch(adminSession.cookie, "/api/admin/dashboard");
        const dashboardAfterArchiveData = dashboardAfterArchive.data?.data || dashboardAfterArchive.data || {};
        const archivePass = archiveOrder.response.ok &&
          archiveOrder.data?.data?.archived === true &&
          archivedOrder.archived === true &&
          Boolean(archivedOrder.archived_at) &&
          archivedEvents.some((item) => item.event_type === "order_archived" && item.visibility === "internal") &&
          !archivedActiveData.some((item) => item.order_number === orderNumber) &&
          archivedOnlyData.some((item) => item.order_number === orderNumber && item.archived === true) &&
          !(notificationsAfterArchiveData.items || []).some((item) => item.order_id === orderId) &&
          Number(dashboardAfterArchiveData.today_new || 0) === Math.max(0, Number(dashboardBeforeArchiveData.today_new || 0) - 1) &&
          Number(dashboardAfterArchiveData.pending || 0) === Math.max(0, Number(dashboardBeforeArchiveData.pending || 0) - 1);
        log("归档订单保留数据但退出日常列表、通知和统计", archivePass);
        ok = ok && archivePass;

        const restoreOrder = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}/unarchive`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        const restoredDetail = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`);
        const restoredOrder = restoredDetail.data?.order || restoredDetail.data?.data?.order || {};
        const restoredEvents = Array.isArray(restoredDetail.data?.timeline)
          ? restoredDetail.data.timeline
          : (Array.isArray(restoredDetail.data?.data?.timeline) ? restoredDetail.data.data.timeline : []);
        const restoredActiveList = await adminFetch(adminSession.cookie, `/api/admin/orders?q=${encodeURIComponent(orderNumber || "")}`);
        const restoredActiveData = Array.isArray(restoredActiveList.data?.data)
          ? restoredActiveList.data.data
          : (Array.isArray(restoredActiveList.data) ? restoredActiveList.data : []);
        const restoredOnlyList = await adminFetch(adminSession.cookie, `/api/admin/orders?archived=1&q=${encodeURIComponent(orderNumber || "")}`);
        const restoredOnlyData = Array.isArray(restoredOnlyList.data?.data)
          ? restoredOnlyList.data.data
          : (Array.isArray(restoredOnlyList.data) ? restoredOnlyList.data : []);
        const restoreNotifications = await adminFetch(adminSession.cookie, "/api/admin/notifications");
        const restoreNotificationData = restoreNotifications.data?.data || restoreNotifications.data || {};
        const restorePass = restoreOrder.response.ok &&
          restoreOrder.data?.data?.archived === false &&
          restoredOrder.archived === false &&
          restoredOrder.archived_at === null &&
          restoredEvents.some((item) => item.event_type === "order_unarchived" && item.visibility === "internal") &&
          restoredActiveData.some((item) => item.order_number === orderNumber && item.archived === false) &&
          !restoredOnlyData.some((item) => item.order_number === orderNumber) &&
          (restoreNotificationData.items || []).some((item) => item.type === "new_order" && item.order_id === orderId);
        log("恢复归档订单重新进入日常列表和通知", restorePass);
        ok = ok && restorePass;

        const beforeCount = restoredEvents.length;
        const body = {
          status: adminOrder.status,
          customer_message: adminOrder.customer_message || "",
          internal_notes: adminOrder.internal_notes || "",
          automation_status: adminOrder.automation_status || "",
          current_step: adminOrder.current_step || "",
          needs_human: adminOrder.needs_human ? true : false,
          error_code: adminOrder.error_code || "",
          last_error: adminOrder.last_error || "",
        };
        const repeatSave = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        const repeatSavePass = repeatSave.response.ok && repeatSave.data?.ok;
        log("管理员重复保存不新增事件", repeatSavePass, repeatSavePass ? "ok" : JSON.stringify(repeatSave.text));
        ok = ok && repeatSavePass;

        const afterDetail = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`);
        const afterCount = Array.isArray(afterDetail.data?.timeline) ? afterDetail.data.timeline.length : beforeCount;
        const dedupPass = afterCount === beforeCount;
        log("重复保存不会新增日志", dedupPass, dedupPass ? "" : `before=${beforeCount} after=${afterCount}`);
        ok = ok && dedupPass;

        const marker = `${testMarker}_internal`;
        const internalMarkPass = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`, {
          method: "PATCH",
          body: JSON.stringify({ internal_notes: marker }),
        });
        if (internalMarkPass.response.ok) {
          const visibleAfterMark = await jsonFetch(
            `/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=${encodeURIComponent(lookupCode || "")}`,
          );
          const containsMarker = (visibleAfterMark.data?.data?.timeline || []).some((item) => item.step.includes(marker));
          const internalHiddenPass = visibleAfterMark.response.ok && !containsMarker;
          log("内部日志不会出现在客户查询页", internalHiddenPass, internalHiddenPass ? "" : "发现内部标记");
          ok = ok && internalHiddenPass;
        } else {
          log("内部日志不会出现在客户查询页", false, "无法写入内部备注");
          ok = false;
        }

        const orderQueryPageTextPass = orderPage.text.includes("处理备注") &&
          (orderPage.text.includes("最近更新时间") || orderPage.text.includes("最近更新"));
        log("用户查询页显示处理备注和最近更新时间", orderQueryPageTextPass);
        ok = ok && orderQueryPageTextPass;

        const orderQueryPaymentTextPass = orderPage.text.includes("付款状态") && orderPage.text.includes("付款方式");
        log("用户查询页显示付款状态和付款方式字段", orderQueryPaymentTextPass);
        ok = ok && orderQueryPaymentTextPass;

        const orderQueryPaymentActionPass = orderPage.text.includes("付款方式暂未开放") &&
          orderPage.text.includes("/api/orders/payment-submitted");
        log("用户查询页未配置二维码时显示付款方式暂未开放", orderQueryPaymentActionPass);
        ok = ok && orderQueryPaymentActionPass;

        const invalidPayment = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`, {
          method: "PATCH",
          body: JSON.stringify({ payment_status: "unknown_payment" }),
        });
        const invalidPaymentPass = invalidPayment.response.status === 400;
        log("后台拒绝非法付款状态", invalidPaymentPass, `status=${invalidPayment.response.status}`);
        ok = ok && invalidPaymentPass;

        const csrfAttempt = await jsonFetch(
          `/api/admin/orders/${orderId}`,
          {
            method: "PATCH",
            headers: { Origin: "https://evil.example" },
            body: JSON.stringify({ status: "completed" }),
          },
          { Cookie: adminSession.cookie },
        );
        const csrfPass = csrfAttempt.response.status === 403;
        log("后台写接口拒绝跨站 Origin", csrfPass, `status=${csrfAttempt.response.status}`);
        ok = ok && csrfPass;

        const sameOriginAdminWrite = await jsonFetch(
          `/api/admin/orders/${orderId}`,
          {
            method: "PATCH",
            headers: { Origin: base },
            body: JSON.stringify({ status: "pending" }),
          },
          { Cookie: adminSession.cookie },
        );
        const sameOriginAdminWritePass = sameOriginAdminWrite.response.ok;
        log("后台同源 Origin 写操作不受影响", sameOriginAdminWritePass, `status=${sameOriginAdminWrite.response.status}`);
        ok = ok && sameOriginAdminWritePass;

        const userPaymentSubmit = await jsonFetch("/api/orders/payment-submitted", {
          method: "POST",
          body: JSON.stringify({ order_number: orderNumber, lookup_code: lookupCode, payment_provider: "wechat" }),
        });
        const paymentPendingQuery = await jsonFetch(
          `/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=${encodeURIComponent(lookupCode || "")}`,
        );
        const paymentPendingPass = userPaymentSubmit.response.ok &&
          paymentPendingQuery.response.ok &&
          paymentPendingQuery.data?.data?.payment_status === "pending_confirmation" &&
          paymentPendingQuery.data?.data?.payment_status_text === "待确认" &&
          paymentPendingQuery.data?.data?.payment_provider === "wechat" &&
          paymentPendingQuery.data?.data?.payment_provider_text === "微信支付" &&
          paymentPendingQuery.data?.data?.updated_at &&
          (paymentPendingQuery.data?.data?.timeline || []).some((item) =>
            item.step.includes("付款状态更新：待付款 → 待确认") && item.step.includes("付款方式：微信支付"),
          );
        log("用户点击我已付款后保存微信支付、进入待确认并记录事件", paymentPendingPass);
        ok = ok && paymentPendingPass;

        if (otherCreatePass) {
          const crossOrderPayment = await jsonFetch("/api/orders/payment-submitted", {
            method: "POST",
            body: JSON.stringify({ order_number: otherOrderNumber, lookup_code: lookupCode, payment_provider: "alipay" }),
          });
          const otherOrderQuery = await jsonFetch(
            `/api/orders/lookup?order_number=${encodeURIComponent(otherOrderNumber || "")}&lookup_code=${encodeURIComponent(otherLookupCode || "")}`,
          );
          const crossOrderPaymentPass = crossOrderPayment.response.status === 404 &&
            otherOrderQuery.response.ok &&
            otherOrderQuery.data?.data?.payment_status === "unpaid" &&
            otherOrderQuery.data?.data?.payment_provider === null;
          log("我已付款接口不能操作其他订单", crossOrderPaymentPass, `status=${crossOrderPayment.response.status}`);
          ok = ok && crossOrderPaymentPass;
        }

        const paymentPendingAdminList = await adminFetch(adminSession.cookie, `/api/admin/orders?q=${encodeURIComponent(orderNumber || "")}`);
        const paymentPendingListData = Array.isArray(paymentPendingAdminList.data?.data)
          ? paymentPendingAdminList.data.data
          : (Array.isArray(paymentPendingAdminList.data) ? paymentPendingAdminList.data : []);
        const paymentPendingAdminDetail = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`);
        const paymentPendingAdminOrder = paymentPendingAdminDetail.data?.order || paymentPendingAdminDetail.data?.data?.order || {};
        const paymentPendingAdminPass = paymentPendingAdminList.response.ok &&
          paymentPendingAdminDetail.response.ok &&
          paymentPendingListData[0]?.payment_provider === "wechat" &&
          paymentPendingListData[0]?.payment_provider_text === "微信支付" &&
          paymentPendingAdminOrder.payment_provider === "wechat" &&
          paymentPendingAdminOrder.payment_provider_text === "微信支付";
        log("后台订单列表和详情显示微信支付", paymentPendingAdminPass);
        ok = ok && paymentPendingAdminPass;

        const paymentPendingNotifications = await adminFetch(adminSession.cookie, "/api/admin/notifications");
        const paymentPendingNotificationData = paymentPendingNotifications.data?.data || paymentPendingNotifications.data || {};
        const paymentPendingNotificationItems = paymentPendingNotificationData.items || [];
        const paymentPendingNotificationPass = paymentPendingNotifications.response.ok &&
          paymentPendingNotificationItems.some((item) => item.type === "new_order" && item.order_id === orderId) &&
          paymentPendingNotificationItems.some((item) =>
            item.type === "payment_pending" &&
            item.order_id === orderId &&
            item.title === "用户已提交付款，待确认" &&
            item.message.includes("微信支付"),
          );
        log("用户已提交付款后后台通知显示待确认付款", paymentPendingNotificationPass);
        ok = ok && paymentPendingNotificationPass;

        const dashboardAfterPaymentPending = await adminFetch(adminSession.cookie, "/api/admin/dashboard");
        const dashboardData = dashboardAfterPaymentPending.data?.data || dashboardAfterPaymentPending.data || {};
        const pendingPaymentFilter = await adminFetch(
          adminSession.cookie,
          `/api/admin/orders?payment_status=pending_confirmation&q=${encodeURIComponent(orderNumber || "")}`,
        );
        const pendingPaymentFilterData = Array.isArray(pendingPaymentFilter.data?.data)
          ? pendingPaymentFilter.data.data
          : (Array.isArray(pendingPaymentFilter.data) ? pendingPaymentFilter.data : []);
        const opsDashboardPass = dashboardAfterPaymentPending.response.ok &&
          Number(dashboardData.today_new || 0) >= 1 &&
          Number(dashboardData.pending || 0) >= 1 &&
          Number(dashboardData.payment_pending || 0) >= 1 &&
          typeof dashboardData.today_paid_amount === "number" &&
          pendingPaymentFilter.response.ok &&
          pendingPaymentFilterData.some((item) => item.order_number === orderNumber && item.payment_status === "pending_confirmation");
        log("后台运营首页统计和待确认付款筛选可用", opsDashboardPass);
        ok = ok && opsDashboardPass;

        const userPaymentRepeat = await jsonFetch("/api/orders/payment-submitted", {
          method: "POST",
          body: JSON.stringify({ order_number: orderNumber, lookup_code: lookupCode, payment_provider: "alipay" }),
        });
        const repeatQuery = await jsonFetch(
          `/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=${encodeURIComponent(lookupCode || "")}`,
        );
        const userPaymentRepeatPass = userPaymentRepeat.response.status === 409;
        const providerLockedPass = repeatQuery.response.ok &&
          repeatQuery.data?.data?.payment_provider === "wechat" &&
          repeatQuery.data?.data?.payment_provider_text === "微信支付";
        log("待确认后用户不可重复提交付款确认", userPaymentRepeatPass, `status=${userPaymentRepeat.response.status}`);
        log("待确认后用户不可再修改付款方式", providerLockedPass);
        ok = ok && userPaymentRepeatPass;
        ok = ok && providerLockedPass;

        const paymentPaidSave = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`, {
          method: "PATCH",
          body: JSON.stringify({ payment_status: "paid" }),
        });
        const paymentPaidQuery = await jsonFetch(
          `/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=${encodeURIComponent(lookupCode || "")}`,
        );
        const paymentPaidPass = paymentPaidSave.response.ok &&
          paymentPaidQuery.response.ok &&
          paymentPaidQuery.data?.data?.payment_status === "paid" &&
          paymentPaidQuery.data?.data?.payment_status_text === "已付款" &&
          paymentPaidQuery.data?.data?.payment_provider === "wechat" &&
          paymentPaidQuery.data?.data?.payment_provider_text === "微信支付" &&
          (paymentPaidQuery.data?.data?.timeline || []).some((item) => item.step.includes("付款状态更新：待确认 → 已付款"));
        log("后台付款状态已付款同步到客户查询和事件日志", paymentPaidPass);
        ok = ok && paymentPaidPass;

        const todayPaidFilter = await adminFetch(
          adminSession.cookie,
          `/api/admin/orders?quick=today_paid&q=${encodeURIComponent(orderNumber || "")}`,
        );
        const todayPaidFilterData = Array.isArray(todayPaidFilter.data?.data)
          ? todayPaidFilter.data.data
          : (Array.isArray(todayPaidFilter.data) ? todayPaidFilter.data : []);
        const todayPaidFilterPass = todayPaidFilter.response.ok &&
          todayPaidFilterData.some((item) => item.order_number === orderNumber && item.payment_status === "paid" && item.amount === 29.9);
        log("后台今日已付款快捷筛选可用", todayPaidFilterPass);
        ok = ok && todayPaidFilterPass;

        const paymentPaidNotifications = await adminFetch(adminSession.cookie, "/api/admin/notifications");
        const paymentPaidNotificationData = paymentPaidNotifications.data?.data || paymentPaidNotifications.data || {};
        const paymentPaidNotificationItems = paymentPaidNotificationData.items || [];
        const paymentPaidNotificationPass = paymentPaidNotifications.response.ok &&
          paymentPaidNotificationItems.some((item) => item.type === "new_order" && item.order_id === orderId) &&
          !paymentPaidNotificationItems.some((item) => item.type === "payment_pending" && item.order_id === orderId);
        log("付款确认后待确认付款通知自动消失", paymentPaidNotificationPass);
        ok = ok && paymentPaidNotificationPass;

        const paymentRefundedSave = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`, {
          method: "PATCH",
          body: JSON.stringify({ payment_status: "refunded" }),
        });
        const paymentRefundedQuery = await jsonFetch(
          `/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=${encodeURIComponent(lookupCode || "")}`,
        );
        const paymentRefundedPass = paymentRefundedSave.response.ok &&
          paymentRefundedQuery.response.ok &&
          paymentRefundedQuery.data?.data?.payment_status === "refunded" &&
          paymentRefundedQuery.data?.data?.payment_status_text === "已退款" &&
          (paymentRefundedQuery.data?.data?.timeline || []).some((item) => item.step.includes("付款状态更新：已付款 → 已退款"));
        log("后台付款状态已退款同步到客户查询和事件日志", paymentRefundedPass);
        ok = ok && paymentRefundedPass;

        const processingNote = `${testMarker}_processing_note`;
        const processingSave = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`, {
          method: "PATCH",
          body: JSON.stringify({
            status: "in_progress",
            customer_message: processingNote,
            internal_notes: adminOrder.internal_notes || "",
            automation_status: adminOrder.automation_status || "",
            current_step: "处理中",
            needs_human: false,
          }),
        });
        const processingQuery = await jsonFetch(
          `/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=${encodeURIComponent(lookupCode || "")}`,
        );
        const processingPass = processingSave.response.ok &&
          processingQuery.response.ok &&
          processingQuery.data?.data?.status === "in_progress" &&
          processingQuery.data?.data?.status_text === "处理中" &&
          processingQuery.data?.data?.processing_note === processingNote &&
          processingQuery.data?.data?.updated_at &&
          (processingQuery.data?.data?.timeline || []).some((item) => item.step.includes(processingNote));
        log("后台处理后用户查询同步处理中和处理备注", processingPass);
        ok = ok && processingPass;

        const exceptionNote = `${testMarker}_exception_note`;
        const exceptionSave = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`, {
          method: "PATCH",
          body: JSON.stringify({
            status: "needs_human",
            customer_message: exceptionNote,
            internal_notes: adminOrder.internal_notes || "",
            automation_status: "",
            current_step: "异常",
            needs_human: true,
          }),
        });
        const exceptionQuery = await jsonFetch(
          `/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=${encodeURIComponent(lookupCode || "")}`,
        );
        const exceptionPass = exceptionSave.response.ok &&
          exceptionQuery.response.ok &&
          exceptionQuery.data?.data?.status === "needs_human" &&
          exceptionQuery.data?.data?.status_text === "异常" &&
          exceptionQuery.data?.data?.processing_note === exceptionNote &&
          (exceptionQuery.data?.data?.timeline || []).some((item) => item.step.includes(exceptionNote));
        log("后台异常状态同步到用户查询页", exceptionPass);
        ok = ok && exceptionPass;

        const completedNote = `${testMarker}_completed_note`;
        const completedSave = await adminFetch(adminSession.cookie, `/api/admin/orders/${orderId}`, {
          method: "PATCH",
          body: JSON.stringify({
            status: "completed",
            customer_message: completedNote,
            internal_notes: adminOrder.internal_notes || "",
            automation_status: "",
            current_step: "处理完成",
            needs_human: false,
          }),
        });
        const completedQuery = await jsonFetch(
          `/api/orders/lookup?order_number=${encodeURIComponent(orderNumber || "")}&lookup_code=${encodeURIComponent(lookupCode || "")}`,
        );
        const completedPass = completedSave.response.ok &&
          completedQuery.response.ok &&
          completedQuery.data?.data?.status === "completed" &&
          completedQuery.data?.data?.status_text === "已完成" &&
          completedQuery.data?.data?.processing_note === completedNote &&
          (completedQuery.data?.data?.timeline || []).some((item) => item.step.includes(completedNote));
        log("后台完成状态同步到用户查询页", completedPass);
        ok = ok && completedPass;

        const completedNotifications = await adminFetch(adminSession.cookie, "/api/admin/notifications");
        const completedNotificationData = completedNotifications.data?.data || completedNotifications.data || {};
        const completedNotificationItems = completedNotificationData.items || [];
        const completedNotificationPass = completedNotifications.response.ok &&
          !completedNotificationItems.some((item) => item.order_id === orderId);
        log("订单完成后新订单通知自动消失", completedNotificationPass);
        ok = ok && completedNotificationPass;
      }
    }
  } else {
    log("管理员重复保存去重与内部日志隔离测试", true, adminSession.reason || "跳过：未配置管理员会话");
  }

  if (!ok) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});


