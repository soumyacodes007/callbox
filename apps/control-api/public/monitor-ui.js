const SVG = "http://www.w3.org/2000/svg";
const ARM_MS = 4000;
const DONE_MS = 1100;

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else if (name === "value") node.value = value;
    else node.setAttribute(name, value === true ? "" : value);
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

export function icon(name, className = "icon") {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

const painted = new WeakMap();

export function patch(node, data, build) {
  const key = JSON.stringify(data);
  if (painted.get(node) === key) return;
  painted.set(node, key);
  node.replaceChildren(...[build()].flat().filter(Boolean));
}

export function toast(text, tone = "ok") {
  const leave = async () => {
    node.classList.add("leaving");
    await wait(180);
    node.remove();
  };
  const node = h(
    "button",
    { type: "button", class: `toast ${tone === "bad" ? "bad" : ""}`, title: "Dismiss", onclick: leave },
    icon(tone === "bad" ? "alert" : "check", tone === "bad" ? "icon" : "icon draw"),
    h("span", {}, text),
  );
  document.getElementById("toasts").append(node);
  setTimeout(leave, tone === "bad" ? 8000 : 3200);
}

export async function busy(node, work) {
  if (node.getAttribute("aria-busy") === "true") return;
  let state = node.querySelector(".face.state");
  if (!state) {
    state = h("span", { class: "face state", "aria-hidden": "true" });
    const main = h("span", { class: "face main" }, ...node.childNodes);
    node.append(main, state);
  }
  state.replaceChildren(h("span", { class: "spinner" }));
  node.setAttribute("aria-busy", "true");
  try {
    return await work();
  } finally {
    node.removeAttribute("aria-busy");
  }
}

export function button({ label, symbol, kind = "", confirm, done, failure, run, ...props }) {
  const node = h(
    "button",
    { type: "button", ...props, class: `btn ${kind}` },
    confirm && h("span", { class: "drain" }),
    h("span", { class: "face main" }, symbol && icon(symbol), label),
    confirm && h("span", { class: "face alt", "aria-hidden": "true" }, confirm),
    h("span", { class: "face state", "aria-hidden": "true" }),
  );
  let timer;
  const disarm = () => {
    clearTimeout(timer);
    delete node.dataset.armed;
    if (confirm) node.setAttribute("aria-label", label);
  };
  if (confirm) {
    node.addEventListener("blur", disarm);
    node.addEventListener("keydown", (event) => event.key === "Escape" && disarm());
  }
  node.addEventListener("click", async () => {
    if (confirm && !("armed" in node.dataset)) {
      node.dataset.armed = "";
      node.setAttribute("aria-label", `${confirm} Press again to confirm.`);
      timer = setTimeout(disarm, ARM_MS);
      return;
    }
    disarm();
    try {
      await busy(node, run);
      if (!done) return;
      node.querySelector(".face.state").replaceChildren(icon("check", "icon draw"), done);
      node.dataset.done = "";
      await wait(DONE_MS);
      delete node.dataset.done;
    } catch (error) {
      toast(`${failure}: ${error.message}`, "bad");
    }
  });
  return node;
}

export function copyable(text) {
  const mark = icon("copy");
  const node = h("button", { type: "button", class: "copy", title: "Copy", "aria-label": `Copy ${text}` }, text, mark);
  node.addEventListener("click", async (event) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      return toast(`Could not copy: ${error.message}`, "bad");
    }
    node.dataset.done = "";
    node.lastChild.replaceWith(icon("check", "icon draw"));
    await wait(DONE_MS);
    delete node.dataset.done;
    node.lastChild.replaceWith(icon("copy"));
  });
  return node;
}

export function toggle(label, checked, change) {
  const node = h("button", { type: "button", class: "switch", role: "switch", "aria-checked": String(checked), "aria-label": label });
  node.addEventListener("click", async () => {
    const next = node.getAttribute("aria-checked") !== "true";
    node.setAttribute("aria-checked", String(next));
    if (!change) return;
    try {
      await change(next);
    } catch (error) {
      node.setAttribute("aria-checked", String(!next));
      toast(`Could not change ${label}: ${error.message}`, "bad");
    }
  });
  return node;
}

