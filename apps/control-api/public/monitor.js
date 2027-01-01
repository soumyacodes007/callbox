import { button, busy, clock, copyable, field, h, icon, isOn, openDialog, patch, player, popover, sheet, slider, toast, toggle, wait } from "./ui.js";

const STORAGE_KEY = "agentphone.monitor.token";
const THEME_KEY = "agentphone.monitor.theme";
const POLL_MS = 15_000;
const LATE_MS = 30_000;
const OPEN = ["scheduled", "dialing", "ringing", "in_progress", "transferring"];
const TALKING = ["in_progress", "transferring"];
const STATUS = {
  scheduled: "Scheduled",
  dialing: "Dialing",
  ringing: "Ringing",
  in_progress: "On call",
  transferring: "Transferring",
  transferred: "Transferred",
  ended: "Ended",
  failed: "Failed",
};
const OUTCOMES = {
  goal_met: "Goal met",
  goal_not_met: "Goal not met",
  message_taken: "Message taken",
  transferred: "Transferred",
  no_answer: "No answer",
  voicemail: "Voicemail",
  other: "Other",
};
const RULES = {
  blocklist: { label: "Block", hint: "Hang up on these callers." },
  vip_bypass: { label: "Put through", hint: "Connect these callers to you at once." },
  ai_screen: { label: "Screen", hint: "The voice agent asks who is calling and why." },
  always_forward: { label: "Forward everyone", hint: "Send every call to another number." },
  schedule_window: { label: "Schedule", hint: "" },
};
const TRUST = { outbound_only: "Calls you place", owner_only: "Calls from you, after the PIN", all: "All calls" };
const SPEAKERS = { agent: "Assistant", caller: "Other person" };

const $ = (id) => document.getElementById(id);
const state = {
  token: sessionStorage.getItem(STORAGE_KEY),
  view: "calls",
  tab: "live",
  selected: null,
  calls: null,
  callsError: null,
  detail: null,
  detailAt: 0,
  requests: [],
  latency: new Map(),
  room: null,
  mode: null,
  microphone: null,
  player: null,
  skew: 0,
  numbers: [],
  servers: [],
};
let session = null;

const now = () => Date.now() + state.skew;
const other = (call) => (call.direction === "inbound" ? call.from : call.to);
const list = (text) =>
  text
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
const timeOf = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const whenOf = (iso) => new Date(iso).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const phoneField = (props = {}) => h("input", { type: "tel", placeholder: "+919876543210", autocomplete: "off", required: true, ...props });

function dayOf(iso) {
  const day = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (day.toDateString() === today.toDateString()) return "Today";
  if (day.toDateString() === yesterday.toDateString()) return "Yesterday";
  return day.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
}

async function request(path, init = {}) {
  const response = await fetch(path, {
    ...init,
    headers: { authorization: `Bearer ${state.token}`, ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers },
  });
  if (response.ok) return response;
  const body = await response.json().catch(() => ({}));
  const issue = body.error?.details?.issues?.[0];
  const error = new Error(issue ? `${issue.path}: ${issue.message}` : (body.error?.message ?? `HTTP ${response.status}`));
  error.status = response.status;
  throw error;
}

async function api(path, method = "GET", body = undefined) {
  const response = await request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const date = Date.parse(response.headers.get("date") ?? "");
  if (date) state.skew = Math.abs(date - Date.now()) > 2000 ? date - Date.now() : 0;
  return response.json();
}

const secondsOf = (call, fetchedAt) => (call.durationSec ?? 0) + (TALKING.includes(call.status) && call.answeredAt ? (now() - fetchedAt) / 1000 : 0);

function statusNode(call) {
  const tone = TALKING.includes(call.status) ? "live" : call.status === "failed" ? "bad" : undefined;
  const label = call.takenOverAt && TALKING.includes(call.status) ? "You took over" : STATUS[call.status];
  return h("span", { class: "status", "data-tone": tone }, label);
}

const rows = new Map();
let listReady = false;

function callRow(call) {
  let row = rows.get(call.callId);
  if (!row) {
    row = h("button", { type: "button", class: `call ${listReady ? "enter" : ""}`, onclick: () => go(`calls/${call.callId}`) });
    rows.set(call.callId, row);
  }
  const live = OPEN.includes(call.status);
  const time = h("time", {}, live ? "" : timeOf(call.createdAt));
  patch(row, [call.status, call.summary, call.takenOverAt, call.scheduledAt], () => [
    icon(call.direction === "inbound" ? "in" : "out"),
    h("strong", {}, other(call), h("span", { class: "sr" }, call.direction === "inbound" ? ", incoming" : ", outgoing")),
    time,
    h(
      "span",
      { class: "line" },
      call.status === "scheduled" ? `Scheduled for ${whenOf(call.scheduledAt)}` : live || !call.summary ? statusNode(call) : call.summary,
    ),
  ]);
  row.setAttribute("aria-current", String(call.callId === state.selected));
  return row;
}

function visibleCalls() {
  const term = $("filter").value.trim().toLowerCase();
  return (state.calls ?? []).filter(
    (call) =>
      OPEN.includes(call.status) === (state.tab === "live") && (!term || `${call.from} ${call.to} ${call.summary ?? ""} ${STATUS[call.status]}`.toLowerCase().includes(term)),
  );
}

