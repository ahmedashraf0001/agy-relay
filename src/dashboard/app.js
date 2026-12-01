const state = {
  snapshot: null,
  filter: "all",
  selectedRunId: new URLSearchParams(window.location.search).get("run") || null,
  selectedTrace: null,
  refreshTimer: null,
};

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k === "className") node.className = v;
    else if (k === "textContent") node.textContent = String(v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, String(v));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function fmtNum(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 10_000) return `${(num / 1000).toFixed(1)}k`;
  return num.toLocaleString();
}

function fmtMs(ms) {
  if (ms === null || ms === undefined) return "—";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

function setConn(kind, label) {
  const badge = document.getElementById("conn-badge");
  const text = document.getElementById("conn-text");
  badge.className = `conn-badge ${kind}`;
  text.textContent = label;
}

async function fetchDashboard() {
  try {
    const res = await fetch("/api/dashboard?limit=50");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.snapshot = await res.json();
    renderAll();
    if (state.selectedRunId) {
      await fetchTrace(state.selectedRunId);
    } else if (state.snapshot.activeRuns.length > 0) {
      await selectRun(state.snapshot.activeRuns[0].runId);
    } else if (state.snapshot.runs.length > 0) {
      await selectRun(state.snapshot.runs[0].runId);
    }
  } catch (err) {
    setConn("is-offline", `Error: ${err.message}`);
  }
}

async function fetchTrace(runId) {
  try {
    const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/trace`);
    if (!res.ok) return;
    state.selectedTrace = await res.json();
    renderInspector();
  } catch {
    // Keep existing inspector state on transient network errors
  }
}

async function selectRun(runId) {
  state.selectedRunId = runId;
  renderRunsTable();
  await fetchTrace(runId);
}

async function cancelRun(runId) {
  await fetch(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
  await fetchDashboard();
}

async function clearQuota(model) {
  await fetch("/api/quota/clear", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(model ? { model } : {}),
  });
  await fetchDashboard();
}

function renderAll() {
  const snap = state.snapshot;
  if (!snap) return;
  renderMetrics(snap.totals);
  renderActiveWorkers(snap.activeRuns);
  renderRunsTable();
  renderContexts(snap.contexts);
  renderQuota(snap.quota);
}

function renderMetrics(t) {
  document.getElementById("m-active").textContent = String(t.activeCount);
  document.getElementById("m-active-sub").textContent = t.activeCount > 0 ? "executing now" : "all idle";
  document.getElementById("m-saved").textContent = fmtNum(t.estimatedClaudeSavedTokens);
  const ratio = t.agyTotalTokens > 0 ? Math.round((t.estimatedClaudeSavedTokens / t.agyTotalTokens) * 100) : 0;
  document.getElementById("m-saved-sub").textContent =
    t.agyTotalTokens > 0 ? `${ratio}% compression vs raw agy tokens` : "offloaded minus terse return";
  document.getElementById("m-agy-tokens").textContent = fmtNum(t.agyTotalTokens);
  document.getElementById("m-returned-sub").textContent = `${fmtNum(t.returnedToClaudeTokens)} returned to Claude`;
  document.getElementById("m-tools").textContent = fmtNum(t.totalToolCalls);
  document.getElementById("m-runs-sub").textContent = `across ${t.totalRuns} run${t.totalRuns === 1 ? "" : "s"}`;
  document.getElementById("m-blocked").textContent = String(t.blockedMcpCalls);

  const finished = t.completedRuns + t.failedRuns;
  document.getElementById("m-rate").textContent = finished > 0 ? `${Math.round((t.completedRuns / finished) * 100)}%` : "—";
  document.getElementById("m-failed-sub").textContent = `${t.failedRuns} failed`;
}

function renderActiveWorkers(activeRuns) {
  const container = document.getElementById("active-workers");
  const label = document.getElementById("active-count-label");
  label.textContent = `${activeRuns.length} running`;
  container.replaceChildren();

  if (activeRuns.length === 0) {
    container.appendChild(
      el("p", {
        className: "empty-note",
        textContent: "No active Antigravity subagents right now. Dispatches from Claude Code appear here live.",
      }),
    );
    return;
  }

  for (const run of activeRuns) {
    const trailItems = (run.recentSteps || []).slice(-4).map((s) =>
      el("li", {}, [
        el("span", { textContent: `#${s.stepIndex} ${s.summary || s.stepType}` }),
        el("span", { className: "mono", textContent: s.state }),
      ]),
    );

    const card = el("article", { className: "worker-card" }, [
      el("div", { className: "worker-top" }, [
        el("div", { className: "worker-title", textContent: run.label || run.task || run.runId }),
        el("span", { className: "status-pill status-running", textContent: "running" }),
      ]),
      el("div", { className: "badge-row" }, [
        el("span", { className: "badge", textContent: run.model || "default" }),
        run.preset ? el("span", { className: "badge", textContent: run.preset }) : null,
        el("span", { className: "badge", textContent: run.mode }),
        el("span", { className: "badge", textContent: `style:${run.responseStyle}` }),
      ]),
      el("div", { className: "worker-activity", textContent: `Now: ${run.currentActivity}` }),
      trailItems.length ? el("ul", { className: "worker-trail" }, trailItems) : null,
      el("div", { className: "worker-foot" }, [
        el("span", { className: "muted mono", textContent: `${run.toolCallsCount} tools · ${fmtMs(run.durationMs)}` }),
        el("div", { className: "badge-row" }, [
          el("button", { type: "button", className: "action-btn", textContent: "Inspect", onClick: () => selectRun(run.runId) }),
          el("button", { type: "button", className: "action-btn danger", textContent: "Cancel", onClick: () => cancelRun(run.runId) }),
        ]),
      ]),
    ]);
    container.appendChild(card);
  }
}