export const isOn = (node) => node.getAttribute("aria-checked") === "true";

export function slider(container) {
  const move = () => {
    const on = container.querySelector('[aria-current="page"], [aria-selected="true"]');
    if (!on) return;
    container.style.setProperty("--x", `${on.offsetLeft}px`);
    container.style.setProperty("--y", `${on.offsetTop}px`);
    container.style.setProperty("--w", `${on.offsetWidth}px`);
    container.style.setProperty("--h", `${on.offsetHeight}px`);
    requestAnimationFrame(() => container.classList.toggle("ready", on.offsetWidth > 0));
  };
  new ResizeObserver(move).observe(container);
  return move;
}

export const field = (label, control, hint) => h("label", { class: "field" }, h("span", {}, label), control, typeof hint === "string" ? h("small", {}, hint) : hint);

export function openDialog(className, ...children) {
  const node = h("dialog", { class: className }, ...children);
  node.addEventListener("close", () => setTimeout(() => node.remove(), 250));
  node.addEventListener("pointerdown", (event) => event.target === node && node.close());
  document.body.append(node);
  node.showModal();
  return node;
}

export function sheet({ title, text, body = [], submit, kind = "primary", run }) {
  const problem = h("p", { class: "form-error", role: "alert" });
  const save = h("button", { type: "submit", class: `btn ${kind}` }, submit);
  const form = h(
    "form",
    { class: "sheet" },
    h("header", { class: "sheet-head" }, h("h1", {}, title), text && h("p", {}, text)),
    ...body,
    problem,
    h("footer", { class: "sheet-foot" }, h("button", { type: "button", class: "btn ghost", onclick: () => node.close() }, "Cancel"), save),
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    problem.textContent = "";
    try {
      await busy(save, run);
      node.close();
    } catch (error) {
      problem.textContent = error.message;
    }
  });
  const node = openDialog("", form);
  return node;
}

export function popover(anchor, ...children) {
  const node = h("div", { class: "pop", popover: "auto" }, ...children);
  node.addEventListener("toggle", (event) => event.newState === "closed" && setTimeout(() => node.remove(), 250));
  document.body.append(node);
  node.showPopover();
  const box = anchor.getBoundingClientRect();
  node.style.top = `${box.bottom + 6}px`;
  node.style.left = `${Math.max(12, Math.min(box.right, innerWidth - 12) - node.offsetWidth)}px`;
  return node;
}