function renderCalls() {
  const live = (state.calls ?? []).filter((call) => TALKING.includes(call.status) || ["dialing", "ringing"].includes(call.status)).length;
  $("live-count").textContent = live || "";
  const box = $("call-list");
  if (state.callsError) {
    return patch(box, state.callsError, () =>
      h("div", { class: "empty" }, h("strong", {}, "Calls did not load"), state.callsError, button({ label: "Try again", failure: "Could not load calls", run: refreshCalls })),
    );
  }
  if (!state.calls) return patch(box, "loading", () => Array.from({ length: 6 }, () => h("div", { class: "bone" })));
  const calls = visibleCalls();
  if (!calls.length) {
    const filtered = Boolean($("filter").value.trim());
    return patch(box, ["empty", state.tab, filtered], () =>
      h(
        "div",
        { class: "empty" },
        h("strong", {}, filtered ? "No matching calls" : state.tab === "live" ? "No live calls" : "No past calls"),
        filtered ? "Try another number or word." : state.tab === "live" ? "Calls appear here when they start." : "Finished calls stay here.",
      ),
    );
  }
  const items = [];
  let day = null;
  for (const call of calls) {
    const label = state.tab === "history" ? dayOf(call.createdAt) : null;
    if (label !== day) items.push((day = label));
    items.push(call.callId);
  }
  const nodes = calls.map(callRow);
  patch(box, items, () => items.map((item) => nodes[calls.findIndex((call) => call.callId === item)] ?? h("div", { class: "day" }, item)));
  for (const call of calls) rows.get(call.callId).classList.toggle("enter", listReady && rows.get(call.callId).classList.contains("enter"));
  listReady = true;
  tick();
}

function renderWelcome() {
  patch($("detail"), ["welcome", state.calls?.length === 0], () =>
    h(
      "div",
      { class: "empty" },
      h("strong", {}, state.calls?.length === 0 ? "Place your first call" : "Select a call"),
      state.calls?.length === 0 ? "Call your own phone to hear how it sounds." : "Its transcript and controls open here.",
      h(
        "dl",
        { class: "keys" },
        ...[
          ["C", "New call"],
          ["J  K", "Next or previous call"],
          ["/", "Filter calls"],
          ["Ctrl K", "Search and commands"],
        ].flatMap(([key, text]) => [h("dt", {}, ...key.split("  ").flatMap((part) => [h("kbd", {}, part), " "])), h("dd", {}, text)]),
      ),
    ),
  );
}

function buildCallView() {
  const note = h("input", { type: "text", maxlength: "1000", placeholder: "Private note to the assistant", "aria-label": "Private note to the assistant", autocomplete: "off" });
  const send = h("button", { type: "submit", class: "btn primary", "aria-label": "Send note", disabled: true }, icon("send"));
  const form = h("form", {}, note, send);
  const callId = state.selected;
  note.addEventListener("input", () => (send.disabled = !note.value.trim()));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = note.value.trim();
    if (!text) return;
    try {
      await busy(send, () => api(`/v1/calls/${callId}/whisper`, "POST", { text }));
      note.value = "";
      send.disabled = true;
      await refreshDetail();
    } catch (error) {
      toast(`Could not send the note: ${error.message}`, "bad");
    }
  });
  const parts = {
    callId,
    head: h("div", { class: "who" }),
    meta: h("div"),
    time: h("span", { class: "num" }),
    actions: h("div", { class: "call-actions" }),
    result: h("div", { class: "result" }),
    recording: h("div"),
    turns: h("ol", { class: "turns" }),
    onAir: h("div", { class: "on-air", role: "status", hidden: true }),
    composer: h("div", { class: "composer", hidden: true }, form),
    props: h("aside", { class: "props", "aria-label": "Call details" }),
    shown: [],
    first: true,
    stick: true,
  };
  parts.scroll = h("div", { class: "scroll", tabindex: "-1" }, h("div", { class: "scroll-inner" }, parts.result, parts.recording, parts.turns));
  parts.latest = h("button", { type: "button", class: "btn small latest", onclick: () => parts.scroll.scrollTo({ top: parts.scroll.scrollHeight, behavior: "smooth" }) }, icon("down"), "Latest");
  const live = () => OPEN.includes(state.detail?.status);
  let height = 0;
  parts.scroll.addEventListener("scroll", () => {
    if (parts.scroll.clientHeight === height) parts.stick = atEnd(parts);
    parts.latest.toggleAttribute("data-show", !parts.stick && live());
  });
  new ResizeObserver(() => {
    height = parts.scroll.clientHeight;
    if (parts.stick && live()) parts.scroll.scrollTop = parts.scroll.scrollHeight;
  }).observe(parts.scroll);
  parts.node = h(
    "article",
    { class: "call-view" },
    h(
      "header",
      { class: "call-head" },
      h("button", { type: "button", class: "icon-btn back", "aria-label": "Back to calls", onclick: () => go("calls") }, icon("back")),
      parts.head,
      parts.actions,
    ),
    h("div", { class: "talk" }, parts.scroll, parts.latest, parts.composer, parts.onAir),
    parts.props,
  );
  return parts;
}

const atEnd = ({ scroll }) => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
let view = null;

function renderTurns(detail) {
  const { shown, turns, stick } = view;
  detail.transcript.slice(shown.length).forEach((turn) => {
    const previous = shown.at(-1)?.speaker;
    const spoken = turn.speaker === "agent" || turn.speaker === "caller";
    const kind = `turn ${spoken ? turn.speaker : "note"} ${previous === turn.speaker ? "same" : ""} ${view.first ? "" : "enter"}`;
    turns.append(
      h("li", { class: kind }, spoken && h("span", { class: "by" }, `${SPEAKERS[turn.speaker]}, ${timeOf(turn.ts)}`), h("span", { class: "text", title: whenOf(turn.ts) }, turn.text)),
    );
    shown.push(turn);
  });
  if (stick && OPEN.includes(detail.status)) view.scroll.scrollTo({ top: view.scroll.scrollHeight, behavior: view.first ? "instant" : "smooth" });
  view.first = false;
}

