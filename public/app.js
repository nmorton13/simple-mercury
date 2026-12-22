import { formatMoney, formatSignedMoney, dollarsToCents, formatShortDate, formatSyncTime, syncNotice, escapeHtml } from "./format.js";
import { activityQuery, isFiltered } from "./activity.js";
import { api } from "./api.js";
import { daysInMonth, dueDayIn, dueInMonth, leadingBlanks, localToday, nextDueDate, shiftMonth, toIso } from "./calendar.js";
import { attentionItems, canAssign, freshnessRemainingMs, goalTarget, groupGoals, isSavingGoal, needsGoal, newScheduleDefaults } from "./goals.js";

const SAFE_TO_SPEND_ID = "safe_to_spend";
const PROTECTED_GOALS_DEFAULT_ID = "protected_goals_default";
const VIEWS = ["home", "goals", "goal", "activity", "rules"];
const PAGE_TITLES = { home: "Safe-to-Spend", goals: "Goals", goal: "", activity: "Activity", rules: "Merchant rules" };

const state = {
  dashboard: null,
  activity: [], // rows loaded on the Activity page
  rules: [],
  dragSourceId: null,
  pickerTxnId: null,
  lastListView: "home", // where the goal page's back link returns to
};

const $ = (sel) => document.querySelector(sel);

function showBanner(message, type = "info") {
  const el = $("#banner");
  el.textContent = message;
  el.className = `banner ${type === "error" ? "is-error" : type === "success" ? "is-success" : ""}`;
  el.hidden = false;
  window.clearTimeout(showBanner._timer);
  if (type !== "error") {
    showBanner._timer = window.setTimeout(() => {
      el.hidden = true;
    }, 4500);
  }
}

let refreshSequence = 0;
let lastRendered = 0;
let expiryTimer;

async function refreshAll() {
  const sequence = ++refreshSequence;
  const [dashboard, rulesRes] = await Promise.all([api("/api/dashboard"), api("/api/rules")]);
  if (sequence < lastRendered) return;
  lastRendered = sequence;
  state.dashboard = dashboard;
  state.rules = rulesRes.rules || [];
  render();
}

function resumeDashboard() {
  // Timers may have been suspended. Hide expired amounts even if offline.
  if (state.dashboard) {
    renderBalance(state.dashboard);
    renderAttention(state.dashboard);
  }
  refreshAll().catch((err) => showBanner(err.message, "error"));
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) resumeDashboard();
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) resumeDashboard();
});

/** Run a write, then reload. Returns false (after showing why) if it failed. */
async function save(work) {
  try {
    const message = await work();
    await refreshAll();
    if (message) showBanner(message, "success");
    return true;
  } catch (err) {
    showBanner(err.message, "error");
    return false;
  }
}

/* Navigation: the URL hash is the view, so the browser's back button works. */
function currentRoute() {
  const hash = window.location.hash.slice(1);
  if (hash.startsWith("goal-")) return { view: "goal", goalId: hash.slice(5) };
  return { view: VIEWS.includes(hash) && hash !== "goal" ? hash : "home", goalId: null };
}

function showRoute() {
  const { view } = currentRoute();
  if (view !== "goal") state.lastListView = view;
  document.body.dataset.view = view;
  $("#page-title").textContent = PAGE_TITLES[view];
  for (const id of VIEWS) $(`#view-${id}`).hidden = id !== view;
  const activeTab = view === "goal" ? "goals" : view;
  document.querySelectorAll("[data-tab]").forEach((el) => {
    const active = el.dataset.tab === activeTab;
    el.classList.toggle("is-active", active);
    if (active) el.setAttribute("aria-current", "page");
    else el.removeAttribute("aria-current");
  });
  $("#menu").open = false;
  if (view === "goal" && state.dashboard) renderGoalPage();
  if (view === "activity" && state.dashboard) loadActivity();
}

function getAllGoals() {
  return [...(state.dashboard?.envelopes || []), ...(state.dashboard?.protected_goals || [])];
}

function getEnvelopeById(id) {
  return getAllGoals().find((e) => e.id === id) || null;
}

function render() {
  const d = state.dashboard;
  if (!d) return;
  renderBalance(d);
  renderAttention(d);
  renderGoalGroups($("#home-goals"), d);
  renderGoalGroups($("#all-goals"), d);
  renderSavingsStatus(d);
  renderGoalPage();
  renderActivityFilter(d);
  renderActivityList($("#home-activity"), (d.activity || []).slice(0, 8));
  if (currentRoute().view === "activity") loadActivity({ keep: state.activity.length });
  renderRules();
}