function renderRunsTable() {
  const tbody = document.getElementById("runs-tbody");
  const countLabel = document.getElementById("runs-count-label");
  tbody.replaceChildren();

  const all = state.snapshot?.runs || [];
  const filtered = all.filter((r) => {
    if (state.filter === "all") return true;
    if (state.filter === "failed") return ["failed", "timeout", "stalled", "cancelled"].includes(r.status);
    return r.status === state.filter;
  });

  countLabel.textContent = `${filtered.length} shown`;
  if (filtered.length === 0) {
    tbody.appendChild(
      el("tr", {}, el("td", { colspan: "6", className: "empty-note", textContent: "No runs match this filter." })),
    );
    return;
  }

  for (const run of filtered) {
    const tr = el(
      "tr",
      {
        className: run.runId === state.selectedRunId ? "is-selected" : "",
        onClick: () => selectRun(run.runId),
      },
      [
        el("td", { className: "task-cell" }, [
          el("span", { className: "task-title", textContent: run.label || run.task || run.runId }),
          el("span", { className: "task-sub mono", textContent: run.runId }),
        ]),
        el("td", {}, [
          el("div", { className: "mono", textContent: run.model || "—" }),
          el("div", { className: "muted", textContent: `${run.preset || "custom"} · ${run.mode}` }),
        ]),
        el("td", {}, [
          el("span", { className: `status-pill status-${run.status}`, textContent: run.status }),
          el("div", { className: "muted", textContent: run.currentActivity || "—" }),
        ]),
        el("td", { className: "num" }, `${run.toolCallsCount}t / ${run.stepsCount}s`),
        el("td", { className: "num" }, `${fmtNum(run.tokenSavings.agyTotalTokens)} -> ${fmtNum(run.tokenSavings.returnedToClaudeTokens)}`),
        el("td", { className: "num" }, fmtMs(run.durationMs)),
      ],
    );
    tbody.appendChild(tr);
  }
}