const valueText = (value) => (value === true ? "Yes" : value === false ? "No" : value === null ? "Not settled" : typeof value === "object" ? JSON.stringify(value) : String(value));
const sentence = (text) => text.replace(/^./, (first) => first.toUpperCase());
const nameText = (name) => sentence(name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase());

function resultNodes(detail) {
  const { summary, outcome } = detail;
  const section = (title, ...children) => h("section", {}, title && h("h2", {}, title), ...children);
  const facts = outcome?.result && typeof outcome.result === "object" ? Object.entries(outcome.result) : [];
  return [
    summary && section("Summary", h("p", { class: "summary" }, summary)),
    outcome?.messages?.length &&
      section(
        "Messages",
        ...outcome.messages.map((message) =>
          h(
            "div",
            { class: "message" },
            h("div", { class: "from" }, h("span", {}, message.callerName || "Unknown caller"), message.callbackNumber && copyable(message.callbackNumber), message.urgent && h("span", { class: "urgent" }, "Urgent")),
            h("p", {}, message.message),
          ),
        ),
      ),
    outcome?.actionItems?.length && section("To do", h("ul", {}, ...outcome.actionItems.map((item) => h("li", {}, String(item))))),
    (facts.length || outcome?.resultError) &&
      section(
        "Result",
        outcome.resultError && h("p", { class: "form-error" }, outcome.resultError),
        h(
          "div",
          {},
          ...facts.map(([name, value]) => {
            const quotes = outcome.citations?.[name] ?? [];
            return h(
              "div",
              { class: "fact" },
              h("span", { class: "muted" }, nameText(name)),
              h(
                "div",
                {},
                valueText(value),
                quotes.length > 0 &&
                  h("details", {}, h("summary", {}, "Where this came from"), ...quotes.map((quote) => h("blockquote", {}, `${SPEAKERS[quote.speaker] ?? "Call"}: ${quote.text}`))),
              ),
            );
          }),
        ),
      ),
  ];
}

function propNodes(detail, latency) {
  const cause = detail.carrierCdr?.hangupCause;
  const row = (name, value, className) => value && h("div", { class: className }, h("dt", {}, name), h("dd", {}, value));
  return h(
    "dl",
    {},
    row("Goal", detail.goal, "goal"),
    row("From", copyable(detail.from)),
    row("To", copyable(detail.to)),
    detail.direction === "inbound" && row("Caller", detail.ownerVerified ? "You, verified" : detail.callerTrust === "owner" ? "Your number, not verified" : "Not verified"),
    row("Started", whenOf(detail.createdAt)),
    detail.scheduledAt && row("Scheduled", whenOf(detail.scheduledAt)),
    row("Outcome", OUTCOMES[detail.outcome?.outcome]),
    row("Sent to", detail.transferredTo && copyable(detail.transferredTo)),
    row("Ended", detail.endReason && sentence(detail.endReason)),
    row("Carrier", cause && nameText(String(cause))),
    row("Reply time", latency && `${(latency / 1000).toFixed(1)} s`),
    row("Cost", typeof detail.carrierCostInr === "number" && `₹${detail.carrierCostInr.toFixed(2)}`),
  );
}

function actionNodes(detail) {
  const { callId, status } = detail;
  const talking = status === "in_progress";
  const act = (path, body) => api(`/v1/calls/${callId}/${path}`, "POST", body);
  return [
    talking && detail.liveAudio && !state.room && button({ label: "Listen", symbol: "listen", failure: "Could not listen", run: () => join("listen") }),
    talking && detail.liveAudio && state.mode !== "takeover" && button({ label: detail.takenOverAt ? "Rejoin" : "Take over", symbol: "mic", failure: "Could not open the dialog", run: askTakeover }),
    state.room && (state.mode === "takeover"
      ? button({ label: "Leave", confirm: "End the call?", failure: "Could not leave", run: leave })
      : button({ label: "Stop listening", failure: "Could not leave", run: leave })),
    talking && !detail.takenOverAt && h("button", { type: "button", class: "btn", onclick: (event) => openKeypad(event.currentTarget, act) }, icon("keypad"), "Keypad"),
    talking && h("button", { type: "button", class: "btn", onclick: (event) => openTransfer(event.currentTarget, act) }, icon("transfer"), "Transfer"),
    OPEN.includes(status) &&
      button({
        label: status === "scheduled" ? "Cancel call" : "Hang up",
        kind: "danger",
        confirm: status === "scheduled" ? "Really cancel?" : "End the call?",
        failure: "Could not end the call",
        run: async () => {
          await act("hangup", { reason: "hung up from the call monitor" });
          await leave();
          await Promise.all([refreshCalls(), refreshDetail()]);
        },
      }),
    !OPEN.includes(status) && detail.direction === "outbound" && button({ label: "Call again", symbol: "phone", failure: "Could not open the form", run: async () => newCall({ to: detail.to, goal: detail.goal }) }),
  ];
}

