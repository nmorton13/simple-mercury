const SAFE_TO_SPEND_ID = "safe_to_spend";
const PROTECTED_GOALS_DEFAULT_ID = "protected_goals_default";

const state = {
  dashboard: null,
  rules: [],
  activeTab: "overview",
  dragSourceId: null,
  pendingRulePrompts: new Map(), // txnId -> { envelopeId, envelopeName, merchantLabel }
};

const $ = (sel) => document.querySelector(sel);

function formatMoney(cents) {
  const n = Number(cents || 0);
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  return `${sign}$${(abs / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatSignedMoney(cents) {
  const n = Number(cents || 0);
  if (n > 0) return `+${formatMoney(n)}`;
  return formatMoney(n);
}

function dollarsToCents(raw) {
  const parsed = Number.parseFloat(String(raw));
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(parsed * 100);
}

function formatShortDate(iso) {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 10);
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function formatSyncTime(iso) {
  if (!iso) return "Not synced yet";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "Synced";
  return `Synced ${dt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showBanner(message, type = "info") {
  const el = $("#banner");
  el.textContent = message;
  el.className = `banner ${type === "error" ? "is-error" : type === "success" ? "is-success" : ""}`;
  el.hidden = false;
  if (type !== "error") {
    window.clearTimeout(showBanner._timer);
    showBanner._timer = window.setTimeout(() => {
      el.hidden = true;
    }, 4500);
  }
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

async function refreshAll() {
  const [dashboard, rulesRes] = await Promise.all([
    api("/api/dashboard"),
    api("/api/rules"),
  ]);
  state.dashboard = dashboard;
  state.rules = rulesRes.rules || [];
  render();
}

function setActiveTab(tab) {
  state.activeTab = tab;
  document.body.dataset.tab = tab;
  document.querySelectorAll(".nav-tab, .bottom-nav-item").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.tab === tab);
  });
  ["overview", "expenses", "goals", "activity", "rules"].forEach((id) => {
    const sec = $(`#view-${id}`);
    if (sec) sec.hidden = id !== tab;
  });
  window.scrollTo({ top: 0, behavior: "instant" });
}

function getAllBuckets() {
  return [
    ...(state.dashboard?.envelopes || []),
    ...(state.dashboard?.protected_goals || []),
  ];
}

function getEnvelopeById(id) {
  return getAllBuckets().find((e) => e.id === id) || null;
}

