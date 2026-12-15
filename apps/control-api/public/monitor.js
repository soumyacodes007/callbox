const storageKey = "agentphone.monitor.token";
const $ = (id) => document.getElementById(id);
const state = { token: sessionStorage.getItem(storageKey), selected: null, room: null, mode: null, timers: [] };

function notice(text) {
  $("notice").textContent = text ?? "";
}

async function api(path, init = {}) {
  const response = await fetch(path, {
    ...init,
    headers: { authorization: `Bearer ${state.token}`, ...(init.body ? { "content-type": "application/json" } : {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error?.message ?? `HTTP ${response.status}`);
  return body;
}

const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
const other = (call) => (call.direction === "inbound" ? call.from : call.to);

const rows = new Map();

function row(callId) {
  if (!rows.has(callId)) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    const who = document.createElement("strong");
    const meta = document.createElement("span");
    meta.className = "meta";
    button.append(who, document.createElement("br"), meta);
    button.addEventListener("click", () => select(callId));
    item.append(button);
    rows.set(callId, { item, button, who, meta });
  }
  return rows.get(callId);
}

function renderCalls(calls) {
  const list = $("calls");
  const items = calls.map((call) => {
    const { item, button, who, meta } = row(call.callId);
    button.setAttribute("aria-current", String(call.callId === state.selected));
    who.textContent = other(call);
    meta.textContent = ` ${call.direction} · ${call.takenOverAt ? "taken over" : call.status} · ${clock(call.durationSec)}`;
    return item;
  });
  for (const id of rows.keys()) if (!calls.some((call) => call.callId === id)) rows.delete(id);
  if (items.length !== list.children.length || items.some((item, index) => list.children[index] !== item)) list.replaceChildren(...items);
  $("no-calls").hidden = calls.length > 0;
}

function renderDetail(detail) {
  $("detail-heading").textContent = detail.direction === "inbound" ? `From ${detail.from}` : `To ${detail.to}`;
  $("detail-meta").textContent = `${detail.status}${detail.takenOverAt ? " · taken over" : ""} · ${clock(detail.durationSec ?? 0)}`;
  const active = detail.status === "in_progress";
  $("listen").disabled = !active || Boolean(state.room);
  $("takeover").disabled = !active || state.mode === "takeover";
  $("takeover").textContent = detail.takenOverAt && state.mode !== "takeover" ? "Rejoin as speaker" : "Take over";
  $("hangup").disabled = !active;
  $("transcript").replaceChildren(
    ...detail.transcript.map((turn) => {
      const item = document.createElement("li");
      const speaker = document.createElement("span");
      speaker.className = "speaker";
      speaker.textContent = turn.speaker;
      const text = document.createElement("span");
      text.textContent = turn.text;
      item.append(speaker, text);
      return item;
    }),
  );
}

async function refreshCalls() {
  try {
    renderCalls(await api("/v1/calls?active=true"));
  } catch (error) {
    notice(`Could not load calls: ${error.message}`);
  }
}

async function refreshDetail() {
  if (!state.selected) return;
  try {
    renderDetail(await api(`/v1/calls/${state.selected}/transcript`));
  } catch (error) {
    notice(`Could not load the call: ${error.message}`);
  }
}

async function select(callId) {
  if (state.room && state.selected !== callId) await leave(false);
  state.selected = callId;
  $("detail").hidden = false;
  await Promise.all([refreshCalls(), refreshDetail()]);
}

async function join(mode) {
  if (
    mode === "takeover" &&
    !confirm("The assistant will stop talking and you will speak to the caller through this browser. Leaving afterwards hangs up the call.")
  )
    return;
  notice("");
  let microphone = null;
  try {
    if (mode === "takeover") {
      microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    if (state.room) await leave(false);
    const grant = await api(`/v1/calls/${state.selected}/${mode === "takeover" ? "takeover" : "monitor"}`, { method: "POST" });
    const { Room, RoomEvent, Track } = window.LivekitClient;
    const room = new Room();
    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === Track.Kind.Audio) document.body.append(track.attach());
    });
    room.on(RoomEvent.Disconnected, () => {
      if (state.room === room) resetRoom();
    });
    await room.connect(grant.url, grant.token);
    await room.startAudio();
    if (mode === "takeover") {
      const [track] = microphone.getAudioTracks();
      await room.localParticipant.publishTrack(track, { source: Track.Source.Microphone });
    }
    state.room = room;
    state.mode = mode;
    $("leave").hidden = false;
    $("live").textContent = mode === "takeover" ? "You are on the call. The assistant is silent." : "Listening. The caller cannot hear you.";
  } catch (error) {
    microphone?.getTracks().forEach((track) => track.stop());
    notice(`Could not ${mode === "takeover" ? "take over" : "listen"}: ${error.message}`);
  }
  await refreshDetail();
}

function resetRoom() {
  document.querySelectorAll("audio").forEach((element) => element.remove());
  state.room = null;
  state.mode = null;
  $("leave").hidden = true;
  $("live").textContent = "";
}

async function leave(ask = true) {
  if (!state.room) return;
  if (ask && state.mode === "takeover" && !confirm("Leaving hangs up the call. Leave?")) return;
  const room = state.room;
  resetRoom();
  await room.disconnect();
  await refreshDetail();
}

async function hangUp() {
  if (!confirm("Hang up this call?")) return;
  notice("");
  try {
    await api(`/v1/calls/${state.selected}/hangup`, { method: "POST", body: JSON.stringify({ reason: "hung up from the call monitor" }) });
    await leave(false);
  } catch (error) {
    notice(`Could not hang up: ${error.message}`);
  }
  await Promise.all([refreshCalls(), refreshDetail()]);
}

function start() {
  const signedIn = Boolean(state.token);
  $("sign-in").hidden = signedIn;
  $("sign-out").hidden = !signedIn;
  document.querySelector("main").hidden = !signedIn;
  state.timers.forEach(clearInterval);
  state.timers = [];
  if (!signedIn) return;
  void refreshCalls();
  state.timers.push(setInterval(refreshCalls, 3000), setInterval(refreshDetail, 1500));
}

$("sign-in").addEventListener("submit", (event) => {
  event.preventDefault();
  state.token = $("token").value.trim();
  $("token").value = "";
  sessionStorage.setItem(storageKey, state.token);
  start();
});
$("sign-out").addEventListener("click", async () => {
  await leave(false);
  sessionStorage.removeItem(storageKey);
  state.token = null;
  state.selected = null;
  $("detail").hidden = true;
  start();
});
$("listen").addEventListener("click", () => join("listen"));
$("takeover").addEventListener("click", () => join("takeover"));
$("leave").addEventListener("click", () => leave());
$("hangup").addEventListener("click", hangUp);
start();