function renderDetail() {
  const { detail } = state;
  if (!state.selected) return renderWelcome();
  if (!view || view.callId !== state.selected) {
    state.player?.stop();
    state.player = null;
    view = buildCallView();
    patch($("detail"), ["call", state.selected], () => view.node);
  }
  if (!detail || detail.callId !== state.selected) return;
  patch(view.head, other(detail), () => [h("h1", {}, copyable(other(detail))), view.meta]);
  patch(view.meta, [detail.status, detail.takenOverAt], () => [statusNode(detail), view.time]);
  patch(view.actions, [detail.status, detail.liveAudio, detail.takenOverAt, state.mode, Boolean(state.room)], () => actionNodes(detail));
  patch(view.props, [detail, state.latency.get(detail.callId)].map((item) => (item?.transcript ? { ...item, transcript: null, durationSec: null } : item)), () =>
    propNodes(detail, state.latency.get(detail.callId)),
  );
  patch(view.result, [detail.summary, detail.outcome], () => resultNodes(detail));
  view.result.hidden = !detail.summary && !detail.outcome;
  if (detail.recordingUrl && !state.player) {
    state.player = player(async () => (await request(`/v1/calls/${detail.callId}/recording`)).blob(), `call-${detail.callId.slice(0, 8)}`);
    view.recording.replaceChildren(state.player.node);
  }
  view.recording.hidden = !detail.recordingUrl;
  renderTurns(detail);
  view.composer.hidden = detail.status !== "in_progress" || Boolean(detail.takenOverAt);
  view.onAir.hidden = !state.room;
  view.onAir.textContent = state.mode === "takeover" ? "You are on the call. The assistant is silent." : "You are listening. Nobody can hear you.";
  tick();
}

function openKeypad(anchor, act) {
  const sent = h("div", { class: "sent", "aria-live": "polite" });
  const press = async (digit, key) => {
    key.dataset.hit = "";
    setTimeout(() => delete key.dataset.hit, 110);
    sent.textContent = (sent.textContent + digit).slice(-12);
    try {
      await act("dtmf", { digits: digit });
    } catch (error) {
      toast(`Could not send ${digit}: ${error.message}`, "bad");
    }
  };
  const keys = new Map([..."123456789*0#"].map((digit) => [digit, h("button", { type: "button", onclick: (event) => void press(digit, event.currentTarget) }, digit)]));
  const pad = popover(anchor, sent, h("div", { class: "pad" }, ...keys.values()));
  pad.addEventListener("keydown", (event) => {
    const key = keys.get(event.key);
    if (key) void press(event.key, key);
  });
  keys.get("1").focus({ preventScroll: true });
}

function openTransfer(anchor, act) {
  const to = phoneField();
  const save = h("button", { type: "submit", class: "btn primary" }, "Transfer call");
  const problem = h("p", { class: "form-error", role: "alert" });
  const form = h("form", {}, field("Send this call to", to, "The assistant leaves and both people are connected."), problem, save);
  const node = popover(anchor, form);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    problem.textContent = "";
    try {
      await busy(save, () => act("transfer", { to: to.value.trim() }));
      node.hidePopover();
      await refreshDetail();
    } catch (error) {
      problem.textContent = error.message;
    }
  });
  to.focus({ preventScroll: true });
}

function requestCard(item) {
  const reply = h("input", { type: "text", class: "input", maxlength: "1000", placeholder: "Add a reply", "aria-label": "Reply", autocomplete: "off" });
  const [yes, no] = { question: ["Yes", "No"], tool: ["Approve", "Decline"], identity: ["It’s me", "Not me"] }[item.kind] ?? ["Yes", "No"];
  const call = state.calls?.find((candidate) => candidate.callId === item.callId);
  const answer = (decision, label, kind) =>
    button({
      label,
      kind,
      failure: "Could not send your answer",
      run: async () => {
        const text = reply.value.trim();
        const result = await api(`/v1/owner-requests/${item.requestId}`, "POST", { decision, ...(text ? { answer: text } : {}) });
        toast(result.delivered ? "Answer sent to the call" : "Answer saved, but the call had already ended", result.delivered ? "ok" : "bad");
        await refreshRequests();
      },
    });
  const args = Object.entries(item.tool?.args ?? {});
  const node = h(
    "article",
    { class: "request", "data-id": item.requestId },
    h(
      "div",
      { class: "request-inner" },
      h(
        "div",
        { class: "request-body" },
        h(
          "div",
          { class: "request-top" },
          h("span", {}, "Waiting for you on "),
          h("button", { type: "button", class: "link", onclick: () => go(`calls/${item.callId}`) }, call ? other(call) : "a live call"),
          h("span", { class: "left num" }),
        ),
        h("p", { class: "request-question" }, item.question),
        args.length > 0 && h("div", {}, ...args.map(([name, value]) => h("div", { class: "fact" }, h("span", { class: "muted" }, nameText(name)), h("span", {}, valueText(value))))),
        h("div", { class: "request-actions" }, item.kind === "identity" ? null : reply, answer("deny", no, ""), answer("approve", yes, "primary")),
      ),
      h("div", { class: "timebar" }),
    ),
  );
  return node;
}

function renderRequests() {
  const box = $("requests");
  const wanted = new Set(state.requests.map((item) => item.requestId));
  for (const node of box.children) {
    if (wanted.has(node.dataset.id) || node.classList.contains("leaving")) continue;
    node.classList.add("leaving");
    node.inert = true;
    setTimeout(() => node.remove(), 340);
  }
  for (const item of state.requests) {
    if (![...box.children].some((node) => node.dataset.id === item.requestId)) box.append(requestCard(item));
  }
  document.title = state.requests.length ? `(${state.requests.length}) Callbox` : "Callbox";
  tick();
}

function tick() {
  for (const call of state.calls ?? []) {
    const time = rows.get(call.callId)?.querySelector("time");
    if (time && TALKING.includes(call.status)) time.textContent = clock(secondsOf(call, state.callsAt));
  }
  if (view && state.detail?.callId === view.callId) {
    const seconds = secondsOf(state.detail, state.detailAt);
    view.time.textContent = seconds || TALKING.includes(state.detail.status) ? clock(seconds) : "";
  }
  for (const item of state.requests) {
    const node = [...$("requests").children].find((candidate) => candidate.dataset.id === item.requestId);
    if (!node) continue;
    const left = Math.max(0, Date.parse(item.expiresAt) - now());
    node.toggleAttribute("data-late", left < LATE_MS);
    node.querySelector(".left").textContent = `${clock(left / 1000)} left`;
    node.querySelector(".timebar").style.transform = `scaleX(${left / (Date.parse(item.expiresAt) - Date.parse(item.createdAt))})`;
    if (!left) void refreshRequests();
  }
}