function render() {
  const d = state.dashboard;
  if (!d) return;

  // Sync status
  const syncEl = $("#sync-status");
  if (d.sync?.last_sync_error) {
    syncEl.textContent = "Sync error";
    showBanner(`Last Mercury sync failed: ${d.sync.last_sync_error}`, "error");
  } else {
    syncEl.textContent = formatSyncTime(d.sync?.last_full_sync_at);
  }

  // Checking & Safe-to-Spend
  $("#checking-name").textContent = d.checking ? d.checking.name : "Mercury Checking (not synced yet)";
  const sts = d.safe_to_spend;
  const stsEl = $("#sts-amount");
  stsEl.textContent = formatMoney(sts.safe_to_spend_cents);
  stsEl.classList.toggle("is-negative", sts.safe_to_spend_cents < 0);

  const pendingEl = $("#pending-in-note");
  if (sts.pending_incoming_cents > 0) {
    pendingEl.textContent = `+${formatMoney(sts.pending_incoming_cents)} pending deposit`;
    pendingEl.hidden = false;
  } else {
    pendingEl.hidden = true;
  }

  $("#math-available").textContent = formatMoney(sts.checking_available_cents);
  $("#math-reserved").textContent = `-${formatMoney(sts.reserved_in_envelopes_cents)}`;
  $("#math-sts").textContent = formatMoney(sts.safe_to_spend_cents);

  const sweepRow = $("#math-sweep-row");
  if (sts.pending_sweep_to_savings_cents > 0) {
    sweepRow.hidden = false;
    $("#math-sweep").textContent = `-${formatMoney(sts.pending_sweep_to_savings_cents)}`;
  } else {
    sweepRow.hidden = true;
  }

  const overspentRow = $("#math-overspent-row");
  if (sts.overspent_envelopes_cents > 0) {
    overspentRow.hidden = false;
    $("#math-overspent").textContent = `-${formatMoney(sts.overspent_envelopes_cents)}`;
  } else {
    overspentRow.hidden = true;
  }

  // Protected Goals (Savings + virtual Protected Goals)
  const protectedGoals = d.protected_goals || [];
  const protectedDisplayCents = Math.max(
    sts.protected_goals_total_cents || 0,
    sts.savings_available_cents || 0,
  );
  $("#savings-name").textContent = d.savings ? d.savings.name : "Mercury Savings";
  $("#savings-amount").textContent = formatMoney(protectedDisplayCents);
  $("#savings-actual-line").textContent =
    `In Mercury Savings: ${formatMoney(sts.savings_available_cents || 0)}`;

  const sweepCallout = $("#sweep-callout");
  if (sts.pending_sweep_to_savings_cents > 0) {
    sweepCallout.hidden = false;
    sweepCallout.className = "sweep-callout";
    sweepCallout.textContent = `Sweep ${formatMoney(sts.pending_sweep_to_savings_cents)} from Checking to Savings in Mercury`;
  } else if (sts.excess_in_savings_cents > 0) {
    sweepCallout.hidden = false;
    sweepCallout.className = "sweep-callout is-synced";
    sweepCallout.textContent = `${formatMoney(sts.excess_in_savings_cents)} in Mercury Savings not assigned to a goal (or ready to move back to Checking)`;
  } else if (protectedDisplayCents > 0) {
    sweepCallout.hidden = false;
    sweepCallout.className = "sweep-callout is-synced";
    sweepCallout.textContent = "In sync with Mercury Savings";
  } else {
    sweepCallout.hidden = true;
  }

  const miniList = $("#protected-goals-mini");
  if (protectedGoals.length > 0) {
    miniList.innerHTML = protectedGoals
      .map(
        (g) => `
        <div class="protected-mini-row" data-fund-protected="${escapeHtml(g.id)}" title="Click to transfer to ${escapeHtml(g.name)}">
          <span>${escapeHtml(g.name)}</span>
          <strong>${formatMoney(g.balance_cents)}</strong>
        </div>
      `,
      )
      .join("");
    miniList.querySelectorAll("[data-fund-protected]").forEach((row) => {
      row.addEventListener("click", () => {
        openTransferModal(SAFE_TO_SPEND_ID, row.dataset.fundProtected);
      });
    });
  } else {
    miniList.innerHTML = "";
  }

  // Envelopes
  const allEnvelopes = d.envelopes || [];
  $("#envelope-count").textContent = `${allEnvelopes.length} active`;
  renderEnvelopeGrid($("#overview-envelopes"), allEnvelopes);
  renderEnvelopeGrid(
    $("#expenses-grid"),
    allEnvelopes.filter((e) => e.kind === "expense"),
  );
  renderEnvelopeGrid(
    $("#goals-grid"),
    allEnvelopes.filter((e) => e.kind === "goal"),
  );
  renderEnvelopeGrid($("#protected-goals-grid"), protectedGoals);

  // Activity filter options
  const filterSel = $("#activity-envelope-filter");
  const prevFilter = filterSel.value || "all";
  filterSel.innerHTML =
    `<option value="all">All envelopes</option>` +
    `<option value="unassigned">Safe-to-Spend (unassigned)</option>` +
    allEnvelopes
      .map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)}</option>`)
      .join("");
  filterSel.value = prevFilter;

  // Activity feeds
  renderActivityList($("#overview-activity"), (d.activity || []).slice(0, 8));
  renderFilteredActivity();

  // Rules
  renderRules();
}

function renderEnvelopeGrid(container, envelopes) {
  if (!envelopes.length) {
    container.innerHTML = `<div class="empty-state">No envelopes yet. Create one like Groceries or Car Maintenance, then drag from Safe-to-Spend to fund it.</div>`;
    return;
  }

  container.innerHTML = envelopes
    .map((env) => {
      const target = env.target_cents;
      const bal = env.balance_cents;
      const pct = target && target > 0 ? Math.max(0, Math.min(100, Math.round((bal / target) * 100))) : null;
      const isNegative = bal < 0;
      const targetLine = target
        ? `${formatMoney(bal)} of ${formatMoney(target)}${env.target_date ? ` by ${env.target_date}` : ""}`
        : env.kind === "goal"
          ? "Open savings goal"
          : "Flexible spending envelope";
      const schedLine = env.schedule ? env.schedule.summary : null;
      const skipWarning = env.schedule?.last_skipped_reason;

      return `
        <article
          class="envelope-card"
          style="--env-color: ${escapeHtml(env.color)}"
          draggable="true"
          data-envelope-id="${escapeHtml(env.id)}"
        >
          <div class="envelope-head">
            <h3 class="envelope-name">${escapeHtml(env.name)}</h3>
            <span class="envelope-balance ${isNegative ? "is-negative" : ""}">${formatMoney(bal)}</span>
          </div>
          ${
            pct !== null
              ? `<div class="progress-track" aria-label="${pct}% funded">
                   <div class="progress-fill ${isNegative ? "is-overspent" : ""}" style="width: ${pct}%"></div>
                 </div>`
              : ""
          }
          <div class="envelope-meta">${escapeHtml(targetLine)}</div>
          ${schedLine ? `<div class="envelope-meta">Auto: ${escapeHtml(schedLine)}</div>` : ""}
          ${skipWarning ? `<div class="envelope-warning">${escapeHtml(skipWarning)}</div>` : ""}
          <div class="envelope-actions">
            <button type="button" class="link-btn" data-action="fund" data-id="${escapeHtml(env.id)}">Fund</button>
            <button type="button" class="link-btn" data-action="schedule" data-id="${escapeHtml(env.id)}">${env.schedule ? "Edit drip" : "Auto-drip"}</button>
            <button type="button" class="link-btn" data-action="edit" data-id="${escapeHtml(env.id)}">Edit</button>
          </div>
        </article>
      `;
    })
    .join("");

  container.querySelectorAll(".envelope-card").forEach((card) => {
    const envId = card.dataset.envelopeId;

    card.addEventListener("dragstart", (ev) => {
      state.dragSourceId = envId;
      ev.dataTransfer.setData("text/plain", envId);
      ev.dataTransfer.effectAllowed = "move";
    });

    card.addEventListener("dragover", (ev) => {
      if (!state.dragSourceId || state.dragSourceId === envId) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
      card.classList.add("is-drop-target");
    });

    card.addEventListener("dragleave", () => {
      card.classList.remove("is-drop-target");
    });

    card.addEventListener("drop", (ev) => {
      ev.preventDefault();
      card.classList.remove("is-drop-target");
      const fromId = state.dragSourceId || ev.dataTransfer.getData("text/plain");
      state.dragSourceId = null;
      if (fromId && fromId !== envId) {
        openTransferModal(fromId, envId);
      }
    });
  });

  container.querySelectorAll("[data-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.id;
      const action = btn.dataset.action;
      if (action === "fund") openTransferModal(SAFE_TO_SPEND_ID, id);
      if (action === "edit") openEnvelopeModal(getEnvelopeById(id));
      if (action === "schedule") openScheduleModal(getEnvelopeById(id));
    });
  });
}

function getMerchantDisplay(txn) {
  return txn.merchant_name || txn.counterparty_name || txn.bank_description || "Mercury transaction";
}

function renderFilteredActivity() {
  const d = state.dashboard;
  if (!d) return;
  const query = ($("#activity-search").value || "").trim().toLowerCase();
  const filter = $("#activity-envelope-filter").value || "all";

  const filtered = (d.activity || []).filter((t) => {
    if (filter === "unassigned" && t.envelope_id !== null) return false;
    if (filter !== "all" && filter !== "unassigned" && t.envelope_id !== filter) return false;
    if (query) {
      const hay = [t.merchant_name, t.counterparty_name, t.bank_description, t.note]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  renderActivityList($("#full-activity"), filtered);
}

function renderActivityList(container, txns) {
  if (!txns.length) {
    container.innerHTML = `<div class="empty-state">No transactions to display. Click Sync Mercury to pull your latest activity.</div>`;
    return;
  }

  const envelopes = state.dashboard?.envelopes || [];
  const optionsHtml =
    `<option value="">Safe-to-Spend</option>` +
    envelopes.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)}</option>`).join("");

  container.innerHTML = txns
    .map((t) => {
      const merchant = getMerchantDisplay(t);
      const isCredit = t.amount_cents > 0;
      const statusLabel = t.status === "pending" ? "Pending" : t.status === "sent" ? "Settled" : t.status;
      const prompt = state.pendingRulePrompts.get(t.id);

      const isCheckingTxn = !t.account_role || t.account_role === "primary_checking";
      const isPendingDeposit = isCredit && t.status === "pending";
      const isInactive = t.status === "cancelled" || t.status === "failed";
      const showEnvelopeControl = isCheckingTxn && !isPendingDeposit && !isInactive;
      const controlLabel = isCredit ? "Credit to" : "Spent from";
      const accountSuffix = !isCheckingTxn && t.account_name ? ` · ${t.account_name} (Protected Goals)` : "";

      return `
        <div class="activity-row" data-txn-id="${escapeHtml(t.id)}">
          <div class="activity-main">
            <div>
              <div class="activity-merchant">${escapeHtml(merchant)}</div>
              <div class="activity-sub">${escapeHtml(formatShortDate(t.posted_at || t.created_at))} · ${escapeHtml(statusLabel)}${escapeHtml(accountSuffix)}${t.assignment_source === "rule" ? " · Matched by rule" : ""}</div>
            </div>
            <div class="activity-amount ${isCredit ? "is-credit" : ""}">${formatSignedMoney(t.amount_cents)}</div>
          </div>
          ${
            showEnvelopeControl
              ? `<div class="activity-controls">
                   <label for="txn-env-${escapeHtml(t.id)}">${controlLabel}</label>
                   <select id="txn-env-${escapeHtml(t.id)}" class="select txn-envelope-select" data-txn-id="${escapeHtml(t.id)}">
                     ${optionsHtml}
                   </select>
                 </div>`
              : isCheckingTxn && isPendingDeposit
                ? `<div class="activity-sub">Adds to Safe-to-Spend once settled</div>`
                : ""
          }
          ${
            prompt
              ? `<div class="remember-bar">
                   <label>
                     <input type="checkbox" class="retro-check" checked />
                     <span>Always assign "${escapeHtml(prompt.merchantLabel)}" to ${escapeHtml(prompt.envelopeName)}</span>
                   </label>
                   <div>
                     <button type="button" class="btn btn-primary btn-save-rule" data-txn-id="${escapeHtml(t.id)}">Remember</button>
                     <button type="button" class="btn btn-ghost btn-dismiss-rule" data-txn-id="${escapeHtml(t.id)}">Not now</button>
                   </div>
                 </div>`
              : ""
          }
        </div>
      `;
    })
    .join("");

  container.querySelectorAll(".txn-envelope-select").forEach((sel) => {
    const txnId = sel.dataset.txnId;
    const txn = txns.find((x) => x.id === txnId);
    sel.value = txn?.envelope_id || "";

    sel.addEventListener("change", async () => {
      const nextEnvId = sel.value || null;
      try {
        await api(`/api/transactions/${encodeURIComponent(txnId)}/envelope`, {
          method: "PATCH",
          body: JSON.stringify({ envelope_id: nextEnvId }),
        });
        if (nextEnvId) {
          const env = getEnvelopeById(nextEnvId);
          state.pendingRulePrompts.set(txnId, {
            envelopeId: nextEnvId,
            envelopeName: env?.name || "Envelope",
            merchantLabel: getMerchantDisplay(txn),
          });
        } else {
          state.pendingRulePrompts.delete(txnId);
        }
        await refreshAll();
      } catch (err) {
        showBanner(err.message, "error");
      }
    });
  });

  container.querySelectorAll(".btn-save-rule").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const txnId = btn.dataset.txnId;
      const prompt = state.pendingRulePrompts.get(txnId);
      if (!prompt) return;
      try {
        const res = await api(`/api/transactions/${encodeURIComponent(txnId)}/envelope`, {
          method: "PATCH",
          body: JSON.stringify({
            envelope_id: prompt.envelopeId,
            remember_rule: true,
            apply_to_existing: true,
          }),
        });
        state.pendingRulePrompts.delete(txnId);
        const extra = res.retroactively_matched > 0 ? ` and updated ${res.retroactively_matched} past transaction(s)` : "";
        showBanner(`Saved merchant rule for "${prompt.merchantLabel}"${extra}.`, "success");
        await refreshAll();
      } catch (err) {
        showBanner(err.message, "error");
      }
    });
  });

  container.querySelectorAll(".btn-dismiss-rule").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.pendingRulePrompts.delete(btn.dataset.txnId);
      render();
    });
  });
}

