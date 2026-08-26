const base = process.env.BASE_URL || "http://127.0.0.1:8787";
const token = process.env.AUTOMATION_API_TOKEN || "auto_token";
const adminSecret = process.env.ADMIN_LOGIN_SECRET || "dev_pass";
const adminSessionSecret = process.env.ADMIN_SESSION_SECRET || "dev_secret";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(path, init = {}, extraHeaders = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(init.headers || {}),
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    },
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  return { response, data, text };
}

async function automation(path, body = {}) {
  return request(path, { method: "POST", body: JSON.stringify(body) }, { Authorization: `Bearer ${token}` });
}

async function createOrder(marker, serviceType = "问题诊断") {
  const payload = {
    service_type: serviceType,
    device_type: "iPhone",
    target_region: "美国",
    first_name: "Alex",
    last_name: "Morgan",
    issue_type: "集成测试",
    error_message: `automation integration ${marker}`,
    description: `automation integration ${marker}`,
    phone: "+86 13800000002",
    email: `automation-${marker}@example.com`,
  };
  const result = await request("/api/orders", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  assert(result.response.ok && result.data?.ok, `创建测试订单失败：${result.text}`);
  return { ...result.data.data, phone: payload.phone, email: payload.email, first_name: payload.first_name, last_name: payload.last_name };
}

async function adminLogin() {
  const login = await request("/api/admin/login", {
    method: "POST",
    body: JSON.stringify({ password: adminSecret }),
  });
  assert(login.response.ok && login.data?.ok, `管理员登录失败：${login.text}`);
  const cookie = login.response.headers.get("set-cookie") || "";
  assert(cookie, "管理员登录没有返回会话 Cookie");
  return cookie.split(";")[0];
}

async function admin(cookie, path, init = {}) {
  return request(path, init, { Cookie: cookie });
}

async function wait(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const adminCookie = await adminLogin();
  const primary = await createOrder(`primary-${Date.now()}`);
  const controlOrder = await createOrder(`control-${Date.now()}`);

  const testPath = `/api/admin/orders/${controlOrder.id}/automation-test`;
  const initialDetail = await admin(adminCookie, `/api/admin/orders/${controlOrder.id}`);
  assert(initialDetail.data?.data?.order?.automation_test === 0, "普通订单默认 automation_test 应为 0");
  assert(initialDetail.data?.data?.automation?.executor_mode === "production", "普通订单默认 executor_mode 应为 production");

  const nonAdminChange = await request(testPath, {
    method: "POST",
    body: JSON.stringify({ automation_test: true, executor_mode: "test" }),
  });
  assert(nonAdminChange.response.status === 401, "非管理员不能修改 automation_test");

  const enabled = await admin(adminCookie, testPath, {
    method: "POST",
    body: JSON.stringify({ automation_test: true, executor_mode: "test" }),
  });
  assert(enabled.response.ok && enabled.data?.data?.automation_test === true, "管理员设置 automation_test=true 失败");
  assert(enabled.data?.data?.executor_mode === "test", "启用测试订单后 executor_mode 应为 test");
  const enabledDetail = await admin(adminCookie, `/api/admin/orders/${controlOrder.id}`);
  assert(enabledDetail.data?.data?.order?.automation_test === 1, "设置 true 后数据库订单字段应为 1");
  assert(enabledDetail.data?.data?.automation?.executor_mode === "test", "GET 详情应返回 executor_mode=test");
  const adminPage = await request("/admin", {}, { Cookie: adminCookie });
  assert(adminPage.response.ok && adminPage.text.includes("automation-test-toggle") && adminPage.text.includes("order.automation_test"), "管理员页面缺少测试订单持久化控件");

  const disabled = await admin(adminCookie, testPath, {
    method: "POST",
    body: JSON.stringify({ automation_test: false, executor_mode: "production" }),
  });
  assert(disabled.response.ok && disabled.data?.data?.automation_test === false, "管理员设置 automation_test=false 失败");
  assert(disabled.data?.data?.executor_mode === "production", "关闭测试订单后 executor_mode 应为 production");
  const disabledDetail = await admin(adminCookie, `/api/admin/orders/${controlOrder.id}`);
  assert(disabledDetail.data?.data?.order?.automation_test === 0, "设置 false 后数据库订单字段应为 0");
  assert(disabledDetail.data?.data?.automation?.executor_mode === "production", "关闭后 GET 详情应返回 executor_mode=production");

  const noJobOrder = await createOrder(`no-job-${Date.now()}`, "海外账户注册协助");
  const noJobBefore = await admin(adminCookie, `/api/admin/orders/${noJobOrder.id}`);
  assert(noJobBefore.data?.data?.order?.automation_test === 0, "无 job 普通订单默认 automation_test 应为 0");
  assert(noJobBefore.data?.data?.automation === null, "无 job 普通订单不应有 automation job");
  const noJobPath = `/api/admin/orders/${noJobOrder.id}/automation-test`;
  const noJobEnabled = await admin(adminCookie, noJobPath, {
    method: "POST",
    body: JSON.stringify({ automation_test: true, executor_mode: "test" }),
  });
  assert(noJobEnabled.response.ok && noJobEnabled.data?.data?.automation_test === true, "无 job 订单设置测试标记失败");
  assert(noJobEnabled.data?.data?.executor_mode === "test", "新建测试任务 executor_mode 应为 test");
  assert(noJobEnabled.data?.data?.job_id, "新建测试任务应返回 job_id");
  const noJobAfter = await admin(adminCookie, `/api/admin/orders/${noJobOrder.id}`);
  assert(noJobAfter.data?.data?.order?.automation_test === 1, "无 job 订单保存后 automation_test 应为 1");
  assert(noJobAfter.data?.data?.automation?.status === "queued", "新建测试任务应为 queued");
  assert(noJobAfter.data?.data?.automation?.executor_mode === "test", "新建任务应为 test 模式");
  const noJobRepeat = await admin(adminCookie, noJobPath, {
    method: "POST",
    body: JSON.stringify({ automation_test: true, executor_mode: "test" }),
  });
  assert(noJobRepeat.response.ok && noJobRepeat.data?.data?.job_id === noJobEnabled.data.data.job_id, "重复保存应复用同一个测试 job");
  const listedJobs = await request("/api/automation/jobs", {}, { Authorization: `Bearer ${token}` });
  const matchingTestJobs = (listedJobs.data?.data || []).filter((item) => item.order_id === noJobOrder.id && item.executor_mode === "test");
  assert(matchingTestJobs.length === 1, `同一订单只能有一个测试 job，实际 ${matchingTestJobs.length}`);
  const productionClaim = await automation("/api/automation/jobs/claim", { runner_id: "production-guard", order_id: noJobOrder.id, executor_mode: "production" });
  assert(productionClaim.response.ok && !productionClaim.data?.data?.job, "Production Executor 不得 Claim 测试 job");
  const testClaim = await automation("/api/automation/jobs/claim", { runner_id: "test-guard", order_id: noJobOrder.id, executor_mode: "test" });
  assert(testClaim.response.ok && testClaim.data?.data?.job?.id === noJobEnabled.data.data.job_id, "Test Executor 应能 Claim 测试 job");
  const runningDisable = await admin(adminCookie, noJobPath, {
    method: "POST",
    body: JSON.stringify({ automation_test: false, executor_mode: "production" }),
  });
  assert(runningDisable.response.status === 409, "运行中的测试 job 不得静默切回普通订单");
  const noJobPublic = await request(`/api/orders/lookup?order_number=${encodeURIComponent(noJobOrder.order_number)}&lookup_code=${encodeURIComponent(noJobOrder.lookup_code)}`);
  assert(noJobPublic.response.ok, "无 job 测试订单客户查询应可用");
  assert(!Object.prototype.hasOwnProperty.call(noJobPublic.data?.data || {}, "automation_test"), "客户查询不应暴露 automation_test");
  assert(!Object.prototype.hasOwnProperty.call(noJobPublic.data?.data || {}, "executor_mode"), "客户查询不应暴露 executor_mode");

  const appleOrder = await createOrder(`apple-task-${Date.now()}`, "海外账户注册协助");
  const appleBefore = await admin(adminCookie, `/api/admin/orders/${appleOrder.id}`);
  assert(appleBefore.data?.data?.automation === null, "Apple 注册协助订单默认不应自动创建任务");
  const appleNonAdminStart = await request(`/api/admin/orders/${appleOrder.id}/apple-task/start`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  assert(appleNonAdminStart.response.status === 401, "非管理员不能开始 Apple Task");
  const appleStarted = await admin(adminCookie, `/api/admin/orders/${appleOrder.id}`, {
    method: "PATCH",
    body: JSON.stringify({ payment_status: "paid" }),
  });
  assert(appleStarted.response.ok && appleStarted.data?.data?.apple_task?.created === true, `确认付款后 Apple Task 创建失败：${appleStarted.text}`);
  assert(appleStarted.data?.data?.payment_status === "paid", "确认付款后付款状态应为 paid");
  assert(appleStarted.data?.data?.status === "in_progress", "确认付款后订单应自动进入处理中");
  const paidLookup = await request(`/api/orders/lookup?order_number=${encodeURIComponent(appleOrder.order_number)}&lookup_code=${encodeURIComponent(appleOrder.lookup_code)}`);
  assert(paidLookup.response.ok, "确认付款后客户查询应可用");
  assert(
    paidLookup.data?.data?.customer_feedback?.title === "付款已确认，正在为您处理",
    "确认付款后客户查询应显示友好的处理中反馈",
  );
  assert(
    !/needs_human|executor|executor_mode|locked_by/i.test(JSON.stringify(paidLookup.data?.data?.customer_feedback || {})),
    "确认付款后的客户反馈不得暴露内部自动化字段",
  );
  const appleJobId = appleStarted.data.data.apple_task.job.id;
  assert(appleStarted.data.data.apple_task.job.task_type === "apple_account_registration", "Apple Task 类型应为 apple_account_registration");
  assert(appleStarted.data.data.apple_task.job.executor_mode === "test", "Apple Task 必须是 test executor_mode");
  assert(appleStarted.data.data.apple_task.job.status === "queued", "Apple Task 初始状态应为 queued");
  assert(!Object.prototype.hasOwnProperty.call(appleStarted.data.data.apple_task.job, "verification_token"), "API 不应直接暴露 verification_token 字段");
  const appleRepeat = await admin(adminCookie, `/api/admin/orders/${appleOrder.id}`, {
    method: "PATCH",
    body: JSON.stringify({ payment_status: "paid" }),
  });
  assert(appleRepeat.response.ok && appleRepeat.data?.data?.apple_task?.job?.id === appleJobId && appleRepeat.data?.data?.apple_task?.created === false, "重复确认付款不得重复创建 Apple Task");
  const appleDetailStarted = await admin(adminCookie, `/api/admin/orders/${appleOrder.id}`);
  assert(appleDetailStarted.data?.data?.automation?.id === appleJobId, "后台详情应显示 Apple Task");
  assert(appleDetailStarted.data?.data?.automation?.task_type === "apple_account_registration", "后台详情应显示 Apple Task 类型");
  assert(appleDetailStarted.data?.data?.order?.automation_test === 1, "Apple Task 订单应标记为测试任务");
  const appleProductionClaim = await automation("/api/automation/jobs/claim", { runner_id: "apple-production", order_id: appleOrder.id, executor_mode: "production" });
  assert(appleProductionClaim.response.ok && !appleProductionClaim.data?.data?.job, "Production Executor 不得 Claim Apple Test Task");
  const appleClaim = await automation("/api/automation/jobs/claim", { runner_id: "apple-test", order_id: appleOrder.id, executor_mode: "test" });
  assert(appleClaim.response.ok && appleClaim.data?.data?.job?.id === appleJobId, "Test Executor 应能 Claim Apple Task");
  assert(appleClaim.data.data.job.service_type === "海外账户注册协助", "Claim 结果应携带订单服务类型供 Executor 选择 Apple flow");
  assert(appleClaim.data.data.job.first_name === "Alex", "Claim 结果应携带订单英文 First Name");
  assert(appleClaim.data.data.job.last_name === "Morgan", "Claim 结果应携带订单英文 Last Name");
  assert(appleClaim.data.data.job.email === appleOrder.email, "Claim 结果应携带订单邮箱");
  assert(appleClaim.data.data.job.phone === appleOrder.phone, "Claim 结果应携带订单手机号");
  const appleRunner = appleClaim.data.data.job.locked_by;
  const appleWaitingVerification = await automation(`/api/automation/jobs/${appleJobId}/waiting-customer`, {
    runner_id: appleRunner,
    current_step: "等待客户完成 Apple 验证",
    customer_message: "请完成 Apple 邮箱或短信验证。",
    internal_message: "Apple Task 集成测试：等待验证码。",
  });
  assert(appleWaitingVerification.response.ok && appleWaitingVerification.data?.data?.job?.status === "waiting_customer", "Apple Task 未进入等待验证状态");
  const waitingLookup = await request(`/api/orders/lookup?order_number=${encodeURIComponent(appleOrder.order_number)}&lookup_code=${encodeURIComponent(appleOrder.lookup_code)}`);
  assert(waitingLookup.response.ok, "等待验证时客户查询应可用");
  assert(
    waitingLookup.data?.data?.customer_feedback?.title === "需要您完成验证",
    "等待 Apple 验证时客户查询应显示验证提示",
  );
  assert(
    waitingLookup.data?.data?.customer_feedback?.action?.url?.startsWith("/verify/"),
    "等待 Apple 验证时客户查询应提供验证入口",
  );
  assert(
    !/needs_human|executor|executor_mode|locked_by|verification_token/i.test(JSON.stringify(waitingLookup.data?.data?.customer_feedback || {})),
    "等待验证时客户反馈不得暴露内部自动化字段或 token 字段名",
  );
  const verificationUrl = appleWaitingVerification.data.data.job.verification_url;
  assert(/^\/verify\//.test(verificationUrl || ""), "等待 Apple 验证时应生成 /verify/:token");
  assert(!Object.prototype.hasOwnProperty.call(appleWaitingVerification.data.data.job, "verification_token"), "等待验证响应不应暴露 verification_token 字段");
  const verifyPage = await request(verificationUrl);
  assert(verifyPage.response.ok && verifyPage.text.includes("客户验证中心"), "客户验证页面不可访问");
  const verifySubmit = await request(verificationUrl, {
    method: "POST",
    body: JSON.stringify({ verification_code: "123456" }),
  });
  assert(verifySubmit.response.ok && verifySubmit.text.includes("已收到验证信息"), "验证码提交后应恢复任务");
  const verifySubmitRepeat = await request(verificationUrl, {
    method: "POST",
    body: JSON.stringify({ verification_code: "123456" }),
  });
  assert(verifySubmitRepeat.response.ok && verifySubmitRepeat.text.includes("此前已收到"), "重复提交验证码应幂等");
  const appleAfterVerify = await admin(adminCookie, `/api/admin/orders/${appleOrder.id}`);
  assert(appleAfterVerify.data?.data?.automation?.status === "queued", "验证码提交后 Apple Task 应重新进入 queued");
  assert(appleAfterVerify.data?.data?.automation?.current_step === "邮箱/短信验证已提交", "验证码提交后任务步骤应同步");
  const verificationEvents = (appleAfterVerify.data?.data?.timeline || []).filter((item) => item.event_type === "customer_verification_submitted");
  assert(verificationEvents.length === 1, "重复验证码提交不得重复写事件");
  assert(!JSON.stringify(appleAfterVerify.data?.data || {}).includes("123456"), "后台详情不得保存或显示验证码");
  const appleVpnClaim = await automation("/api/automation/jobs/claim", { runner_id: "apple-vpn", order_id: appleOrder.id, executor_mode: "test" });
  assert(appleVpnClaim.data?.data?.job?.id === appleJobId, "验证码恢复后的 Apple Task 未能重新领取");
  const appleVpnWaiting = await automation(`/api/automation/jobs/${appleJobId}/waiting-customer`, {
    runner_id: appleVpnClaim.data.data.job.locked_by,
    current_step: "等待目标地区 VPN 确认",
    customer_message: "目标地区已选择，等待确认网络环境。",
    internal_message: "Apple Task 集成测试：等待 VPN 确认。",
  });
  assert(appleVpnWaiting.response.ok && appleVpnWaiting.data?.data?.job?.status === "waiting_customer", "Apple Task 未进入等待 VPN 状态");
  const appleVpnReady = await admin(adminCookie, `/api/admin/automation/jobs/${appleJobId}/vpn-ready`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  assert(appleVpnReady.response.ok && appleVpnReady.data?.data?.job?.status === "queued", "VPN 确认后 Apple Task 应重新入队");
  const appleCompleteClaim = await automation("/api/automation/jobs/claim", { runner_id: "apple-complete", order_id: appleOrder.id, executor_mode: "test" });
  assert(appleCompleteClaim.data?.data?.job?.id === appleJobId, "VPN 确认后的 Apple Task 未能重新领取");
  const appleComplete = await automation(`/api/automation/jobs/${appleJobId}/complete`, {
    runner_id: appleCompleteClaim.data.data.job.locked_by,
    result_json: JSON.stringify({ dry_run: true, flow: "apple-account-single" }),
  });
  assert(appleComplete.response.ok && appleComplete.data?.data?.job?.status === "completed", "Apple Task 完成失败");
  const appleCompletedDetail = await admin(adminCookie, `/api/admin/orders/${appleOrder.id}`);
  assert(appleCompletedDetail.data?.data?.order?.status === "completed", "Apple Task 完成后订单状态应同步 completed");
  const applePublic = await request(`/api/orders/lookup?order_number=${encodeURIComponent(appleOrder.order_number)}&lookup_code=${encodeURIComponent(appleOrder.lookup_code)}`);
  assert(applePublic.response.ok && applePublic.data?.data?.status === "completed", "Apple Task 完成后客户查询应同步 completed");
  assert(
    applePublic.data?.data?.customer_feedback?.title === "办理完成",
    "Apple Task 完成后客户查询应显示办理完成",
  );
  assert(applePublic.data?.data?.customer_feedback?.poll === false, "办理完成后客户查询应停止轮询提示");
  assert(!Object.prototype.hasOwnProperty.call(applePublic.data?.data || {}, "automation_test"), "客户查询不应暴露 Apple Task 测试字段");
  assert(!JSON.stringify(applePublic.data?.data || {}).includes("verification"), "客户查询不应暴露验证任务字段");

  const appleHumanOrder = await createOrder(`apple-human-${Date.now()}`, "海外账户注册协助");
  const appleHumanPaid = await admin(adminCookie, `/api/admin/orders/${appleHumanOrder.id}`, {
    method: "PATCH",
    body: JSON.stringify({ payment_status: "paid" }),
  });
  assert(appleHumanPaid.response.ok && appleHumanPaid.data?.data?.apple_task?.job?.id, "确认付款后应为异常分支测试创建 Apple Task");
  const appleHumanJobId = appleHumanPaid.data.data.apple_task.job.id;
  const appleHumanClaim = await automation("/api/automation/jobs/claim", { runner_id: "apple-human", order_id: appleHumanOrder.id, executor_mode: "test" });
  assert(appleHumanClaim.response.ok && appleHumanClaim.data?.data?.job?.id === appleHumanJobId, "异常分支 Apple Task 应可被 Test Executor 领取");
  const appleHuman = await automation(`/api/automation/jobs/${appleHumanJobId}/needs-human`, {
    runner_id: appleHumanClaim.data.data.job.locked_by,
    reason: "CAPTCHA_REQUIRED: integration",
  });
  assert(appleHuman.response.ok && appleHuman.data?.data?.job?.status === "needs_human", "Apple Task needs_human 分支失败");
  const appleHumanDetail = await admin(adminCookie, `/api/admin/orders/${appleHumanOrder.id}`);
  assert(appleHumanDetail.data?.data?.order?.status === "needs_human", "needs_human 后订单不应自动完成");
  assert(appleHumanDetail.data?.data?.order?.needs_human === 1, "needs_human 后订单应标记需要人工");
  assert(appleHumanDetail.data?.data?.automation?.status === "needs_human", "后台详情应显示任务 needs_human");
  assert(String(appleHumanDetail.data?.data?.automation?.last_error || "").includes("CAPTCHA_REQUIRED"), "后台详情应显示需要人工原因");
  const appleHumanPublic = await request(`/api/orders/lookup?order_number=${encodeURIComponent(appleHumanOrder.order_number)}&lookup_code=${encodeURIComponent(appleHumanOrder.lookup_code)}`);
  assert(
    appleHumanPublic.data?.data?.customer_feedback?.title === "需要人工处理",
    "needs_human 后客户查询应显示友好的人工处理提示",
  );
  assert(
    !/needs_human|executor|CAPTCHA_REQUIRED|locked_by/i.test(JSON.stringify(appleHumanPublic.data?.data?.customer_feedback || {})),
    "needs_human 后客户反馈不得暴露内部失败名或 Executor 信息",
  );
  assert(appleHumanPublic.response.ok && appleHumanPublic.data?.data?.status === "needs_human", "needs_human 后用户查询不应显示 completed");
  const claims = await Promise.all([
    automation("/api/automation/jobs/claim", { runner_id: "integration-a", order_id: primary.id }),
    automation("/api/automation/jobs/claim", { runner_id: "integration-b", order_id: primary.id }),
  ]);
  const claimed = claims.map((item) => item.data?.data?.job).filter(Boolean);
  assert(claimed.length === 1, `并发 Claim 应只有一个成功，实际 ${claimed.length}`);
  const firstJob = claimed[0];
  const runner = firstJob.locked_by;

  const wrongHeartbeat = await automation(`/api/automation/jobs/${firstJob.id}/heartbeat`, { runner_id: "other-runner" });
  assert(wrongHeartbeat.response.status === 409, "非持有者不应成功 heartbeat");
  const heartbeat = await automation(`/api/automation/jobs/${firstJob.id}/heartbeat`, { runner_id: runner });
  assert(heartbeat.response.ok && heartbeat.data?.ok, "持有者 heartbeat 失败");

  const progressInput = {
    runner_id: runner,
    current_step: "集成测试步骤",
    customer_message: "正在进行集成测试步骤。",
    internal_message: "集成测试内部步骤。",
  };
  const progress = await automation(`/api/automation/jobs/${firstJob.id}/progress`, progressInput);
  assert(progress.response.ok && progress.data?.ok, "Progress 失败");
  const beforeDuplicate = await admin(adminCookie, `/api/admin/orders/${primary.id}`);
  const duplicateProgress = await automation(`/api/automation/jobs/${firstJob.id}/progress`, progressInput);
  assert(duplicateProgress.response.ok, "重复 Progress 不应失败");
  const afterDuplicate = await admin(adminCookie, `/api/admin/orders/${primary.id}`);
  assert(
    (beforeDuplicate.data?.data?.timeline || []).length === (afterDuplicate.data?.data?.timeline || []).length,
    "重复 Progress 不应新增事件",
  );

  const waiting = await automation(`/api/automation/jobs/${firstJob.id}/waiting-customer`, {
    runner_id: runner,
    customer_message: "请完成客户本人操作后继续。",
  });
  assert(waiting.response.ok && waiting.data?.data?.job?.status === "waiting_customer", "waiting_customer 失败");
  const resumeOne = await automation(`/api/automation/jobs/${firstJob.id}/resume`);
  const resumeTwo = await automation(`/api/automation/jobs/${firstJob.id}/resume`);
  assert(resumeOne.response.ok && resumeTwo.response.ok, "Resume 应保持幂等");
  assert(resumeTwo.data?.data?.changed === false, "重复 Resume 不应再次改变任务");

  const resumedClaim = await automation("/api/automation/jobs/claim", { runner_id: "integration-resumed", order_id: primary.id });
  assert(resumedClaim.data?.data?.job?.id === firstJob.id, "恢复后的任务没有重新领取");
  const resumedRunner = resumedClaim.data.data.job.locked_by;
  const complete = await automation(`/api/automation/jobs/${firstJob.id}/complete`, { runner_id: resumedRunner });
  assert(complete.response.ok && complete.data?.data?.job?.status === "completed", "Complete 失败");
  const detailBeforeRepeat = await admin(adminCookie, `/api/admin/orders/${primary.id}`);
  const completeRepeat = await automation(`/api/automation/jobs/${firstJob.id}/complete`, { runner_id: resumedRunner });
  assert(completeRepeat.response.ok && completeRepeat.data?.data?.changed === false, "重复 Complete 不应重复处理");
  const detailAfterRepeat = await admin(adminCookie, `/api/admin/orders/${primary.id}`);
  assert(
    (detailBeforeRepeat.data?.data?.timeline || []).length === (detailAfterRepeat.data?.data?.timeline || []).length,
    "重复 Complete 不应新增完成事件",
  );
  const publicOrder = await request(`/api/orders/lookup?order_number=${encodeURIComponent(primary.order_number)}&lookup_code=${encodeURIComponent(primary.lookup_code)}`);
  assert(publicOrder.response.ok && publicOrder.data?.data?.status === "completed", "完成后订单状态未同步");
  assert(!JSON.stringify(publicOrder.data?.data).includes("集成测试内部步骤"), "客户查询泄露内部日志");
  assert(!Object.prototype.hasOwnProperty.call(publicOrder.data?.data || {}, "automation_test"), "客户查询不应暴露 automation_test");
  assert(!Object.prototype.hasOwnProperty.call(publicOrder.data?.data || {}, "executor_mode"), "客户查询不应暴露 executor_mode");

  const leaseOrder = await createOrder(`lease-${Date.now()}`);
  const leaseClaim = await automation("/api/automation/jobs/claim", { runner_id: "lease-a", lease_seconds: 1, order_id: leaseOrder.id });
  assert(leaseClaim.data?.data?.job?.order_id === leaseOrder.id, "Lease 测试任务没有领取");
  await wait(1200);
  const leaseReclaim = await automation("/api/automation/jobs/claim", { runner_id: "lease-b", order_id: leaseOrder.id });
  assert(leaseReclaim.data?.data?.job?.order_id === leaseOrder.id, "Lease 到期后不能重新领取");

  const retryOrder = await createOrder(`retry-${Date.now()}`);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const claim = await automation("/api/automation/jobs/claim", { runner_id: `retry-${attempt}`, order_id: retryOrder.id });
    assert(claim.data?.data?.job?.order_id === retryOrder.id, `第 ${attempt} 次 Retry 没有领取任务`);
    const retryJob = claim.data.data.job;
    const failed = await automation(`/api/automation/jobs/${retryOrder.id ? retryJob.id : 0}/fail`, {
      runner_id: retryJob.locked_by,
      error_code: "NETWORK_TEMPORARY",
      reason: `retry attempt ${attempt}`,
      retry_delay_seconds: 1,
    });
    assert(failed.response.ok, `第 ${attempt} 次 Retry 上报失败`);
    if (attempt < 3) await wait(1200);
    else assert(failed.data?.data?.job?.status === "failed", "达到最大尝试次数后应 failed");
  }

  const humanOrder = await createOrder(`human-${Date.now()}`);
  const humanClaim = await automation("/api/automation/jobs/claim", { runner_id: "human-runner", order_id: humanOrder.id });
  assert(humanClaim.data?.data?.job?.order_id === humanOrder.id, "Needs Human 测试任务没有领取");
  const human = await automation(`/api/automation/jobs/${humanClaim.data.data.job.id}/needs-human`, {
    runner_id: humanClaim.data.data.job.locked_by,
    reason: "集成测试人工接管。",
  });
  assert(human.response.ok && human.data?.data?.job?.status === "needs_human", "Needs Human 失败");

  console.log("PASS automation integration: claim concurrency");
  console.log("PASS automation integration: lease expiry and reclaim");
  console.log("PASS automation integration: heartbeat ownership");
  console.log("PASS automation integration: progress idempotency");
  console.log("PASS automation integration: waiting customer and resume idempotency");
  console.log("PASS automation integration: complete idempotency");
  console.log("PASS automation integration: retry backoff and max attempts");
  console.log("PASS automation integration: needs human and customer privacy");
}

main().catch((error) => {
  console.error(`FAIL automation integration: ${error.message}`);
  process.exitCode = 1;
});