function renderBalance(d) {
  const sts = d.safe_to_spend;
  window.clearTimeout(expiryTimer);
  const remaining = freshnessRemainingMs(d.sync);
  const fresh = remaining > 0;
  if (fresh) {
    expiryTimer = window.setTimeout(() => {
      renderBalance(state.dashboard);
      renderAttention(state.dashboard);
    }, remaining);
  } else if (d.sync) {
    d.sync.fresh = false;
    sts.safe_to_spend_cents = null;
  }
  $("#btn-run-drips").disabled = !fresh;

  const notice = syncNotice(d.sync, (d.accounts || []).length > 0);
  const syncText = notice
    ? notice.status
    : (fresh || !d.sync?.last_full_sync_at ? "" : "Out of date · ") + formatSyncTime(d.sync?.last_full_sync_at);
  $("#sync-status").textContent = syncText;
  $("#menu-sync-status").textContent = syncText;
  if (notice) showBanner(notice.text, notice.type);

  const stsText = fresh ? formatMoney(sts.safe_to_spend_cents) : "Sync needed";
  for (const option of document.querySelectorAll('#transfer-form option[value="safe_to_spend"]')) {
    option.textContent = `Safe-to-Spend (${stsText})`;
  }
  $("#sts-amount").textContent = stsText;
  $("#sts-amount").classList.toggle("is-negative", fresh && sts.safe_to_spend_cents < 0);

  const pendingEl = $("#pending-in-note");
  pendingEl.hidden = !(sts.pending_incoming_cents > 0);
  pendingEl.textContent = `+${formatMoney(sts.pending_incoming_cents)} pending deposit`;

  const rows = [
    ["Checking available balance", formatMoney(sts.checking_available_cents)],
    ["Set aside in Checking goals", `-${formatMoney(sts.reserved_in_envelopes_cents)}`],
  ];
  if (sts.pending_sweep_to_savings_cents > 0) {
    rows.push(["Waiting to move to Savings", `-${formatMoney(sts.pending_sweep_to_savings_cents)}`]);
  }
  rows.push(["Safe-to-Spend", stsText]);
  $("#math-list").innerHTML = rows
    .map(
      ([label, value], i) =>
        `<div class="math-row ${i === rows.length - 1 ? "math-total" : ""}"><dt>${label}</dt><dd>${value}</dd></div>`,
    )
    .join("");
  const note = $("#math-note");
  note.hidden = !(sts.overspent_envelopes_cents > 0);
  note.textContent = `Goals are over by ${formatMoney(sts.overspent_envelopes_cents)}. That money has already left Checking, so it isn't subtracted again.`;
}

function renderAttention(d) {
  const rows = attentionItems(d).map((item) => {
    const name = item.goal ? escapeHtml(item.goal.name) : "";
    const id = item.goal ? escapeHtml(item.goal.id) : "";
    if (item.type === "sync") {
      return ["Balances are out of date", `<button type="button" class="link-btn" data-attention="sync">Sync</button>`];
    }
    if (item.type === "overspent") {
      return [
        `${name} is over by ${formatMoney(item.cents)}`,
        `<button type="button" class="link-btn" data-attention="cover" data-id="${id}" data-cents="${item.cents}">Cover</button>`,
      ];
    }
    if (item.type === "sweep") {
      return [`Move ${formatMoney(item.cents)} to Savings`, `<a class="link-btn" href="#goals">Details</a>`];
    }
    if (item.type === "skipped") {
      return [`Auto-fund for ${name} was skipped`, `<a class="link-btn" href="#goal-${id}">View</a>`];
    }
    return [
      item.count === 1 ? "1 recent purchase needs a goal" : `${item.count} recent purchases need a goal`,
      `<button type="button" class="link-btn" data-attention="unsorted">Sort</button>`,
    ];
  });
  const el = $("#attention");
  el.hidden = rows.length === 0;
  el.innerHTML = rows
    .map(([text, action]) => `<div class="attention-row"><span>${text}</span>${action}</div>`)
    .join("");
}

$("#attention").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-attention]");
  if (!btn) return;
  if (btn.dataset.attention === "sync") syncMercury();
  if (btn.dataset.attention === "cover") {
    openTransferModal(SAFE_TO_SPEND_ID, btn.dataset.id);
    $("#transfer-amount").value = (Number(btn.dataset.cents) / 100).toFixed(2);
    updateTransferPreview();
  }
  if (btn.dataset.attention === "unsorted") {
    setActivityFilters({ goal: "needs-goal" });
    window.location.hash = "activity";
  }
});

/* Goals */
function formatMonth(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
}

function showsProgress(goal) {
  return Boolean(goalTarget(goal).cents) && (goal.account_role === "protected_savings" || isSavingGoal(goal));
}

function scheduleText(schedule) {
  return schedule.active === 1 && schedule.mode === "fixed_amount" && schedule.next_drip_cents > 0
    ? `+${schedule.summary}`
    : schedule.summary;
}

function goalDetailText(goal) {
  const target = goalTarget(goal);
  if (showsProgress(goal)) {
    return `of ${formatMoney(target.cents)}${target.date ? ` by ${formatMonth(target.date)}` : ""}`;
  }
  if (goal.balance_cents < 0) return "Over. Cover it from Safe-to-Spend.";
  if (goal.schedule) return scheduleText(goal.schedule);
  return "";
}

function goalDetail(goal) {
  const text = goalDetailText(goal);
  return text ? escapeHtml(text) : `<span class="goal-setup">Set up auto-fund</span>`;
}

function progressBar(goal) {
  if (!showsProgress(goal)) return "";
  const pct = Math.max(0, Math.min(100, Math.round((goal.balance_cents / goalTarget(goal).cents) * 100)));
  return `<span class="progress-track" role="img" aria-label="${pct}% funded"><span class="progress-fill" style="width: ${pct}%; background: ${escapeHtml(goal.color)}"></span></span>`;
}

function goalCard(goal) {
  return `
    <div class="goal-card" draggable="true" data-goal-id="${escapeHtml(goal.id)}">
      <a class="goal-name" href="#goal-${escapeHtml(goal.id)}" draggable="false">${escapeHtml(goal.name)}</a>
      <span class="goal-balance ${goal.balance_cents < 0 ? "is-negative" : ""}">${formatMoney(goal.balance_cents)}</span>
      <span class="goal-detail">${dueBadge(goal)}<span>${goalDetail(goal)}</span></span>
      ${progressBar(goal)}
    </div>`;
}