async function refreshCalls() {
  try {
    state.calls = await api("/v1/calls");
    state.callsAt = now();
    state.callsError = null;
  } catch (error) {
    if (error.status === 401) return signOut("This token does not work any more.");
    if (!state.calls) state.callsError = error.message;
  }
  for (const id of rows.keys()) if (!state.calls?.some((call) => call.callId === id)) rows.delete(id);
  renderCalls();
  if (!state.selected) renderDetail();
}

async function refreshDetail() {
  const callId = state.selected;
  if (!callId) return;
  try {
    const detail = await api(`/v1/calls/${callId}/transcript`);
    if (state.selected !== callId) return;
    state.detail = detail;
    state.detailAt = now();
    renderDetail();
  } catch (error) {
    if (state.selected !== callId || state.detail?.callId === callId) return;
    view = null;
    patch($("detail"), ["error", callId, error.message], () => h("div", { class: "empty" }, h("strong", {}, "This call did not load"), error.message));
  }
}

async function refreshRequests() {
  try {
    state.requests = await api("/v1/owner-requests");
    renderRequests();
  } catch (error) {
    if (error.status !== 401 && !state.offline) toast(`Could not load questions from live calls: ${error.message}`, "bad");
  }
}

const settingRow = (title, lines, ...controls) => h("div", { class: "row" }, h("div", { class: "info" }, h("strong", {}, title), ...lines.filter(Boolean).map((line) => h("p", {}, line))), ...controls);

async function showRows(box, load, build, empty) {
  const node = $(box);
  if (!node.children.length) patch(node, "loading", () => Array.from({ length: 4 }, () => h("div", { class: "bone row-bone" })));
  try {
    const items = await load();
    patch(node, items, () => (items.length ? items.map(build) : h("div", { class: "empty" }, h("strong", {}, empty[0]), empty[1])));
  } catch (error) {
    patch(node, ["error", error.message], () =>
      h("div", { class: "empty" }, h("strong", {}, "This list did not load"), error.message, button({ label: "Try again", failure: "Could not load the list", run: () => showRows(box, load, build, empty) })),
    );
  }
}

const numberName = (id) => state.numbers.find((number) => number.id === id)?.e164 ?? "";

const showRules = () =>
  showRows(
    "rules",
    async () => {
      await loadNumbers();
      return api("/v1/forwarding");
    },
    (rule) => {
      const label = RULES[rule.kind].label;
      const who = rule.matchNumbers.length ? rule.matchNumbers.join(", ") : "Everyone";
      const hours = rule.schedule && `${rule.schedule.start} to ${rule.schedule.end}, ${rule.schedule.timezone}`;
      const row = settingRow(
        label,
        [`${who}${rule.targetNumber ? ` to ${rule.targetNumber}` : ""}`, hours, rule.screeningPrompt, `On ${numberName(rule.numberId)}, order ${rule.priority}`],
        toggle(`the rule “${label}”`, rule.enabled, async (enabled) => {
          const { id: ruleId, ...rest } = rule;
          await api("/v1/forwarding", "PUT", { ...rest, ruleId, enabled });
          row.toggleAttribute("data-off", !enabled);
          void showRules();
        }),
      );
      row.toggleAttribute("data-off", !rule.enabled);
      return row;
    },
    ["No rules yet", "Without rules, the voice agent answers every call."],
  );

const showTools = () =>
  showRows(
    "tools",
    async () => (state.servers = await api("/v1/mcp-servers")),
    (server) => {
      const { name, url, allowedTools, writeTools, trustMode } = server;
      const row = settingRow(
        name,
        [url, allowedTools.length > 0 && `Runs by itself: ${allowedTools.join(", ")}`, writeTools.length > 0 && `Asks you first: ${writeTools.join(", ")}`, `Used in: ${TRUST[trustMode]}`],
        button({
          label: "Remove",
          kind: "danger small",
          confirm: "Remove?",
          failure: `Could not remove ${name}`,
          run: async () => {
            await api(`/v1/mcp-servers/${encodeURIComponent(name)}`, "DELETE");
            await showTools();
          },
        }),
        toggle(name, server.enabled, async (enabled) => {
          await api("/v1/mcp-servers", "PUT", { name, url, allowedTools, writeTools, trustMode, enabled });
          row.toggleAttribute("data-off", !enabled);
          void showTools();
        }),
      );
      row.toggleAttribute("data-off", !server.enabled);
      return row;
    },
    ["No servers connected", "Connect one so the voice agent can look things up during a call."],
  );

const showBlocked = () =>
  showRows(
    "blocked",
    () => api("/v1/do-not-call"),
    (entry) =>
      settingRow(
        entry.number,
        [entry.reason, `Added ${whenOf(entry.createdAt)}`],
        button({
          label: "Remove",
          kind: "danger small",
          confirm: "Allow calls?",
          failure: `Could not remove ${entry.number}`,
          run: async () => {
            await api(`/v1/do-not-call/${encodeURIComponent(entry.number)}`, "DELETE");
            await showBlocked();
          },
        }),
      ),
    ["Nobody is on the list", "Add a number to stop all calls to it."],
  );

