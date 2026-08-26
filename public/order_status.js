(function () {
  const escapeHtml = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]),
    );

  const statusLabel = {
    pending: "待处理",
    in_review: "审核中",
    in_progress: "处理中",
    waiting_customer: "等待客户操作",
    needs_human: "人工处理中",
    completed: "已完成",
    cancelled: "已取消",
  };

  const paymentStatusLabel = {
    unpaid: "待付款",
    pending_confirmation: "待确认",
    paid: "已付款",
    refunded: "已退款",
  };

  const paymentProviderLabel = {
    alipay: "支付宝",
    wechat: "微信支付",
  };

  function fallbackFeedback(data) {
    const paymentStatus = data.payment_status || "unpaid";
    if (data.status === "completed") {
      return { title: "办理完成", message: "您的订单已办理完成。", progress: "办理完成。", poll: false, poll_interval_ms: 5000 };
    }
    if (paymentStatus === "paid") {
      return { title: "付款已确认，正在为您处理", message: "工作人员已确认收款，办理流程正在推进。", progress: data.processing_note || data.progress || "正在为您处理。", poll: true, poll_interval_ms: 5000 };
    }
    if (paymentStatus === "pending_confirmation") {
      return { title: "付款待确认", message: "已收到您的付款提交，工作人员正在核对到账情况。", progress: "付款确认中，请勿重复提交。", poll: true, poll_interval_ms: 5000 };
    }
    return { title: "等待付款", message: "请完成付款后点击“我已付款”。", progress: "等待您完成付款。", poll: true, poll_interval_ms: 5000 };
  }

  function normalizeFeedback(data) {
    return data.customer_feedback || fallbackFeedback(data);
  }

  function renderCustomerFeedback(data) {
    const feedback = normalizeFeedback(data);
    const action = feedback.action?.url
      ? `<a class="btn secondary" href="${escapeHtml(feedback.action.url)}" target="_blank" rel="noreferrer">${escapeHtml(feedback.action.label || "打开入口")}</a>`
      : "";
    return `
      <div class="panel customer-progress-card" aria-live="polite">
        <span class="eyebrow">办理进度</span>
        <h4>${escapeHtml(feedback.title)}</h4>
        <p>${escapeHtml(feedback.message)}</p>
        <div class="progress-note">
          <span>当前办理进度</span>
          <p>${escapeHtml(feedback.progress || "正在为您处理。")}</p>
        </div>
        ${action ? `<div class="actions">${action}</div>` : ""}
        <p class="muted-text">页面会自动刷新进度，无需手动刷新。</p>
      </div>
    `;
  }

  function renderPaymentPanel(data) {
    const status = data.payment_status || "unpaid";
    if (status === "pending_confirmation") {
      const provider = escapeHtml(data.payment_provider_text || paymentProviderLabel[data.payment_provider] || "已选择");
      return `
        <div class="panel payment-panel">
          <h4>付款信息</h4>
          <p>应付金额：¥29.9（29.9 CNY）</p>
          <p>付款方式：${provider}</p>
          <p>付款状态：待确认。请勿重复提交，工作人员核对后会更新为已付款。</p>
        </div>
      `;
    }
    if (status === "paid") {
      return `
        <div class="panel payment-panel">
          <h4>付款信息</h4>
          <p>应付金额：¥29.9（29.9 CNY）</p>
          <p>付款状态：已确认。</p>
        </div>
      `;
    }
    if (status === "refunded") {
      return `
        <div class="panel payment-panel">
          <h4>付款信息</h4>
          <p>应付金额：¥29.9（29.9 CNY）</p>
          <p>付款状态：已退款。</p>
        </div>
      `;
    }
    const methods = [
      data.alipay_qr_url ? { key: "alipay", label: "支付宝", qr: data.alipay_qr_url } : null,
      data.wechat_qr_url ? { key: "wechat", label: "微信支付", qr: data.wechat_qr_url } : null,
    ].filter(Boolean);
    if (!methods.length) {
      return `
        <div class="panel payment-panel">
          <h4>付款信息</h4>
          <p>应付金额：¥29.9（29.9 CNY）</p>
          <p>付款方式暂未开放。工作人员确认后会告知付款方式。</p>
        </div>
      `;
    }
    const options = methods
      .map((method, index) => `
        <button class="btn secondary payment-method-option" type="button" data-payment-method="${method.key}" aria-pressed="${index === 0 ? "true" : "false"}">${method.label}</button>
      `)
      .join("");
    const qrs = methods
      .map((method, index) => `
        <img class="payment-qr" data-payment-qr="${method.key}" src="${escapeHtml(method.qr)}" alt="${method.label}收款二维码" style="${index === 0 ? "" : "display:none"}" />
      `)
      .join("");
    return `
      <div class="panel payment-panel">
        <h4>付款信息</h4>
        <p>应付金额：¥29.9（29.9 CNY）</p>
        <div class="actions payment-methods">${options}</div>
        <p>当前选择：<span id="selected-payment-provider-text">${methods[0].label}</span></p>
        <p>请按约定方式完成付款。付款后点击“我已付款”，工作人员会在后台核对并确认。</p>
        ${qrs}
        <button id="submit-payment-btn" class="btn" type="button">我已付款</button>
        <p id="payment-submit-message" class="tip" aria-live="polite"></p>
      </div>
    `;
  }

  function renderOrderSnapshot(container, data, options = {}) {
    const lookupCode = options.lookupCode || data.lookup_code || "";
    const mode = options.mode || "lookup";
    const feedback = normalizeFeedback(data);
    const headerTag = mode === "success" ? "提交成功" : "订单已找到";
    const queryCodeField = mode === "success"
      ? `<p><span>查询码</span><strong>${escapeHtml(lookupCode)}</strong></p>`
      : "";
    container.innerHTML = `
      <div class="panel order-summary-card">
        <div class="summary-topline">
          <span class="status-tag">${headerTag}</span>
          <strong>${escapeHtml(feedback.title)}</strong>
        </div>
        <h3>${escapeHtml(data.order_number)}</h3>
        <div class="result-grid">
          <p><span>订单号</span><strong>${escapeHtml(data.order_number)}</strong></p>
          ${queryCodeField}
          <p><span>服务</span><strong>${escapeHtml(data.service_type || "海外账户注册协助")}</strong></p>
          <p><span>目标地区</span><strong>${escapeHtml(data.target_region_display || data.target_region || "地区未填写")}</strong></p>
          <p><span>服务费用</span><strong>¥${escapeHtml(data.price_cny ?? data.amount ?? "29.9")}（${escapeHtml(data.price_cny ?? data.amount ?? "29.9")} ${escapeHtml(data.currency || "CNY")}）</strong></p>
          <p><span>订单状态</span><strong>${escapeHtml(statusLabel[data.status] || data.status_text || "处理中")}</strong></p>
          <p><span>付款状态</span><strong id="payment-status-text">${escapeHtml(data.payment_status_text || paymentStatusLabel[data.payment_status] || "待付款")}</strong></p>
          <p><span>付款方式</span><strong id="payment-provider-text">${escapeHtml(data.payment_provider_text || paymentProviderLabel[data.payment_provider] || "尚未选择")}</strong></p>
          <p><span>创建时间</span><strong>${data.created_at ? new Date(data.created_at).toLocaleString() : "-"}</strong></p>
          <p><span>最近更新</span><strong id="updated-at-text">${data.updated_at ? new Date(data.updated_at).toLocaleString() : "-"}</strong></p>
        </div>
      </div>
      ${renderCustomerFeedback(data)}
      ${renderPaymentPanel(data)}
    `;
    bindPaymentMethodToggle(container);
    bindPaymentSubmit(container, data, lookupCode, options.onPaymentSubmitted);
  }

  function bindPaymentMethodToggle(root = document) {
    root.querySelectorAll(".payment-method-option").forEach((button) => {
      button.addEventListener("click", () => {
        const selected = button.dataset.paymentMethod;
        const label = root.querySelector("#selected-payment-provider-text");
        if (label) label.textContent = button.textContent;
        root.querySelectorAll(".payment-method-option").forEach((item) => {
          item.setAttribute("aria-pressed", item.dataset.paymentMethod === selected ? "true" : "false");
        });
        root.querySelectorAll("[data-payment-qr]").forEach((qr) => {
          qr.style.display = qr.dataset.paymentQr === selected ? "" : "none";
        });
      });
    });
  }

  function bindPaymentSubmit(root, data, lookupCode, onPaymentSubmitted) {
    const paidBtn = root.querySelector("#submit-payment-btn");
    if (!paidBtn) return;
    paidBtn.addEventListener("click", async () => {
      paidBtn.disabled = true;
      const message = root.querySelector("#payment-submit-message");
      if (message) message.textContent = "正在提交付款确认...";
      const selectedMethod = root.querySelector('.payment-method-option[aria-pressed="true"]');
      const paymentProvider = selectedMethod?.dataset.paymentMethod || "";
      const response = await fetch("/api/orders/payment-submitted", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          order_number: data.order_number,
          lookup_code: lookupCode,
          payment_provider: paymentProvider,
        }),
      }).then((r) => r.json().catch(() => null));
      if (!response?.ok) {
        paidBtn.disabled = false;
        if (message) message.textContent = response?.error?.message || "提交失败，请稍后重试。";
        return;
      }
      if (message) message.textContent = "已提交付款确认，页面会自动更新状态。";
      if (typeof onPaymentSubmitted === "function") await onPaymentSubmitted(response.data);
    });
  }

  async function fetchOrderSnapshot(orderNumber, lookupCode) {
    const response = await fetch(`/api/orders/lookup?order_number=${encodeURIComponent(orderNumber)}&lookup_code=${encodeURIComponent(lookupCode)}`)
      .then((r) => r.json().catch(() => null));
    if (!response?.ok) throw new Error(response?.error?.message || "查询失败，请稍后重试。");
    return response.data;
  }

  function shouldPoll(data) {
    const feedback = normalizeFeedback(data);
    if (feedback.poll === false) return false;
    return !["completed", "cancelled"].includes(data.status || "") && (data.payment_status || "") !== "refunded";
  }

  function startPolling({ orderNumber, lookupCode, onUpdate, onError }) {
    let stopped = false;
    let timer = null;
    const pollState = {
      order_number: orderNumber,
      active: true,
      last_error: null,
      last_updated_at: null,
      next_delay_ms: 5000,
    };
    window.__idvexaOrderPoll = pollState;

    const schedule = (delayMs) => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      pollState.active = true;
      pollState.next_delay_ms = delayMs;
      timer = setTimeout(tick, delayMs);
    };

    const tick = async () => {
      if (stopped) return;
      try {
        const data = await fetchOrderSnapshot(orderNumber, lookupCode);
        pollState.last_error = null;
        pollState.last_updated_at = data.updated_at || new Date().toISOString();
        onUpdate(data);
        if (!shouldPoll(data)) {
          stopped = true;
          pollState.active = false;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          return;
        }
        const feedback = normalizeFeedback(data);
        schedule(Number(feedback.poll_interval_ms || 5000));
      } catch (error) {
        pollState.last_error = error?.message || "poll_failed";
        if (typeof onError === "function") onError(error);
        schedule(5000);
      }
    };
    schedule(5000);
    return () => {
      stopped = true;
      pollState.active = false;
      if (timer) clearTimeout(timer);
    };
  }

  window.IDVexaOrderUI = {
    escapeHtml,
    renderOrderSnapshot,
    fetchOrderSnapshot,
    startPolling,
  };
})();