function renderGoalGroups(container, d) {
  const groups = groupGoals(d);
  const sections = [
    ["Everyday", groups.everyday],
    ["Saving toward", groups.saving],
    ["Protected in Savings", groups.protected],
  ].filter(([, goals]) => goals.length > 0);

  container.innerHTML = sections.length
    ? sections
        .map(
          ([title, goals]) =>
            `<section><h2>${title}</h2><div class="goal-list">${goals.map(goalCard).join("")}</div></section>`,
        )
        .join("") + `<button type="button" class="btn btn-secondary new-goal-btn" data-new-goal>New goal</button>`
    : `<div class="empty-state">No goals yet. Create one like Groceries or a trip, then move money into it.<br /><button type="button" class="btn btn-primary" data-new-goal>New goal</button></div>`;
}

function renderSavingsStatus(d) {
  const sts = d.safe_to_spend;
  const inSavings = `${formatMoney(sts.savings_available_cents || 0)} is in Mercury Savings.`;
  $("#savings-status-text").textContent =
    sts.pending_sweep_to_savings_cents > 0
      ? `${inSavings} Your protected goals need ${formatMoney(sts.pending_sweep_to_savings_cents)} more. Make that transfer from Checking in Mercury and this reminder clears after the next sync.`
      : sts.excess_in_savings_cents > 0
        ? `${inSavings} ${formatMoney(sts.excess_in_savings_cents)} of it isn't assigned to a protected goal.`
        : `${inSavings} It matches your protected goals.`;
}

function renderGoalPage() {
  const { view, goalId } = currentRoute();
  if (view !== "goal") return;
  const goal = getEnvelopeById(goalId);
  const back = `<a class="back-link" href="#${state.lastListView}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>Back</a>`;
  const el = $("#view-goal");
  if (!goal) {
    el.innerHTML = `<div class="goal-top">${back}</div><div class="empty-state">This goal was archived or doesn't exist.</div>`;
    return;
  }

  const isProtected = goal.account_role === "protected_savings";
  const target = goalTarget(goal);
  const summary = showsProgress(goal)
    ? `saved ${goalDetailText(goal)}`
    : goal.balance_cents < 0
      ? "over. Safe-to-Spend is covering it."
      : "left to spend. Leftovers stay here and build up.";
  const sched = goal.schedule;
  const txns = (state.dashboard.activity || []).filter((t) => t.envelope_id === goal.id).slice(0, 10);
  const rules = state.rules.filter((r) => r.envelope_id === goal.id);

  el.innerHTML = `
    <div class="goal-top">${back}<button type="button" class="link-btn" data-goal-action="edit">Edit</button></div>
    <header class="goal-hero">
      <h1>${escapeHtml(goal.name)}</h1>
      <div class="goal-hero-amount ${goal.balance_cents < 0 ? "is-negative" : ""}">${formatMoney(goal.balance_cents)}</div>
      <p>${escapeHtml(summary)}</p>
      ${progressBar(goal)}
      ${!showsProgress(goal) && target.cents ? `<p>Target ${formatMoney(target.cents)}</p>` : ""}
      ${dueBadge(goal)}
    </header>
    <div class="goal-actions">
      <button type="button" class="btn btn-primary" data-goal-action="add">Add money</button>
      <button type="button" class="btn btn-secondary" data-goal-action="take">Take money out</button>
    </div>
    <section>
      <h2>Auto-fund</h2>
      <div class="detail-list">
        <div class="detail-row">
          <span>
            <strong>${escapeHtml(sched ? scheduleText(sched) : "Off")}</strong>
            ${sched?.active === 1 ? `<span class="muted-line">Next on ${escapeHtml(formatShortDate(`${sched.next_run_date}T12:00:00`))}</span>` : ""}
            ${sched?.last_skipped_reason ? `<span class="text-danger">${escapeHtml(sched.last_skipped_reason)}</span>` : ""}
          </span>
          <button type="button" class="link-btn" data-goal-action="schedule">${sched ? "Change" : "Set up"}</button>
        </div>
      </div>
    </section>
    ${
      isProtected
        ? ""
        : `<section>
            <h2>Recent transactions</h2>
            <div id="goal-activity" class="activity-list"></div>
          </section>
          ${rules.length ? `<section><h2>Merchants that always land here</h2><div class="detail-list">${rules.map(ruleRow).join("")}</div></section>` : ""}`
    }`;
  if (!isProtected) renderActivityList($("#goal-activity"), txns, "Nothing here in your latest activity.");
}

$("#view-goal").addEventListener("click", (ev) => {
  const action = ev.target.closest("[data-goal-action]")?.dataset.goalAction;
  const goal = action && getEnvelopeById(currentRoute().goalId);
  if (!goal) return;
  if (action === "add") openTransferModal(SAFE_TO_SPEND_ID, goal.id);
  if (action === "take") openTransferModal(goal.id, SAFE_TO_SPEND_ID);
  if (action === "edit") openEnvelopeModal(goal);
  if (action === "schedule") openScheduleModal(goal);
});

/* Drag to fund: Safe-to-Spend onto a goal, a goal onto another, or a goal back onto Safe-to-Spend. */
function dropTargetId(el) {
  const target = el.closest?.("[data-goal-id], #sts-card");
  if (!target) return null;
  return { el: target, id: target.dataset.goalId || SAFE_TO_SPEND_ID };
}