function renderInspector() {
  const body = document.getElementById("inspector-body");
  const actions = document.getElementById("inspector-actions");
  body.replaceChildren();
  actions.replaceChildren();

  const data = state.selectedTrace;
  if (!data) {
    body.appendChild(el("p", { className: "empty-note", textContent: "Select a run to inspect its inside work." }));
    return;
  }

  const { run, trace, tokenSavings, brief } = data;
  if (run.status === "running") {
    actions.appendChild(
      el("button", { type: "button", className: "action-btn danger", textContent: "Cancel Run", onClick: () => cancelRun(run.runId) }),
    );
  }

  const badges = [
    el("span", { className: `status-pill status-${run.status}`, textContent: run.status }),
    el("span", { className: "badge mono", textContent: run.model || "default" }),
    run.preset ? el("span", { className: "badge", textContent: `preset:${run.preset}` }) : null,
    el("span", { className: "badge", textContent: run.mode }),
    el("span", { className: "badge", textContent: `style:${run.responseStyle || "terse"}` }),
    ...(run.selectedSkills || []).map((s) => el("span", { className: "badge", textContent: `skill:${s.name}` })),
    ...(run.blockedMcpCalls || []).length
      ? [el("span", { className: "badge warn", textContent: `${run.blockedMcpCalls.length} MCP blocked` })]
      : [],
  ];

  body.appendChild(
    el("div", { className: "inspector-section" }, [
      el("div", { className: "worker-title", textContent: run.label || run.runId }),
      run.task ? el("div", { className: "muted", textContent: run.task }) : null,
      el("div", { className: "badge-row" }, badges),
    ]),
  );

  // Token economy breakdown
  const total = Math.max(1, tokenSavings.agyTotalTokens);
  const savedPct = Math.round((tokenSavings.estimatedClaudeSavedTokens / total) * 100);
  const progressBar = el("progress", {
    className: "token-progress",
    max: "100",
    value: String(savedPct),
    "aria-label": `Estimated ${savedPct}% Claude token savings`,
  });

  body.appendChild(
    el("div", { className: "inspector-section" }, [
      el("h3", { textContent: "Token Economy" }),
      progressBar,
      el("div", {
        className: "muted mono",
        textContent: `agy total: ${fmtNum(tokenSavings.agyTotalTokens)} (in ${fmtNum(tokenSavings.agyInputTokens)}, out ${fmtNum(tokenSavings.agyOutputTokens)}, think ${fmtNum(tokenSavings.agyThinkingTokens)}) | returned to Claude: ${fmtNum(tokenSavings.returnedToClaudeTokens)} | saved: ~${fmtNum(tokenSavings.estimatedClaudeSavedTokens)} (${savedPct}%)`,
      }),
    ]),
  );

  // Step-by-step inside-work trace
  const stepList = el("div", { className: "step-list" });
  if (!trace.steps || trace.steps.length === 0) {
    stepList.appendChild(el("p", { className: "empty-note", textContent: "No stream-json steps recorded yet." }));
  } else {
    for (const step of trace.steps) {
      const content = el("div", { className: "step-content" });
      if (step.parameters) {
        content.appendChild(el("pre", { className: "code-block", textContent: JSON.stringify(step.parameters, null, 2) }));
      }
      if (step.outputPreview) {
        content.appendChild(el("pre", { className: "code-block", textContent: step.outputPreview }));
      }
      if (step.textPreview) {
        content.appendChild(el("pre", { className: "code-block", textContent: step.textPreview }));
      }
      if (step.error) {
        content.appendChild(el("pre", { className: "code-block is-error", textContent: step.error }));
      }
      if (content.childNodes.length === 0) {
        content.appendChild(el("span", { className: "muted", textContent: "No payload details for this step." }));
      }

      const metaBits = [step.state];
      if (step.durationMs !== null) metaBits.push(`${step.durationMs}ms`);
      if (step.usage?.total_tokens) metaBits.push(`${fmtNum(step.usage.total_tokens)} tok`);

      const details = el("details", step.state === "ERROR" || step.state === "ACTIVE" ? { open: "" } : {}, [
        el("summary", {}, [
          el("span", { className: "mono", textContent: `#${step.stepIndex}` }),
          el("span", { textContent: step.summary || step.stepType }),
          el("span", { className: "step-meta", textContent: metaBits.join(" · ") }),
        ]),
        content,
      ]);
      stepList.appendChild(details);
    }
  }

  body.appendChild(
    el("div", { className: "inspector-section" }, [
      el("h3", { textContent: `Inside Work Trace (${trace.steps.length} steps, ${trace.toolCallsCount} tool calls)` }),
      stepList,
    ]),
  );

  if (Array.isArray(run.blockedMcpCalls) && run.blockedMcpCalls.length > 0) {
    body.appendChild(
      el("div", { className: "inspector-section" }, [
        el("h3", { textContent: "Hard-Blocked MCP Attempts" }),
        el("pre", {
          className: "code-block is-error",
          textContent: run.blockedMcpCalls.map((b) => `${b.ts} ${b.serverName}/${b.mcpTool || "*"} — ${b.reason}`).join("\n"),
        }),
      ]),
    );
  }

  if (Array.isArray(run.touchedFiles) && run.touchedFiles.length > 0) {
    body.appendChild(
      el("div", { className: "inspector-section" }, [
        el("h3", { textContent: `Touched Files (${run.touchedFiles.length})` }),
        el("pre", { className: "code-block", textContent: run.touchedFiles.join("\n") }),
      ]),
    );
  }

  if (run.response || run.error) {
    body.appendChild(
      el("div", { className: "inspector-section" }, [
        el("h3", { textContent: run.error ? "Error / Partial Output" : "Handoff Output Sent to Claude" }),
        el("pre", {
          className: `code-block${run.error ? " is-error" : ""}`,
          textContent: run.response || run.error,
        }),
      ]),
    );
  }

  if (brief) {
    body.appendChild(
      el("details", {}, [
        el("summary", {}, "Dispatched Brief (Prompt + Injected Skills + Blackboard)"),
        el("div", { className: "step-content" }, el("pre", { className: "code-block", textContent: brief })),
      ]),
    );
  }
}