function renderRules() {
  const envelopes = state.dashboard?.envelopes || [];
  const envSel = $("#rule-envelope-id");
  envSel.innerHTML = envelopes.length
    ? envelopes.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)}</option>`).join("")
    : `<option value="">Create an envelope first</option>`;

  const list = $("#rules-list");
  if (!state.rules.length) {
    list.innerHTML = `<div class="empty-state">No merchant rules yet. Assign a transaction in Activity and click Remember, or add one above.</div>`;
    return;
  }

  const typeLabels = {
    counterparty_id: "Counterparty ID",
    counterparty_name: "Merchant name",
    description_contains: "Description contains",
  };

  list.innerHTML = state.rules
    .map(
      (r) => `
      <div class="rule-row">
        <div>
          <strong>${escapeHtml(r.match_value)}</strong>
          <span class="muted-line"> (${escapeHtml(typeLabels[r.match_type] || r.match_type)}) → ${escapeHtml(r.envelope_name)}</span>
        </div>
        <button type="button" class="link-btn text-danger" data-delete-rule="${escapeHtml(r.id)}">Remove</button>
      </div>
    `,
    )
    .join("");

  list.querySelectorAll("[data-delete-rule]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await api(`/api/rules/${encodeURIComponent(btn.dataset.deleteRule)}`, { method: "DELETE" });
        showBanner("Merchant rule removed.", "success");
        await refreshAll();
      } catch (err) {
        showBanner(err.message, "error");
      }
    });
  });
}

/* Modals */
function openTransferModal(defaultFrom = SAFE_TO_SPEND_ID, defaultTo = "") {
  const envelopes = state.dashboard?.envelopes || [];
  const protectedGoals = state.dashboard?.protected_goals || [];

  const checkingOpts = envelopes
    .map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)} (${formatMoney(e.balance_cents)})</option>`)
    .join("");
  const protectedOpts = protectedGoals.length
    ? protectedGoals
        .map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)} (${formatMoney(g.balance_cents)})</option>`)
        .join("")
    : `<option value="${PROTECTED_GOALS_DEFAULT_ID}">Protected Savings ($0.00)</option>`;

  const options =
    `<optgroup label="Checking pool">` +
    `<option value="${SAFE_TO_SPEND_ID}">Safe-to-Spend (${formatMoney(state.dashboard.safe_to_spend.safe_to_spend_cents)})</option>` +
    checkingOpts +
    `</optgroup>` +
    `<optgroup label="Protected Goals">` +
    protectedOpts +
    `</optgroup>`;

  const fromSel = $("#transfer-from");
  const toSel = $("#transfer-to");
  fromSel.innerHTML = options;
  toSel.innerHTML = options;

  const fallbackDest = envelopes[0]?.id || protectedGoals[0]?.id || PROTECTED_GOALS_DEFAULT_ID;
  const resolvedDefaultTo =
    defaultTo === PROTECTED_GOALS_DEFAULT_ID && protectedGoals.length > 0
      ? protectedGoals[0].id
      : defaultTo || fallbackDest;

  fromSel.value = defaultFrom || SAFE_TO_SPEND_ID;
  toSel.value = resolvedDefaultTo;
  if (fromSel.value === toSel.value) {
    toSel.value = fromSel.value === SAFE_TO_SPEND_ID ? fallbackDest : SAFE_TO_SPEND_ID;
  }

  const destEnv = getEnvelopeById(toSel.value);
  $("#transfer-title").textContent =
    toSel.value === PROTECTED_GOALS_DEFAULT_ID
      ? "How much to move to Protected Goals?"
      : destEnv
        ? `How much to transfer to ${destEnv.name}?`
        : "Move money back to Safe-to-Spend";
  $("#transfer-amount").value = "";
  $("#transfer-note").value = "";

  // Helpful quick-fill buttons (cover overspend or reach target)
  const picks = $("#transfer-quick-picks");
  const buttons = [];
  if (destEnv && destEnv.balance_cents < 0) {
    const amt = (-destEnv.balance_cents / 100).toFixed(2);
    buttons.push(`<button type="button" class="btn btn-secondary" data-fill="${amt}">Cover overage (${formatMoney(-destEnv.balance_cents)})</button>`);
  }
  if (destEnv && destEnv.target_cents && destEnv.target_cents > destEnv.balance_cents) {
    const diff = destEnv.target_cents - destEnv.balance_cents;
    buttons.push(`<button type="button" class="btn btn-secondary" data-fill="${(diff / 100).toFixed(2)}">Finish target (${formatMoney(diff)})</button>`);
  }
  picks.innerHTML = buttons.join("");
  picks.querySelectorAll("[data-fill]").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("#transfer-amount").value = btn.dataset.fill;
      updateTransferPreview();
    });
  });

  updateTransferPreview();
  $("#transfer-dialog").showModal();
  $("#transfer-amount").focus();
}

function updateTransferPreview() {
  const fromId = $("#transfer-from").value;
  const toId = $("#transfer-to").value;
  const cents = dollarsToCents($("#transfer-amount").value);
  const preview = $("#transfer-preview");

  if (!cents || cents <= 0 || fromId === toId) {
    preview.textContent = "This updates your virtual envelopes only. No money leaves Mercury.";
    return;
  }

  const labelFor = (id) =>
    id === SAFE_TO_SPEND_ID
      ? "Safe-to-Spend"
      : id === PROTECTED_GOALS_DEFAULT_ID
        ? "Protected Savings"
        : getEnvelopeById(id)?.name || "Envelope";

  const dest = getEnvelopeById(toId);
  const isToProtected =
    toId === PROTECTED_GOALS_DEFAULT_ID || dest?.account_role === "protected_savings";
  const extra = isToProtected
    ? " Updates your Mercury Savings sweep reminder automatically."
    : "";
  preview.textContent = `Moves ${formatMoney(cents)} from ${labelFor(fromId)} to ${labelFor(toId)}.${extra}`;
}

function openEnvelopeModal(envelope, defaultKind = "expense", defaultRole = "primary_checking") {
  const role = envelope?.account_role || defaultRole;
  const isProtected = role === "protected_savings";
  $("#envelope-modal-title").textContent = envelope
    ? `Edit ${envelope.name}`
    : isProtected
      ? "New protected goal"
      : "New envelope";
  $("#env-id").value = envelope?.id || "";
  $("#env-account-role").value = role;
  $("#env-name").value = envelope?.name || "";
  $("#env-kind").value = isProtected ? "goal" : envelope?.kind || defaultKind;
  $("#env-kind-wrap").hidden = isProtected;
  $("#env-target").value = envelope?.target_cents ? (envelope.target_cents / 100).toFixed(2) : "";
  $("#env-target-date").value = envelope?.target_date || "";
  $("#env-initial").value = "";
  $("#env-initial-wrap").hidden = Boolean(envelope);
  $("#env-color").value =
    envelope?.color || (isProtected ? "#1d4ed8" : defaultKind === "goal" ? "#0369a1" : "#0d7a6f");
  $("#btn-archive-envelope").hidden = !envelope;
  $("#envelope-dialog").showModal();
  $("#env-name").focus();
}

function openScheduleModal(envelope) {
  if (!envelope) return;
  const sched = envelope.schedule;
  const today = state.dashboard?.today || new Date().toISOString().slice(0, 10);

  $("#schedule-modal-title").textContent = `Auto-fund ${envelope.name}`;
  $("#sched-envelope-id").value = envelope.id;
  $("#sched-id").value = sched?.id || "";
  $("#sched-mode").value = sched?.mode || "target_date";
  $("#sched-cadence").value = sched?.cadence || "daily";
  $("#sched-target-amount").value =
    sched?.target_cents
      ? (sched.target_cents / 100).toFixed(2)
      : envelope.target_cents
        ? (envelope.target_cents / 100).toFixed(2)
        : "500.00";
  $("#sched-target-date").value = sched?.target_date || envelope.target_date || addMonthsIso(today, 6);
  $("#sched-fixed-amount").value = sched?.amount_cents ? (sched.amount_cents / 100).toFixed(2) : "25.00";
  $("#sched-fixed-cap").value = sched?.target_cents ? (sched.target_cents / 100).toFixed(2) : "";
  $("#sched-anchor-date").value = sched?.anchor_date || today;
  $("#sched-active").checked = sched ? sched.active === 1 : true;
  $("#btn-delete-schedule").hidden = !sched;

  syncScheduleFieldVisibility();
  updateSchedulePreview();
  $("#schedule-dialog").showModal();
}

function addMonthsIso(iso, months) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, d));
  return dt.toISOString().slice(0, 10);
}

function syncScheduleFieldVisibility() {
  const mode = $("#sched-mode").value;
  $("#sched-target-fields").hidden = mode !== "target_date";
  $("#sched-fixed-fields").hidden = mode !== "fixed_amount";
}

function updateSchedulePreview() {
  const env = getEnvelopeById($("#sched-envelope-id").value);
  const mode = $("#sched-mode").value;
  const cadence = $("#sched-cadence").value;
  const anchor = $("#sched-anchor-date").value || state.dashboard?.today;
  const preview = $("#sched-preview");

  if (mode === "fixed_amount") {
    const amt = dollarsToCents($("#sched-fixed-amount").value);
    preview.textContent = amt > 0
      ? `Sets aside ${formatMoney(amt)} (${cadence}) from Safe-to-Spend into ${env?.name || "this envelope"}.`
      : "Enter a positive amount per period.";
    return;
  }

  const targetCents = dollarsToCents($("#sched-target-amount").value);
  const targetDate = $("#sched-target-date").value;
  const currentBal = env?.balance_cents || 0;
  const remaining = Math.max(0, targetCents - currentBal);

  if (!targetCents || !targetDate) {
    preview.textContent = "Enter a target amount and date to calculate each drip.";
    return;
  }

  const startMs = Date.parse(`${anchor}T00:00:00Z`);
  const endMs = Date.parse(`${targetDate}T00:00:00Z`);
  const diffDays = Math.max(1, Math.round((endMs - startMs) / 86400000) + 1);
  const approxPeriods =
    cadence === "daily"
      ? diffDays
      : cadence === "weekly"
        ? Math.max(1, Math.ceil(diffDays / 7))
        : cadence === "biweekly"
          ? Math.max(1, Math.ceil(diffDays / 14))
          : cadence === "semimonthly"
            ? Math.max(1, Math.ceil(diffDays / 15.2))
            : Math.max(1, Math.ceil(diffDays / 30.4));

  const perPeriod = remaining > 0 ? Math.ceil(remaining / approxPeriods) : 0;
  preview.textContent = remaining > 0
    ? `About ${formatMoney(perPeriod)} per ${cadence === "daily" ? "day" : cadence} (~${approxPeriods} runs) to reach ${formatMoney(targetCents)} by ${targetDate}.`
    : `Target of ${formatMoney(targetCents)} is already funded.`;
}

/* Wire events */
document.querySelectorAll("[data-tab]").forEach((el) => {
  el.addEventListener("click", (ev) => {
    ev.preventDefault();
    setActiveTab(el.dataset.tab);
  });
});

document.querySelectorAll("[data-close-modal]").forEach((btn) => {
  btn.addEventListener("click", () => {
    btn.closest("dialog")?.close();
  });
});

document.querySelectorAll("[data-new-kind]").forEach((btn) => {
  btn.addEventListener("click", () => openEnvelopeModal(null, btn.dataset.newKind, "primary_checking"));
});

document.querySelectorAll("[data-new-protected]").forEach((btn) => {
  btn.addEventListener("click", () => openEnvelopeModal(null, "goal", "protected_savings"));
});

$("#btn-new-envelope").addEventListener("click", () => openEnvelopeModal(null, "expense", "primary_checking"));
$("#btn-move-money").addEventListener("click", () => openTransferModal(SAFE_TO_SPEND_ID));
$("#btn-fund-protected").addEventListener("click", () =>
  openTransferModal(SAFE_TO_SPEND_ID, PROTECTED_GOALS_DEFAULT_ID),
);
$("#btn-new-protected").addEventListener("click", () =>
  openEnvelopeModal(null, "goal", "protected_savings"),
);

// Protected Goals drop target (drag Safe-to-Spend or any envelope onto Protected Goals)
const savingsCard = $("#savings-card");
savingsCard.addEventListener("dragover", (ev) => {
  if (!state.dragSourceId) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect = "move";
  savingsCard.classList.add("is-drop-target");
});
savingsCard.addEventListener("dragleave", () => {
  savingsCard.classList.remove("is-drop-target");
});
savingsCard.addEventListener("drop", (ev) => {
  ev.preventDefault();
  savingsCard.classList.remove("is-drop-target");
  const fromId = state.dragSourceId || ev.dataTransfer.getData("text/plain");
  state.dragSourceId = null;
  if (fromId) {
    openTransferModal(fromId, PROTECTED_GOALS_DEFAULT_ID);
  }
});

// Safe-to-Spend drag source
const stsCard = $("#sts-card");
stsCard.addEventListener("dragstart", (ev) => {
  state.dragSourceId = SAFE_TO_SPEND_ID;
  ev.dataTransfer.setData("text/plain", SAFE_TO_SPEND_ID);
  ev.dataTransfer.effectAllowed = "move";
  stsCard.classList.add("is-dragging");
});
stsCard.addEventListener("dragend", () => {
  state.dragSourceId = null;
  stsCard.classList.remove("is-dragging");
});
// Allow dragging an envelope back onto Safe-to-Spend to release funds
stsCard.addEventListener("dragover", (ev) => {
  if (!state.dragSourceId || state.dragSourceId === SAFE_TO_SPEND_ID) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect = "move";
});
stsCard.addEventListener("drop", (ev) => {
  ev.preventDefault();
  const fromId = state.dragSourceId || ev.dataTransfer.getData("text/plain");
  state.dragSourceId = null;
  if (fromId && fromId !== SAFE_TO_SPEND_ID) {
    openTransferModal(fromId, SAFE_TO_SPEND_ID);
  }
});

$("#btn-sync").addEventListener("click", async () => {
  const btn = $("#btn-sync");
  btn.disabled = true;
  btn.textContent = "Syncing...";
  try {
    const res = await api("/api/sync", { method: "POST" });
    state.dashboard = res.dashboard;
    render();
    showBanner(
      `Synced ${res.sync.accountsSynced} account(s) and ${res.sync.transactionsSynced} transaction(s) from Mercury.`,
      "success",
    );
  } catch (err) {
    showBanner(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "Sync Mercury";
  }
});

$("#btn-run-drips").addEventListener("click", async () => {
  try {
    const res = await api("/api/schedules/run", { method: "POST", body: "{}" });
    await refreshAll();
    showBanner(
      res.entriesCreated > 0
        ? `Ran ${res.entriesCreated} scheduled drip(s) totaling ${formatMoney(res.totalDrippedCents)}.`
        : res.skippedCount > 0
          ? `Skipped ${res.skippedCount} drip(s) due to insufficient Safe-to-Spend.`
          : "No scheduled drips are due today.",
      "success",
    );
  } catch (err) {
    showBanner(err.message, "error");
  }
});

$("#transfer-from").addEventListener("change", updateTransferPreview);
$("#transfer-to").addEventListener("change", updateTransferPreview);
$("#transfer-amount").addEventListener("input", updateTransferPreview);

$("#transfer-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const cents = dollarsToCents($("#transfer-amount").value);
  try {
    await api("/api/transfers", {
      method: "POST",
      body: JSON.stringify({
        from_id: $("#transfer-from").value,
        to_id: $("#transfer-to").value,
        amount_cents: cents,
        note: $("#transfer-note").value,
      }),
    });
    $("#transfer-dialog").close();
    showBanner(`Moved ${formatMoney(cents)}.`, "success");
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "error");
  }
});

$("#envelope-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const id = $("#env-id").value;
  const targetVal = $("#env-target").value;
  const initialVal = $("#env-initial").value;
  const payload = {
    name: $("#env-name").value,
    account_role: $("#env-account-role").value || "primary_checking",
    kind: $("#env-kind").value,
    color: $("#env-color").value,
    target_cents: targetVal ? dollarsToCents(targetVal) : null,
    target_date: $("#env-target-date").value || null,
  };
  if (!id && initialVal) {
    payload.initial_amount_cents = dollarsToCents(initialVal);
  }
  try {
    if (id) {
      await api(`/api/envelopes/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      showBanner(`Updated ${payload.name}.`, "success");
    } else {
      await api("/api/envelopes", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showBanner(`Created envelope ${payload.name}.`, "success");
    }
    $("#envelope-dialog").close();
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "error");
  }
});