document.addEventListener("dragstart", (ev) => {
  const source = dropTargetId(ev.target);
  if (!source) return;
  state.dragSourceId = source.id;
  ev.dataTransfer.setData("text/plain", source.id);
  ev.dataTransfer.effectAllowed = "move";
  source.el.classList.add("is-dragging");
});
document.addEventListener("dragover", (ev) => {
  const target = state.dragSourceId && dropTargetId(ev.target);
  document.querySelectorAll(".is-drop-target").forEach((el) => {
    if (el !== target?.el) el.classList.remove("is-drop-target");
  });
  if (!target || target.id === state.dragSourceId) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect = "move";
  target.el.classList.add("is-drop-target");
});
document.addEventListener("drop", (ev) => {
  const fromId = state.dragSourceId;
  const target = fromId && dropTargetId(ev.target);
  if (!target || target.id === fromId) return;
  ev.preventDefault();
  openTransferModal(fromId, target.id);
});
document.addEventListener("dragend", () => {
  state.dragSourceId = null;
  document.querySelectorAll(".is-dragging, .is-drop-target").forEach((el) => {
    el.classList.remove("is-dragging", "is-drop-target");
  });
});

/* Activity */
function getMerchantDisplay(txn) {
  return txn.merchant_name || txn.counterparty_name || txn.bank_description || "Mercury transaction";
}

function renderActivityFilter(d) {
  const select = $("#activity-goal-filter");
  const previous = select.value;
  select.innerHTML =
    `<option value="all">All transactions</option>` +
    `<option value="needs-goal">Needs a goal</option>` +
    `<option value="unassigned">Safe-to-Spend</option>` +
    (d.envelopes || []).map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)}</option>`).join("");
  select.value = previous;
  if (!select.value) select.value = "all";
}

/* The Activity page asks the server, so filters and totals cover the full history. */
const ACTIVITY_PAGE = 50;
const ACTIVITY_FILTERS = {
  search: "#activity-search",
  goal: "#activity-goal-filter",
  date: "#activity-date-filter",
  direction: "#activity-direction-filter",
};

function activityFilters() {
  return Object.fromEntries(Object.entries(ACTIVITY_FILTERS).map(([key, sel]) => [key, $(sel).value]));
}

function setActivityFilters(changes = {}) {
  const values = { search: "", goal: "all", date: "all", direction: "all", ...changes };
  for (const [key, sel] of Object.entries(ACTIVITY_FILTERS)) $(sel).value = values[key];
}

/** more: add the next page. Otherwise reload, keeping `keep` rows so sorting one doesn't jump the list. */
async function loadActivity({ more = false, keep = 0 } = {}) {
  const request = (loadActivity._latest = (loadActivity._latest || 0) + 1);
  const filters = activityFilters();
  const params = activityQuery(filters);
  const limit = more ? ACTIVITY_PAGE : Math.min(Math.max(keep, ACTIVITY_PAGE), 500);
  params.set("limit", limit);
  const last = more && state.activity.at(-1);
  if (last) {
    params.set("before", last.created_at);
    params.set("before_id", last.id);
  }
  try {
    const { transactions, summary } = await api(`/api/transactions?${params}`);
    if (request !== loadActivity._latest) return; // a newer filter was picked meanwhile
    state.activity = more ? [...state.activity, ...transactions] : transactions;
    renderActivityPage(filters, summary, transactions.length === limit);
  } catch (err) {
    if (request === loadActivity._latest) showBanner(err.message, "error");
  }
}

function renderActivityPage(filters, summary, mayHaveMore) {
  const filtered = isFiltered(filters);
  const onlyUnsorted = filters.goal === "needs-goal" && !isFiltered({ ...filters, goal: "all" });
  const empty = !filtered ? undefined : onlyUnsorted ? "Every purchase has been sorted." : "No transactions match.";
  renderActivityList($("#full-activity"), state.activity, empty);

  $("#activity-summary").hidden = !filtered;
  const totals = [`${summary.count} transaction${summary.count === 1 ? "" : "s"}`];
  if (summary.out_cents) totals.push(`${formatMoney(summary.out_cents)} out`);
  if (summary.in_cents) totals.push(`${formatMoney(summary.in_cents)} in`);
  $("#activity-total").textContent = totals.join(" · ");
  $("#activity-more").hidden = !mayHaveMore || state.activity.length >= summary.count;
}

function findTransaction(id) {
  return [...state.activity, ...(state.dashboard?.activity || [])].find((t) => t.id === id);
}

function goalChip(txn) {
  if (!canAssign(txn)) return "";
  const id = escapeHtml(txn.id);
  if (needsGoal(txn)) {
    return `<button type="button" class="chip chip-choose" data-pick-goal="${id}">Choose goal</button>`;
  }
  const label = txn.envelope_id ? txn.envelope_name || "Archived goal" : "Safe-to-Spend";
  return `<button type="button" class="chip" data-pick-goal="${id}" aria-label="Goal: ${escapeHtml(label)}. Change">${escapeHtml(label)}</button>`;
}

function renderActivityList(container, txns, emptyText = "No transactions yet. Sync Mercury from the menu to pull your latest activity.") {
  if (!txns.length) {
    container.innerHTML = `<div class="empty-state">${escapeHtml(emptyText)}</div>`;
    return;
  }
  container.innerHTML = txns
    .map((t) => {
      const notes = [formatShortDate(t.posted_at || t.created_at)];
      if (t.status !== "sent") notes.push(t.status);
      if (t.account_role !== "primary_checking" && t.account_name) notes.push(t.account_name);
      return `
        <div class="activity-row">
          <span class="activity-main">
            <span class="activity-merchant">${escapeHtml(getMerchantDisplay(t))}</span>
            <span class="muted-line">${escapeHtml(notes.join(" · "))}</span>
          </span>
          ${goalChip(t)}
          <span class="activity-amount ${t.amount_cents > 0 ? "is-credit" : ""}">${formatSignedMoney(t.amount_cents)}</span>
        </div>`;
    })
    .join("");
}

/* Goal picker */
function openGoalPicker(txnId) {
  const txn = findTransaction(txnId);
  if (!txn) return;
  state.pickerTxnId = txnId;
  const merchant = getMerchantDisplay(txn);
  const goals = state.dashboard.envelopes || [];
  $("#picker-sub").textContent = `${merchant} · ${formatSignedMoney(txn.amount_cents)} · ${formatShortDate(txn.posted_at || txn.created_at)}`;
  $("#picker-remember").checked = false;
  $("#picker-remember-wrap").hidden = goals.length === 0;
  $("#picker-remember-label").textContent = `Always use the goal I pick for ${merchant}, including past ones I haven't sorted`;

  const option = (id, name, detail, selected) => `
    <button type="button" class="picker-option ${selected ? "is-selected" : ""}" data-goal-choice="${escapeHtml(id)}" ${selected ? 'aria-current="true"' : ""}>
      <span>${escapeHtml(name)}</span><span class="muted-line">${escapeHtml(detail)}</span>
    </button>`;
  $("#picker-options").innerHTML =
    goals.map((g) => option(g.id, g.name, formatMoney(g.balance_cents), g.id === txn.envelope_id)).join("") +
    option("", "Leave in Safe-to-Spend", "Just this one", !txn.envelope_id && txn.assignment_source === "manual") +
    (goals.length ? "" : `<button type="button" class="btn btn-primary" data-new-goal>New goal</button>`);
  $("#picker-dialog").showModal();
}