function renderContexts(contexts) {
  const list = document.getElementById("contexts-list");
  document.getElementById("contexts-count").textContent = String(contexts.length);
  list.replaceChildren();
  if (contexts.length === 0) {
    list.appendChild(el("p", { className: "empty-note", textContent: "No shared context blackboards saved yet." }));
    return;
  }
  for (const ctx of contexts) {
    list.appendChild(
      el("div", { className: "ctx-card" }, [
        el("strong", { className: "mono", textContent: `${ctx.id} (rev ${ctx.revision})` }),
        el("span", { className: "muted", textContent: ctx.goal || "No goal set" }),
        el("span", {
          className: "muted mono",
          textContent: `decisions:${ctx.counts.decisions} findings:${ctx.counts.findings} pins:${ctx.counts.pinnedFiles} runs:${ctx.counts.runHistory}`,
        }),
      ]),
    );
  }
}

function renderQuota(quota) {
  const box = document.getElementById("quota-list");
  const entries = Object.entries(quota?.exhausted || {});
  document.getElementById("quota-count").textContent = String(entries.length);
  box.replaceChildren();
  if (entries.length === 0) {
    box.appendChild(el("p", { className: "empty-note", textContent: "All models healthy — no active quota cooldowns." }));
    return;
  }
  for (const [key, entry] of entries) {
    box.appendChild(el("span", { className: "badge warn", textContent: `${key} until ${entry.untilIso}` }));
  }
  box.appendChild(
    el("button", { type: "button", className: "action-btn", textContent: "Clear Cooldowns", onClick: () => clearQuota(null) }),
  );
}

function scheduleRefresh() {
  if (state.refreshTimer) return;
  state.refreshTimer = setTimeout(async () => {
    state.refreshTimer = null;
    await fetchDashboard();
  }, 350);
}

function connectSse() {
  const es = new EventSource("/api/events");
  es.addEventListener("open", () => setConn("is-live", "Live SSE"));
  es.addEventListener("hello", () => setConn("is-live", "Live SSE"));
  es.addEventListener("run_started", scheduleRefresh);
  es.addEventListener("agy_event", scheduleRefresh);
  es.addEventListener("fallback", scheduleRefresh);
  es.addEventListener("done", scheduleRefresh);
  es.addEventListener("error", () => setConn("is-offline", "Reconnecting"));
}

document.querySelectorAll(".filter-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.filter = btn.getAttribute("data-filter") || "all";
    document.querySelectorAll(".filter-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
    renderRunsTable();
  });
});

document.getElementById("refresh-btn").addEventListener("click", fetchDashboard);

fetchDashboard();
connectSse();
setInterval(() => {
  if (state.snapshot?.activeRuns?.length > 0) renderActiveWorkers(state.snapshot.activeRuns);
}, 1000);