const VIEWS = { calls: () => {}, rules: showRules, tools: showTools, blocked: showBlocked };

async function loadNumbers() {
  state.numbers = await api("/v1/numbers");
  patch($("numbers"), state.numbers, () => state.numbers.map((number) => copyable(number.e164)));
}

const choice = (options) => h("select", {}, ...options.map(([value, label]) => h("option", { value }, label)));

async function newCall(start = {}) {
  const to = phoneField({ value: start.to ?? "" });
  const goal = h("textarea", { required: true, maxlength: "2000", placeholder: "Book a table for four on Friday at 8 pm" });
  goal.value = start.goal ?? "";
  const from = choice(state.numbers.map((number) => [number.e164, number.e164]));
  const later = h("input", { type: "datetime-local" });
  const record = toggle("Record the call", false);
  const tools = state.servers.filter((server) => server.enabled).map((server) => [server.name, toggle(server.name, false)]);
  sheet({
    title: "New call",
    body: [
      field("Phone number", to),
      field("Goal", goal, "Say what the call must achieve, in plain words."),
      h("div", { class: "pair" }, field("Call from", from), field("Call later", later)),
      tools.length > 0 && h("div", { class: "choices" }, h("h2", {}, "Tools the voice agent can use"), ...tools.map(([name, control]) => h("div", { class: "check" }, name, control))),
      h("div", { class: "check" }, h("span", {}, "Record the call"), record),
    ].filter(Boolean),
    submit: "Call",
    run: async () => {
      const call = await api("/v1/calls", "POST", {
        to: to.value.trim(),
        goal: goal.value.trim(),
        ...(from.value ? { from: from.value } : {}),
        ...(later.value ? { scheduledAt: new Date(later.value).toISOString() } : {}),
        ...(isOn(record) ? { record: true } : {}),
        mcpServers: tools.filter(([, control]) => isOn(control)).map(([name]) => name),
      });
      setTab("live");
      await refreshCalls();
      go(`calls/${call.callId}`);
      toast(later.value ? `Scheduled for ${whenOf(call.scheduledAt)}` : `Calling ${call.to}`);
    },
  });
  (start.to ? goal : to).focus();
}

function addRule() {
  const number = choice(state.numbers.map((item) => [item.id, item.e164]));
  const kind = choice(Object.entries(RULES).filter(([id]) => id !== "schedule_window").map(([id, rule]) => [id, rule.label]));
  const match = h("input", { type: "text", placeholder: "+919876543210, +919812345678", autocomplete: "off" });
  const target = phoneField();
  const prompt = h("input", { type: "text", maxlength: "2000", placeholder: "Ask for their name and reason" });
  const hint = h("small");
  const matchHint = h("small");
  const fields = { match: field("Callers", match, matchHint), target: field("Send to", target), prompt: field("What to ask", prompt) };
  const adapt = () => {
    hint.textContent = RULES[kind.value].hint;
    const sends = ["vip_bypass", "always_forward"].includes(kind.value);
    fields.match.hidden = kind.value === "always_forward";
    fields.target.hidden = !sends;
    target.required = sends;
    fields.prompt.hidden = kind.value !== "ai_screen";
    match.required = ["blocklist", "vip_bypass"].includes(kind.value);
    matchHint.textContent = `Separate numbers with commas.${match.required ? "" : " Leave empty for everyone."}`;
  };
  kind.addEventListener("change", adapt);
  adapt();
  sheet({
    title: "Add rule",
    body: [field("What to do", kind, hint), ...Object.values(fields), field("On number", number)],
    submit: "Add rule",
    run: async () => {
      const shown = (name, value) => (fields[name].hidden ? "" : value.trim());
      await api("/v1/forwarding", "PUT", {
        numberId: number.value,
        kind: kind.value,
        matchNumbers: list(shown("match", match.value)),
        targetNumber: shown("target", target.value) || null,
        screeningPrompt: shown("prompt", prompt.value) || null,
      });
      await showRules();
    },
  });
}

function addTool() {
  const name = h("input", { type: "text", required: true, maxlength: "48", placeholder: "calendar", autocomplete: "off" });
  const url = h("input", { type: "url", required: true, placeholder: "https://mcp.example.com/mcp", autocomplete: "off" });
  const auth = h("input", { type: "password", placeholder: "Bearer …", autocomplete: "off" });
  const reads = h("input", { type: "text", placeholder: "list_events", autocomplete: "off" });
  const writes = h("input", { type: "text", placeholder: "create_event", autocomplete: "off" });
  const trust = choice(Object.entries(TRUST));
  sheet({
    title: "Connect server",
    text: "Use the address of a Streamable HTTP MCP server.",
    body: [
      field("Name", name),
      field("Address", url),
      field("Authorization header", auth, "Stored encrypted. Leave empty if the server needs none."),
      field("Tools that run by themselves", reads, "Only tools that the server marks read-only. Separate names with commas."),
      field("Tools that ask you first", writes),
      field("Used in", trust),
    ],
    submit: "Connect",
    run: async () => {
      await api("/v1/mcp-servers", "PUT", {
        name: name.value.trim(),
        url: url.value.trim(),
        ...(auth.value.trim() ? { authHeader: auth.value.trim() } : {}),
        allowedTools: list(reads.value),
        writeTools: list(writes.value),
        trustMode: trust.value,
      });
      await showTools();
    },
  });
}

function addBlocked() {
  const number = phoneField();
  const reason = h("input", { type: "text", maxlength: "300", autocomplete: "off" });
  sheet({
    title: "Add number",
    body: [field("Phone number", number), field("Reason", reason, "Optional. Only you see it.")],
    submit: "Add number",
    run: async () => {
      await api("/v1/do-not-call", "POST", { number: number.value.trim(), reason: reason.value.trim() });
      await showBlocked();
    },
  });
}