$("#picker-options").addEventListener("click", async (ev) => {
  const choice = ev.target.closest("[data-goal-choice]");
  if (!choice) return;
  const goalId = choice.dataset.goalChoice || null;
  const txn = findTransaction(state.pickerTxnId);
  if (!txn) return;
  const remember = Boolean(goalId) && $("#picker-remember").checked;
  const buttons = $("#picker-options").querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));
  $("#picker-dialog").close();
  await save(async () => {
    const res = await api(`/api/transactions/${encodeURIComponent(txn.id)}/envelope`, {
      method: "PATCH",
      body: JSON.stringify({
        envelope_id: goalId,
        ...(remember ? { remember_rule: true, apply_to_existing: true } : {}),
      }),
    });
    const merchant = getMerchantDisplay(txn);
    const goalName = goalId ? getEnvelopeById(goalId)?.name : "Safe-to-Spend";
    if (!res.rule_created) return `${merchant} is now in ${goalName}.`;
    const past = res.retroactively_matched;
    return `${merchant} will always go to ${goalName}.${past > 0 ? ` Sorted ${past} past transaction${past === 1 ? "" : "s"} too.` : ""}`;
  });
});

/* Rules */
const RULE_TYPE_LABELS = {
  counterparty_id: "Counterparty ID",
  counterparty_name: "Merchant name",
  description_contains: "Description contains",
};

function ruleRow(rule) {
  return `
    <div class="detail-row">
      <span>
        <strong>${escapeHtml(rule.match_value)}</strong>
        <span class="muted-line">${escapeHtml(RULE_TYPE_LABELS[rule.match_type] || rule.match_type)} → ${escapeHtml(rule.envelope_name)}</span>
      </span>
      <button type="button" class="link-btn text-danger" data-delete-rule="${escapeHtml(rule.id)}">Remove</button>
    </div>`;
}

