import { AutomationClient } from "./client.mjs";

const scenario = process.argv[2] || "success";
if ((process.env.AUTOMATION_DRY_RUN || "true") === "false") {
  throw new Error("Mock Executor 只允许在 AUTOMATION_DRY_RUN=true 时运行");
}

const client = new AutomationClient();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const claimed = await client.claim();
const job = claimed?.job;
if (!job) {
  console.log("当前无待执行任务");
  process.exit(0);
}

console.log(`已领取任务 ${job.id}（${job.order_number}）`);
await client.progress(job.id, {
  current_step: "正在检查订单资料",
  customer_message: "正在检查订单资料。",
  internal_message: "Mock Executor 开始检查非敏感订单上下文。",
});
await sleep(1000);
await client.progress(job.id, {
  current_step: "正在准备任务",
  customer_message: "正在准备处理任务。",
});

if (scenario === "waiting-customer") {
  await client.waitingCustomer(job.id, {
    current_step: "等待客户操作",
    customer_message: "请完成客户本人需要进行的安全操作后继续。",
  });
} else if (scenario === "needs-human") {
  await client.needsHuman(job.id, "Mock Executor 无法安全判断当前页面。");
} else if (scenario === "retry") {
  await client.fail(job.id, {
    error_code: "NETWORK_TEMPORARY",
    reason: "Mock Executor 模拟临时网络错误。",
  });
} else if (scenario === "crash") {
  console.log("模拟执行器中途退出，保留租约等待超时恢复。");
} else {
  await client.complete(job.id, JSON.stringify({ dry_run: true, scenario: "success" }));
  console.log("任务已完成（Dry Run）");
}
