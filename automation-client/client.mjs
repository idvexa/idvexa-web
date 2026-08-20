export class AutomationClient {
  constructor({ baseUrl, token, runnerId, fetchImpl = fetch } = {}) {
    this.baseUrl = (baseUrl || process.env.BASE_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
    this.token = token || process.env.AUTOMATION_API_TOKEN || "";
    this.runnerId = runnerId || process.env.AUTOMATION_RUNNER_ID || `executor-${Date.now()}`;
    this.fetchImpl = fetchImpl;
  }

  async request(path, body = {}) {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const message = data?.error?.message || `automation request failed: ${response.status}`;
      const error = new Error(message);
      error.status = response.status;
      error.payload = data;
      throw error;
    }
    return data?.data;
  }

  async claim(options = {}) {
    return this.request("/api/automation/jobs/claim", { runner_id: this.runnerId, ...options });
  }

  async heartbeat(jobId) {
    return this.request(`/api/automation/jobs/${jobId}/heartbeat`, { runner_id: this.runnerId });
  }

  async progress(jobId, input = {}) {
    return this.request(`/api/automation/jobs/${jobId}/progress`, { runner_id: this.runnerId, ...input });
  }

  async waitingCustomer(jobId, input = {}) {
    return this.request(`/api/automation/jobs/${jobId}/waiting-customer`, { runner_id: this.runnerId, ...input });
  }

  async needsHuman(jobId, reason) {
    return this.request(`/api/automation/jobs/${jobId}/needs-human`, { runner_id: this.runnerId, reason });
  }

  async complete(jobId, resultJson) {
    return this.request(`/api/automation/jobs/${jobId}/complete`, { runner_id: this.runnerId, result_json: resultJson });
  }

  async fail(jobId, input = {}) {
    return this.request(`/api/automation/jobs/${jobId}/fail`, { runner_id: this.runnerId, ...input });
  }

  async resume(jobId) {
    return this.request(`/api/automation/jobs/${jobId}/resume`, {});
  }
}

export function automationClientFromEnv(overrides = {}) {
  return new AutomationClient(overrides);
}