function renderRules() {
  const goals = state.dashboard?.envelopes || [];
  const select = $("#rule-envelope-id");
  const previous = select.value;
  select.innerHTML = goals.length
    ? goals.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)}</option>`).join("")
    : `<option value="">Create a goal first</option>`;
  if (goals.some((g) => g.id === previous)) select.value = previous;
  $("#rules-list").innerHTML = state.rules.length
    ? state.rules.map(ruleRow).join("")
    : `<div class="empty-state">No rules yet. Add one above, or tick "Always use the goal I pick" when you choose a goal for a purchase.</div>`;
}

/* Due dates: one calendar, used to pick a day in the goal form and to look at everything due. */
const DUE_ICON = `<svg class="due-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2.5" /><path d="M3 10h18M8 2.5v4M16 2.5v4" /></svg>`;
const calendars = {
  "env-calendar": { year: 0, month: 0, picking: true, goalId: null, day: null },
  "calendar-view": { year: 0, month: 0, picking: false },
};

function formatDay(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function dueText(dueDay) {
  const today = localToday();
  const next = nextDueDate(dueDay, today);
  return next === today ? "Due today" : `Due ${formatDay(next)}`;
}

function dueBadge(goal) {
  if (!goal.due_day) return "";
  const text = dueText(goal.due_day);
  return `<button type="button" class="due-badge" data-due-calendar="${goal.due_day}" aria-label="${text}. Show all due dates">${DUE_ICON}${text}</button>`;
}

function openDueCalendar(dueDay) {
  openMonth("calendar-view", dueDay);
  $("#calendar-dialog").showModal();
}

function openMonth(id, dueDay) {
  const [year, month] = (dueDay ? nextDueDate(dueDay, localToday()) : localToday()).split("-").map(Number);
  Object.assign(calendars[id], { year, month });
  renderCalendar(id);
}

function renderCalendar(id) {
  const cal = calendars[id];
  const { year, month } = cal;
  let goals = getAllGoals();
  if (cal.picking) {
    // Show the goal being edited at its newly picked day, not its saved one.
    const name = $("#env-name").value.trim() || "This goal";
    goals = goals.filter((g) => g.id !== cal.goalId);
    if (cal.day) goals.push({ id: "", name, color: $("#env-color").value, due_day: cal.day });
  }
  const due = dueInMonth(goals, year, month);
  const selected = cal.picking && cal.day ? dueDayIn(year, month, cal.day) : null;
  const today = localToday();
  const title = new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

  const cells = Array.from({ length: daysInMonth(year, month) }, (_, i) => {
    const day = i + 1;
    const here = due.filter((d) => d.day === day);
    const classes = `cal-day ${toIso(year, month, day) === today ? "is-today" : ""} ${day === selected ? "is-selected" : ""}`;
    const dots = here.slice(0, 3).map((d) => `<i style="background: ${escapeHtml(d.goal.color)}"></i>`).join("");
    const inner = `<span>${day}</span><span class="cal-dots" aria-hidden="true">${dots}</span>`;
    if (!cal.picking) return `<span class="${classes}">${inner}</span>`;
    const label = `${formatDay(toIso(year, month, day))}${here.length ? `, due: ${here.map((d) => d.goal.name).join(", ")}` : ""}`;
    return `<button type="button" class="${classes}" data-cal-day="${day}" aria-pressed="${day === selected}" aria-label="${escapeHtml(label)}">${inner}</button>`;
  }).join("");

  const list = due
    .map(({ day, goal }) => {
      const inner = `<i style="background: ${escapeHtml(goal.color)}"></i><span>${escapeHtml(goal.name)}</span><span class="muted-line">${formatDay(toIso(year, month, day))}</span>`;
      return cal.picking ? `<li>${inner}</li>` : `<li><a href="#goal-${escapeHtml(goal.id)}">${inner}</a></li>`;
    })
    .join("");

  $(`#${id}`).innerHTML = `
    <div class="cal-head">
      <button type="button" data-cal-move="-1" aria-label="Previous month">&lsaquo;</button>
      <strong aria-live="polite">${title}</strong>
      <button type="button" data-cal-move="1" aria-label="Next month">&rsaquo;</button>
    </div>
    <div class="cal-grid">
      ${["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((d) => `<span class="cal-weekday" aria-hidden="true">${d}</span>`).join("")}
      ${"<span></span>".repeat(leadingBlanks(year, month))}${cells}
    </div>
    ${list ? `<ul class="cal-list">${list}</ul>` : `<p class="muted-line">${cal.picking ? "Pick the day it's due." : "Nothing has a due date yet. Edit a goal and tick Due every month."}</p>`}`;
}

function syncDueField() {
  const cal = calendars["env-calendar"];
  const on = $("#env-has-due").checked;
  $("#env-calendar").hidden = !on;
  $("#env-due-label").textContent = on && cal.day ? `Due every month · next ${formatDay(nextDueDate(cal.day, localToday()))}` : "Due every month";
  $("#env-has-due").setCustomValidity(on && !cal.day ? "Pick the day it's due, or untick this." : "");
}

document.addEventListener("click", (ev) => {
  const target = ev.target.closest("[data-cal-move], [data-cal-day]");
  const id = target?.closest(".calendar")?.id;
  if (!id) return;
  const cal = calendars[id];
  const { calMove, calDay } = target.dataset;
  if (calMove) Object.assign(cal, shiftMonth(cal, Number(calMove)));
  if (calDay) cal.day = Number(calDay);
  renderCalendar(id);
  if (calDay) syncDueField();
  // Redrawing replaced the button that was pressed; keep keyboard focus on its replacement.
  $(`#${id} ${calMove ? `[data-cal-move="${calMove}"]` : `[data-cal-day="${calDay}"]`}`).focus();
});

$("#env-has-due").addEventListener("change", () => {
  if ($("#env-has-due").checked) openMonth("env-calendar", calendars["env-calendar"].day);
  syncDueField();
});
$("#btn-calendar").addEventListener("click", () => openDueCalendar());
document.addEventListener("click", (ev) => {
  const badge = ev.target.closest("[data-due-calendar]");
  if (badge) openDueCalendar(Number(badge.dataset.dueCalendar));
});
$("#calendar-view").addEventListener("click", (ev) => {
  if (ev.target.closest("a")) $("#calendar-dialog").close();
});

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
    `<optgroup label="Checking">` +
    `<option value="${SAFE_TO_SPEND_ID}">Safe-to-Spend (${freshnessRemainingMs(state.dashboard.sync) ? formatMoney(state.dashboard.safe_to_spend.safe_to_spend_cents) : "Sync needed"})</option>` +
    checkingOpts +
    `</optgroup>` +
    `<optgroup label="Protected in Savings">` +
    protectedOpts +
    `</optgroup>`;

  $("#transfer-form").dataset.requestId = crypto.randomUUID();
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
    preview.textContent = "This updates your virtual goals only. No money leaves Mercury.";
    return;
  }

  const labelFor = (id) =>
    id === SAFE_TO_SPEND_ID
      ? "Safe-to-Spend"
      : id === PROTECTED_GOALS_DEFAULT_ID
        ? "Protected Savings"
        : getEnvelopeById(id)?.name || "Goal";

  const dest = getEnvelopeById(toId);
  const isToProtected =
    toId === PROTECTED_GOALS_DEFAULT_ID || dest?.account_role === "protected_savings";
  const extra = isToProtected
    ? " Updates your Mercury Savings sweep reminder automatically."
    : "";
  preview.textContent = `Moves ${formatMoney(cents)} from ${labelFor(fromId)} to ${labelFor(toId)}.${extra}`;
}