function openPalette() {
  const commands = [
    ["phone", "New call", "C", () => newCall()],
    ["phone", "Go to calls", "", () => go("calls")],
    ["rules", "Go to call rules", "", () => go("rules")],
    ["tools", "Go to tools", "", () => go("tools")],
    ["ban", "Go to do not call", "", () => go("blocked")],
    ["theme", "Switch theme", "", switchTheme],
    ...(state.calls ?? []).map((call) => [call.direction === "inbound" ? "in" : "out", other(call), `${STATUS[call.status]}, ${dayOf(call.createdAt)} ${timeOf(call.createdAt)}`, () => go(`calls/${call.callId}`)]),
  ];
  const input = h("input", { type: "text", placeholder: "Search calls or type a command", "aria-label": "Search calls or type a command", role: "combobox", "aria-expanded": "true", "aria-controls": "palette-list", autocomplete: "off" });
  const box = h("ul", { id: "palette-list", role: "listbox" });
  let found = [];
  let at = 0;
  const choose = (command) => {
    node.close();
    command?.[3]();
  };
  const mark = () => {
    [...box.children].forEach((item, index) => item.setAttribute("aria-selected", String(index === at)));
    box.children[at]?.scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", `palette-${at}`);
  };
  const show = () => {
    const term = input.value.trim().toLowerCase();
    found = commands.filter(([, label]) => label.toLowerCase().includes(term)).slice(0, 30);
    at = 0;
    box.replaceChildren(
      ...(found.length
        ? found.map((command, index) =>
            h("li", { role: "option", id: `palette-${index}`, onclick: () => choose(command), onpointermove: () => at !== index && ((at = index), mark()) }, icon(command[0]), h("span", {}, command[1]), h("span", {}, command[2])),
          )
        : [h("div", { class: "empty" }, "Nothing matches")]),
    );
    mark();
  };
  input.addEventListener("input", show);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") return event.preventDefault(), choose(found[at]);
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step || !found.length) return;
    event.preventDefault();
    at = (at + step + found.length) % found.length;
    mark();
  });
  const node = openDialog("palette", input, box);
  show();
  input.focus();
}

async function askTakeover() {
  sheet({
    title: "Take over this call?",
    text: "The assistant stops talking and you speak to the other person through this browser. When you leave, the call ends.",
    submit: "Take over",
    run: () => join("takeover"),
  });
}

async function join(mode) {
  let microphone = null;
  try {
    if (mode === "takeover") microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (state.room) await leave();
    const grant = await api(`/v1/calls/${state.selected}/${mode === "takeover" ? "takeover" : "monitor"}`, "POST");
    const { Room, RoomEvent, Track } = window.LivekitClient;
    const room = new Room();
    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind !== Track.Kind.Audio) return;
      const element = track.attach();
      element.className = "livekit-audio";
      document.body.append(element);
    });
    room.on(RoomEvent.Disconnected, () => {
      if (state.room === room) resetRoom();
    });
    await room.connect(grant.url, grant.token);
    await room.startAudio();
    if (mode === "takeover") await room.localParticipant.publishTrack(microphone.getAudioTracks()[0], { source: Track.Source.Microphone });
    state.room = room;
    state.mode = mode;
    state.microphone = microphone;
  } catch (error) {
    microphone?.getTracks().forEach((track) => track.stop());
    throw error;
  }
  await refreshDetail();
}

function resetRoom() {
  document.querySelectorAll("audio.livekit-audio").forEach((element) => element.remove());
  state.microphone?.getTracks().forEach((track) => track.stop());
  state.microphone = null;
  state.room = null;
  state.mode = null;
  if (state.detail) renderDetail();
}

async function leave() {
  const { room } = state;
  if (!room) return;
  resetRoom();
  await room.disconnect();
  await refreshDetail();
}

const go = (path) => {
  if (location.hash === `#${path}`) route();
  else location.hash = path;
};

function route() {
  if (!state.token) return;
  const [name, callId] = location.hash.slice(1).split("/");
  state.view = name in VIEWS ? name : "calls";
  for (const key of Object.keys(VIEWS)) $(`view-${key}`).hidden = key !== state.view;
  for (const item of $("nav").children) item.setAttribute("aria-current", item.dataset.view === state.view ? "page" : "false");
  moveNav();
  void VIEWS[state.view]();
  if (state.view !== "calls") return;
  const next = callId || null;
  if (next !== state.selected && state.mode === "takeover") {
    if (next) toast("Leave the call you took over first", "bad");
    history.replaceState(null, "", `#calls/${state.selected}`);
  } else if (next !== state.selected) {
    if (state.room) void leave();
    state.selected = next;
    state.detail = null;
    const call = state.calls?.find((candidate) => candidate.callId === next);
    if (call) setTab(OPEN.includes(call.status) ? "live" : "history");
    if (!next) view = null;
    renderDetail();
    void refreshDetail();
  }
  $("view-calls").toggleAttribute("data-open", Boolean(state.selected));
  renderCalls();
  requestAnimationFrame(moveTabs);
}

function setTab(tab) {
  state.tab = tab;
  for (const item of $("tabs").children) item.setAttribute("aria-selected", String(item.dataset.tab === tab));
  moveTabs();
  renderCalls();
}

function connection(online) {
  state.offline = !online;
  const node = $("connection");
  node.dataset.tone = online ? "live" : "warn";
  node.textContent = online ? "Connected" : "Reconnecting";
}