export const clock = (seconds) => {
  const [hours, minutes, rest] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60];
  const pad = (value) => String(value).padStart(2, "0");
  return hours ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`;
};

async function peaksOf(blob, count) {
  const audio = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(await blob.arrayBuffer());
  const channels = Array.from({ length: audio.numberOfChannels }, (_, index) => audio.getChannelData(index));
  const size = Math.max(1, Math.floor(audio.length / count));
  const peaks = Array.from({ length: count }, (_, bar) => {
    let peak = 0;
    for (const samples of channels) for (let i = bar * size; i < (bar + 1) * size; i += 8) peak = Math.max(peak, Math.abs(samples[i] ?? 0));
    return peak;
  });
  const top = Math.max(...peaks, 0.01);
  return peaks.map((peak) => peak / top);
}

export function player(load, fileName) {
  const BAR = 3;
  const audio = new Audio();
  const canvas = h("canvas", { role: "slider", tabindex: "0", "aria-label": "Position", "aria-disabled": "true", "aria-valuemin": "0" });
  const time = h("span", { class: "num" });
  const play = h("button", { type: "button", class: "btn play", "aria-label": "Play recording" }, icon("play"));
  const rate = h("button", { type: "button", class: "btn ghost small rate", "aria-label": "Playback speed" }, "1×");
  const save = h("button", { type: "button", class: "icon-btn", "aria-label": "Download recording", "data-tip": "Download" }, icon("download"));
  const node = h("div", { class: "player" }, play, canvas, time, rate, save);
  let blob = null;
  let url = null;
  let peaks = null;
  let length = 0;

  const draw = () => {
    const ratio = devicePixelRatio || 1;
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!width) return;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    const context = canvas.getContext("2d");
    context.scale(ratio, ratio);
    context.fillStyle = getComputedStyle(canvas).color;
    const bars = Math.floor(width / (BAR + 2));
    const reached = length ? audio.currentTime / length : 0;
    for (let bar = 0; bar < bars; bar++) {
      const level = peaks ? peaks[Math.floor((bar / bars) * peaks.length)] : 0;
      const tall = Math.max(2, level * height);
      context.globalAlpha = bar / bars < reached ? 1 : 0.24;
      context.beginPath();
      context.roundRect(bar * (BAR + 2), (height - tall) / 2, BAR, tall, 1.5);
      context.fill();
    }
    time.textContent = length ? `${clock(audio.currentTime)} / ${clock(length)}` : "";
    canvas.setAttribute("aria-valuenow", String(Math.round(audio.currentTime)));
    canvas.setAttribute("aria-valuetext", clock(audio.currentTime));
  };
  const follow = () => {
    draw();
    if (!audio.paused && node.isConnected) requestAnimationFrame(follow);
  };
  const ready = async () => {
    if (blob) return;
    blob = await load();
    url = URL.createObjectURL(blob);
    audio.src = url;
    await new Promise((resolve, reject) => {
      audio.onloadedmetadata = resolve;
      audio.onerror = () => reject(new Error("this browser cannot play the file"));
    });
    length = Number.isFinite(audio.duration) ? audio.duration : 0;
    canvas.removeAttribute("aria-disabled");
    canvas.setAttribute("aria-valuemax", String(Math.round(length)));
    peaks = await peaksOf(blob, 240).catch(() => null);
    draw();
  };
  const seek = (seconds) => {
    if (!length) return;
    audio.currentTime = Math.max(0, Math.min(length, seconds));
    draw();
  };
  const seekTo = (event) => {
    const box = canvas.getBoundingClientRect();
    seek(((event.clientX - box.left) / box.width) * length);
  };
  const guarded = (target, work) => async () => {
    try {
      if (blob) await work();
      else {
        await busy(target, ready);
        await work();
      }
    } catch (error) {
      blob = null;
      toast(`Could not load the recording: ${error.message}`, "bad");
    }
  };
  const face = () => {
    (play.querySelector(".face.main") ?? play).replaceChildren(icon(audio.paused ? "play" : "pause"));
    play.setAttribute("aria-label", audio.paused ? "Play recording" : "Pause recording");
  };

  play.addEventListener("click", guarded(play, () => (audio.paused ? audio.play() : audio.pause())));
  save.addEventListener("click", guarded(play, () => h("a", { href: url, download: fileName }).click()));
  rate.addEventListener("click", () => {
    audio.playbackRate = { 1: 1.5, 1.5: 2, 2: 1 }[audio.playbackRate];
    rate.textContent = `${audio.playbackRate}×`;
  });
  audio.addEventListener("play", () => (face(), follow()));
  audio.addEventListener("pause", face);
  audio.addEventListener("ended", () => (seek(0), face()));
  canvas.addEventListener("pointerdown", (event) => (canvas.setPointerCapture(event.pointerId), seekTo(event)));
  canvas.addEventListener("pointermove", (event) => canvas.hasPointerCapture(event.pointerId) && seekTo(event));
  canvas.addEventListener("keydown", (event) => {
    const step = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5 }[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    seek(audio.currentTime + step);
  });
  new ResizeObserver(draw).observe(canvas);
  return {
    node,
    stop() {
      audio.pause();
      if (url) URL.revokeObjectURL(url);
    },
  };
}