function openEnvelopeModal(goal) {
  $("#envelope-form").dataset.requestId = crypto.randomUUID();
  $('#envelope-form button[type="submit"]').disabled = false;
  $("#envelope-modal-title").textContent = goal ? `Edit ${goal.name}` : "New goal";
  $("#env-id").value = goal?.id || "";
  $("#env-account-role").value = goal?.account_role || "primary_checking";
  $("#env-role-wrap").hidden = Boolean(goal); // a goal can't change accounts once it holds money
  $("#env-name").value = goal?.name || "";
  $("#env-target").value = goal?.target_cents ? (goal.target_cents / 100).toFixed(2) : "";
  $("#env-target-date").value = goal?.target_date || "";
  $("#env-initial").value = "";
  $("#env-initial-wrap").hidden = Boolean(goal);
  $("#env-color").value = goal?.color || "#0d7a6f";
  $("#btn-archive-envelope").hidden = !goal;
  Object.assign(calendars["env-calendar"], { goalId: goal?.id || null, day: goal?.due_day || null });
  $("#env-has-due").checked = Boolean(goal?.due_day);
  if (goal?.due_day) openMonth("env-calendar", goal.due_day);
  syncDueField();
  $("#envelope-dialog").showModal();
  $("#env-name").focus();
}

/** justCreated: opened straight after creating the goal, so declining reads as "Not now". */
function openScheduleModal(goal, { justCreated = false } = {}) {
  if (!goal) return;
  const sched = goal.schedule;
  const start = sched || newScheduleDefaults(goal);
  const dollars = (cents) => (cents ? (cents / 100).toFixed(2) : "");
  const today = state.dashboard?.today || new Date().toISOString().slice(0, 10);

  $("#schedule-modal-title").textContent = `Auto-fund ${goal.name}`;
  $("#sched-envelope-id").value = goal.id;
  $("#sched-id").value = sched?.id || "";
  $("#sched-mode").value = start.mode;
  $("#sched-cadence").value = start.cadence;
  $("#sched-target-amount").value = dollars(start.target_cents || goal.target_cents);
  $("#sched-target-date").value = start.target_date || goal.target_date || "";
  $("#sched-fixed-amount").value = dollars(sched?.amount_cents);
  $("#sched-fixed-cap").value = dollars(sched?.target_cents);
  $("#sched-anchor-date").value = sched?.anchor_date || today;
  $("#sched-active").checked = sched ? sched.active === 1 : true;
  $("#btn-delete-schedule").hidden = !sched;
  $("#btn-cancel-schedule").textContent = justCreated ? "Not now" : "Cancel";

  syncScheduleFieldVisibility();
  updateSchedulePreview();
  $("#schedule-dialog").showModal();
}

function syncScheduleFieldVisibility() {
  const byDate = $("#sched-mode").value === "target_date";
  $("#sched-target-fields").hidden = !byDate;
  $("#sched-fixed-fields").hidden = byDate;
  // Only the visible fields may be required, or the browser silently blocks saving.
  $("#sched-target-amount").required = byDate;
  $("#sched-target-date").required = byDate;
  $("#sched-fixed-amount").required = !byDate;
}

const CADENCE_TEXT = {
  daily: "every day",
  weekly: "every week",
  biweekly: "every 2 weeks",
  semimonthly: "on the 1st and 15th",
  monthly: "every month",
};

function updateSchedulePreview() {
  const env = getEnvelopeById($("#sched-envelope-id").value);
  const mode = $("#sched-mode").value;
  const cadence = $("#sched-cadence").value;
  const anchor = $("#sched-anchor-date").value || state.dashboard?.today;
  const preview = $("#sched-preview");

  if (mode === "fixed_amount") {
    const amt = dollarsToCents($("#sched-fixed-amount").value);
    preview.textContent = amt > 0
      ? `Sets aside ${formatMoney(amt)} ${CADENCE_TEXT[cadence]} from Safe-to-Spend into ${env?.name || "this goal"}.`
      : "Enter how much to set aside each time.";
    return;
  }

  const targetCents = dollarsToCents($("#sched-target-amount").value);
  const targetDate = $("#sched-target-date").value;
  const currentBal = env?.balance_cents || 0;
  const remaining = Math.max(0, targetCents - currentBal);

  if (!targetCents || !targetDate) {
    preview.textContent = "Enter a target amount and date to calculate each amount.";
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
    ? `About ${formatMoney(perPeriod)} ${CADENCE_TEXT[cadence]} (about ${approxPeriods} times) to reach ${formatMoney(targetCents)} by ${targetDate}.`
    : `Target of ${formatMoney(targetCents)} is already funded.`;
}

/* Wire events */
window.addEventListener("hashchange", () => {
  showRoute();
  window.scrollTo({ top: 0, behavior: "instant" });
});

document.addEventListener("click", (ev) => {
  const pick = ev.target.closest("[data-pick-goal]");
  if (pick) openGoalPicker(pick.dataset.pickGoal);

  if (ev.target.closest("[data-new-goal]")) {
    $("#picker-dialog").close();
    openEnvelopeModal(null);
  }

  const ruleId = ev.target.closest("[data-delete-rule]")?.dataset.deleteRule;
  if (ruleId) {
    save(async () => {
      await api(`/api/rules/${encodeURIComponent(ruleId)}`, { method: "DELETE" });
      return "Merchant rule removed.";
    });
  }

  // Close the menu after choosing something in it or clicking elsewhere.
  if (!ev.target.closest("#menu > summary")) $("#menu").open = false;
});
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && $("#menu").open) {
    $("#menu").open = false;
    $("#menu > summary").focus();
  }
});