function soon(work) {
  let timer = null;
  return () => {
    timer ??= setTimeout(() => {
      timer = null;
      void work();
    }, 120);
  };
}

async function follow(signal) {
  const calls = soon(refreshCalls);
  const detail = soon(refreshDetail);
  const requests = soon(refreshRequests);
  let lastSeq = null;
  let retry = 1000;
  while (!signal.aborted) {
    try {
      const response = await request("/v1/events", { signal, headers: lastSeq === null ? {} : { "last-event-id": String(lastSeq) } });
      connection(true);
      retry = 1000;
      calls();
      detail();
      requests();
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        buffer += part.value;
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop();
        for (const block of blocks) {
          const data = block.split("\n").find((line) => line.startsWith("data: "));
          if (!data) continue;
          const event = JSON.parse(data.slice(6));
          lastSeq = event.seq ?? lastSeq;
          if (event.type === "voice.latency") state.latency.set(event.callId, event.data.ms);
          if (event.type !== "call.turn" && event.type !== "voice.latency") {
            calls();
            requests();
          }
          if (event.callId === state.selected) detail();
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 401) return signOut("This token does not work any more.");
    }
    connection(false);
    await wait(retry);
    retry = Math.min(retry * 2, 15_000);
  }
}

function signOut(reason = "") {
  session?.abort();
  session = null;
  void leave();
  state.player?.stop();
  sessionStorage.removeItem(STORAGE_KEY);
  Object.assign(state, { token: null, selected: null, calls: null, callsError: null, detail: null, requests: [], player: null, numbers: [], servers: [] });
  rows.clear();
  listReady = false;
  view = null;
  history.replaceState(null, "", location.pathname);
  for (const id of ["requests", "rules", "tools", "blocked", "numbers", "detail", "call-list"]) patch($(id), null, () => []);
  document.title = "Callbox";
  $("app").hidden = true;
  $("sign-in").hidden = false;
  $("sign-in-error").textContent = reason;
  $("token").focus();
}

function start() {
  session = new AbortController();
  const { signal } = session;
  $("sign-in").hidden = true;
  $("app").hidden = false;
  setTab("live");
  route();
  void refreshCalls().then(() => {
    const open = state.calls?.find((call) => call.callId === state.selected);
    if (open) setTab(OPEN.includes(open.status) ? "live" : "history");
    else if (!state.selected && state.calls?.length && !visibleCalls().length) setTab("history");
  });
  void loadNumbers().catch((error) => toast(`Could not load your numbers: ${error.message}`, "bad"));
  void api("/v1/mcp-servers").then((servers) => (state.servers = servers), () => {});
  void follow(signal);
  const timers = [
    setInterval(tick, 1000),
    setInterval(() => {
      void refreshCalls();
      void refreshDetail();
      void refreshRequests();
    }, POLL_MS),
  ];
  signal.addEventListener("abort", () => timers.forEach(clearInterval));
}

function switchTheme() {
  const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "light" : "dark";
  localStorage.setItem(THEME_KEY, document.documentElement.dataset.theme);
  dispatchEvent(new Event("resize"));
}

const moveNav = slider($("nav"));
const moveTabs = slider($("tabs"));
if (localStorage.getItem(THEME_KEY)) document.documentElement.dataset.theme = localStorage.getItem(THEME_KEY);

$("sign-in").addEventListener("submit", async (event) => {
  event.preventDefault();
  const card = event.currentTarget.firstElementChild;
  state.token = $("token").value.trim();
  $("sign-in-error").textContent = "";
  try {
    await busy($("sign-in-submit"), () => api("/v1/calls?active=true"));
    sessionStorage.setItem(STORAGE_KEY, state.token);
    $("token").value = "";
    start();
  } catch (error) {
    state.token = null;
    $("sign-in-error").textContent = error.message;
    card.classList.remove("shake");
    requestAnimationFrame(() => card.classList.add("shake"));
  }
});
$("sign-out").addEventListener("click", () => (state.mode === "takeover" ? toast("Leave the call you took over first", "bad") : signOut()));
$("theme").addEventListener("click", switchTheme);
$("new-call").addEventListener("click", () => newCall());
$("open-palette").addEventListener("click", openPalette);
$("add-rule").addEventListener("click", addRule);
$("add-tool").addEventListener("click", addTool);
$("add-blocked").addEventListener("click", addBlocked);
$("filter").addEventListener("input", renderCalls);
$("nav").addEventListener("click", (event) => {
  const item = event.target.closest("button");
  if (item) go(item.dataset.view);
});
$("tabs").addEventListener("click", (event) => {
  const item = event.target.closest("button");
  if (item) setTab(item.dataset.tab);
});
addEventListener("hashchange", route);
addEventListener("beforeunload", (event) => state.mode === "takeover" && event.preventDefault());
addEventListener("keydown", (event) => {
  if (!session || document.querySelector("dialog[open], .pop:popover-open")) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") return event.preventDefault(), openPalette();
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target.matches("input, textarea, select")) return void (event.key === "Escape" && event.target.blur());
  const step = { j: 1, k: -1 }[event.key];
  if (step && state.view === "calls") {
    const calls = visibleCalls();
    const at = calls.findIndex((call) => call.callId === state.selected);
    const next = calls[at < 0 ? 0 : Math.max(0, Math.min(calls.length - 1, at + step))];
    if (next) go(`calls/${next.callId}`);
    rows.get(next?.callId)?.scrollIntoView({ block: "nearest" });
  } else if (event.key === "c") {
    event.preventDefault();
    void newCall();
  } else if (event.key === "/" && state.view === "calls") {
    event.preventDefault();
    $("filter").focus();
  }
});

if (state.token) start();
else $("sign-in").hidden = false;