$("#btn-archive-envelope").addEventListener("click", async () => {
  const id = $("#env-id").value;
  if (!id) return;
  try {
    await api(`/api/envelopes/${encodeURIComponent(id)}`, { method: "DELETE" });
    $("#envelope-dialog").close();
    showBanner("Envelope archived and remaining funds returned to Safe-to-Spend.", "success");
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "error");
  }
});

$("#sched-mode").addEventListener("change", () => {
  syncScheduleFieldVisibility();
  updateSchedulePreview();
});
["#sched-cadence", "#sched-target-amount", "#sched-target-date", "#sched-fixed-amount", "#sched-anchor-date"].forEach(
  (sel) => $(sel).addEventListener("input", updateSchedulePreview),
);

$("#schedule-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const mode = $("#sched-mode").value;
  const payload = {
    envelope_id: $("#sched-envelope-id").value,
    cadence: $("#sched-cadence").value,
    mode,
    anchor_date: $("#sched-anchor-date").value,
    active: $("#sched-active").checked,
    stop_at_target: true,
  };
  if (mode === "target_date") {
    payload.target_cents = dollarsToCents($("#sched-target-amount").value);
    payload.target_date = $("#sched-target-date").value;
  } else {
    payload.amount_cents = dollarsToCents($("#sched-fixed-amount").value);
    const cap = $("#sched-fixed-cap").value;
    payload.target_cents = cap ? dollarsToCents(cap) : null;
  }
  try {
    await api("/api/schedules", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    $("#schedule-dialog").close();
    showBanner("Auto-fund schedule saved.", "success");
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "error");
  }
});

$("#btn-delete-schedule").addEventListener("click", async () => {
  const schedId = $("#sched-id").value;
  if (!schedId) return;
  try {
    await api(`/api/schedules/${encodeURIComponent(schedId)}`, { method: "DELETE" });
    $("#schedule-dialog").close();
    showBanner("Auto-fund schedule removed.", "success");
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "error");
  }
});

$("#rule-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    await api("/api/rules", {
      method: "POST",
      body: JSON.stringify({
        match_type: $("#rule-match-type").value,
        match_value: $("#rule-match-value").value,
        envelope_id: $("#rule-envelope-id").value,
      }),
    });
    $("#rule-match-value").value = "";
    showBanner("Merchant rule added.", "success");
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "error");
  }
});

$("#activity-search").addEventListener("input", renderFilteredActivity);
$("#activity-envelope-filter").addEventListener("change", renderFilteredActivity);

document.body.dataset.tab = state.activeTab;
refreshAll().catch((err) => showBanner(err.message, "error"));