document.querySelectorAll("[data-close-modal]").forEach((btn) => {
  btn.addEventListener("click", () => btn.closest("dialog")?.close());
});

$("#btn-move-money").addEventListener("click", () => openTransferModal(SAFE_TO_SPEND_ID));
$("#btn-math").addEventListener("click", () => $("#math-dialog").showModal());

async function syncMercury() {
  const btn = $("#btn-sync");
  if (btn.disabled) return;
  btn.disabled = true;
  showBanner("Syncing with Mercury...");
  try {
    const res = await api("/api/sync", { method: "POST" });
    await refreshAll();
    if (res.sync.complete) {
      showBanner(
        `Synced ${res.sync.accountsSynced} account(s) and ${res.sync.transactionsSynced} transaction(s) from Mercury.`,
        "success",
      );
    } else if (!state.dashboard.sync?.last_sync_error) {
      showBanner("Mercury sync isn't finished yet. Sync again in a few minutes.");
    }
  } catch (err) {
    await refreshAll().catch(() => {});
    showBanner(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}
$("#btn-sync").addEventListener("click", syncMercury);

$("#btn-run-drips").addEventListener("click", async () => {
  try {
    const res = await api("/api/schedules/run", { method: "POST", body: "{}" });
    await refreshAll();
    showBanner(
      res.entriesCreated > 0
        ? `Ran ${res.entriesCreated} scheduled auto-fund(s) totaling ${formatMoney(res.totalDrippedCents)}.`
        : res.skippedCount > 0
          ? `Skipped ${res.skippedCount} auto-fund(s) due to insufficient Safe-to-Spend.`
          : "Nothing is due today.",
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
        request_id: $("#transfer-form").dataset.requestId,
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
  const form = ev.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  const requestId = form.dataset.requestId;
  const id = $("#env-id").value;
  const targetVal = $("#env-target").value;
  const initialVal = $("#env-initial").value;
  const payload = {
    name: $("#env-name").value,
    account_role: $("#env-account-role").value || "primary_checking",
    color: $("#env-color").value,
    target_cents: targetVal ? dollarsToCents(targetVal) : null,
    target_date: $("#env-target-date").value || null,
    due_day: $("#env-has-due").checked ? calendars["env-calendar"].day : null,
  };
  if (!id && initialVal) {
    payload.initial_amount_cents = dollarsToCents(initialVal);
  }
  let newGoalId = null;
  submit.disabled = true;
  try {
    if (id) {
      await api(`/api/envelopes/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      showBanner(`Updated ${payload.name}.`, "success");
    } else {
      const created = await api("/api/envelopes", {
        method: "POST",
        body: JSON.stringify({ ...payload, request_id: requestId }),
      });
      if (!created.id) throw new Error("Could not confirm goal creation. Retry Save.");
      newGoalId = created.id;
      showBanner(`Created ${payload.name}.`, "success");
    }
    const dialog = $("#envelope-dialog");
    const stillOpen = dialog.open && form.dataset.requestId === requestId;
    if (stillOpen) dialog.close();
    await refreshAll();
    if (newGoalId && stillOpen && form.dataset.requestId === requestId) {
      openScheduleModal(getEnvelopeById(newGoalId), { justCreated: true });
    }
  } catch (err) {
    showBanner(err.message, "error");
  } finally {
    if (form.dataset.requestId === requestId) submit.disabled = false;
  }
});

$("#btn-archive-envelope").addEventListener("click", async () => {
  const id = $("#env-id").value;
  if (!id) return;
  try {
    await api(`/api/envelopes/${encodeURIComponent(id)}`, { method: "DELETE" });
    $("#envelope-dialog").close();
    window.location.hash = "goals";
    showBanner("Goal archived and remaining funds returned to Safe-to-Spend.", "success");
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

$("#activity-search").addEventListener("input", () => {
  window.clearTimeout(loadActivity._typing);
  loadActivity._typing = window.setTimeout(loadActivity, 250);
});
for (const key of ["goal", "date", "direction"]) {
  $(ACTIVITY_FILTERS[key]).addEventListener("change", () => loadActivity());
}
$("#activity-clear").addEventListener("click", () => {
  setActivityFilters();
  loadActivity();
});
$("#activity-more").addEventListener("click", () => loadActivity({ more: true }));

showRoute();
refreshAll().catch((err) => showBanner(err.message, "error"));
