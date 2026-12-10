"use strict";
// Guest parking web app. One tap books 1 h, 2 h or overnight; one tap cancels.

const $ = (s, el = document) => el.querySelector(s);
const app = $("#app");
let data = null; // last /api/state
let editing = false;
let openId = null; // the card whose actions are showing
let busy = false;

/** Build an element: h("div.cls", { onclick }, child, "text") */
function h(tag, props, ...kids) {
  const [name, ...cls] = tag.split(".");
  const el = document.createElement(name);
  if (cls.length) el.className = cls.join(" ");
  for (const [k, v] of Object.entries(props || {})) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k);
  return el;
}

async function api(method, path, body) {
  const res = await fetch("/api/" + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const out = await res.json().catch(() => ({}));
  if (res.status === 401) throw Object.assign(new Error("signin"), { signin: true });
  if (!res.ok) throw new Error(out.error || "Something went wrong.");
  return out;
}

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
}

// ---------- Sign in ----------

async function showLogin(error = "") {
  data = null;
  const err = h("p.err", {}, error);
  const unit = h("select", { name: "unit", required: true }, h("option", { value: "", disabled: true, selected: true }, "Choose"));
  const extra = h("div.stack", { hidden: true },
    h("label", {}, "Name", h("input", { name: "name", autocomplete: "name" })),
    h("label", {}, "Mobile phone", h("input", { name: "phone", type: "tel", autocomplete: "tel" })));
  const form = h("form.login", {},
    h("h1", {}, "Somont Community Parking"),
    h("label", {}, "Unit", unit),
    h("label", {}, "Passcode", h("input", { name: "passcode", type: "password", inputmode: "numeric", autocomplete: "current-password", required: true })),
    h("label", {}, "Email", h("input", { name: "email", type: "email", autocomplete: "email", required: true })),
    extra, err,
    h("button.primary", { type: "submit" }, "Sign in"));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("button", form);
    btn.disabled = true;
    err.textContent = "";
    try {
      await api("POST", "login", Object.fromEntries(new FormData(form)));
      await load();
    } catch (x) {
      err.textContent = x.message;
      if (/name and phone/i.test(x.message)) extra.hidden = false;
      btn.disabled = false;
    }
  });
  app.replaceChildren(form);
  document.querySelectorAll(".fab").forEach((f) => f.remove());
  try {
    const units = await api("GET", "units");
    const groups = new Map();
    for (const u of units) {
      if (!groups.has(u.group)) groups.set(u.group, h("optgroup", { label: u.group }));
      groups.get(u.group).append(h("option", { value: u.key }, u.label));
    }
    unit.append(...groups.values());
  } catch {
    err.textContent = "Could not load units. Check your connection.";
  }
}

// ---------- Main list ----------

// Moon and plus (bold) from Phosphor Icons, MIT licence: https://phosphoricons.com
const MOON = "M236.37,139.4a12,12,0,0,0-12-3A84.07,84.07,0,0,1,119.6,31.59a12,12,0,0,0-15-15A108.86,108.86,0,0,0,49.69,55.07,108,108,0,0,0,136,228a107.09,107.09,0,0,0,64.93-21.69,108.86,108.86,0,0,0,38.44-54.94A12,12,0,0,0,236.37,139.4Zm-49.88,47.74A84,84,0,0,1,68.86,69.51,84.93,84.93,0,0,1,92.27,48.29Q92,52.13,92,56A108.12,108.12,0,0,0,200,164q3.87,0,7.71-.27A84.79,84.79,0,0,1,186.49,187.14Z";
const PLUS = "M228,128a12,12,0,0,1-12,12H140v76a12,12,0,0,1-24,0V140H40a12,12,0,0,1,0-24h76V40a12,12,0,0,1,24,0v76h76A12,12,0,0,1,228,128Z";
function icon(d) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 256 256");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}
function moon() {
  return [icon(MOON), h("span.sr", {}, "Overnight")];
}

/** A mini license plate: letters and digits in different colors so it reads at a glance. */
function plate(text) {
  const runs = String(text).toUpperCase().match(/[A-Z]+|[0-9]+|[^A-Z0-9]+/g) || [];
  return h("span.plate", { "aria-label": `Plate ${text}` },
    runs.map((r) => h(/[0-9]/.test(r) ? "span.d" : "span.l", {}, r)));
}

function permitLine(p) {
  if (!p) return null;
  return p.status === "upcoming" ? `${p.start} – ${p.end}` : `until ${p.end}`;
}

function carRow(car) {
  const p = car.permit;
  const plateOnly = car.nickname === car.plate;
  const li = h("li.car" + (p ? (p.status === "upcoming" ? ".up" : ".on") : ""), {},
    h("div.top", {},
      h("div.name", {}, plateOnly ? "Other car" : car.nickname),
      car.plate ? plate(car.plate) : null));
  if (editing) {
    li.addEventListener("click", () => openCar(car));
    return li;
  }
  const act = (label, fn, cls = "") =>
    h("button.chip" + cls, { type: "button", title: cls === ".night" ? "Overnight (to 7 AM)" : null, onclick: (e) => { e.stopPropagation(); run(li, fn); } }, label);
  const acts = h("div.acts", {}, p
    ? [h("span.when", {}, permitLine(p)), act("Cancel", () => api("POST", "cancel", { permit: p.id }), ".cancel")]
    : [
        ...["1", "2", "3", "5"].map((n) => act(n + "h", () => api("POST", "park", { car: car.id, option: n }))),
        act(moon(), () => api("POST", "park", { car: car.id, option: "night" }), ".night"),
      ]);
  li.append(h("div.drawer", {}, h("div.clip", {}, acts)));
  if (p) li.classList.add("open"); // parked: time and Cancel always show
  else {
    li.classList.add("tap");
    if (openId === car.id) li.classList.add("open");
    li.querySelector(".top").addEventListener("click", () => toggle(li, car.id));
  }
  return li;
}

/** Slide one card's actions out; close any other. */
function toggle(li, id) {
  const opening = openId !== id;
  document.querySelectorAll("li.car.tap.open").forEach((x) => x.classList.remove("open"));
  openId = opening ? id : null;
  if (opening) li.classList.add("open");
  navigator.vibrate?.(5);
}

async function run(li, fn) {
  if (busy) return;
  busy = true;
  li.classList.add("busy");
  li.querySelectorAll("button").forEach((b) => (b.disabled = true));
  navigator.vibrate?.(8);
  try {
    data = await fn();
    render();
  } catch (x) {
    if (x.signin) return showLogin();
    toast(x.message);
    li.classList.remove("busy");
    li.querySelectorAll("button").forEach((b) => (b.disabled = false));
  } finally {
    busy = false;
  }
}

function render() {
  if (!data) return;
  const unit = /BLD\s*(\d+)\s*UNIT\s*#?\s*(\w+)/i.exec(data.unit || "");
  const head = h("header", {},
    h("div.grow", {},
      h("h1", {}, "Somont Community Parking"),
      h("div.sub", {},
        [unit ? `Building ${unit[1]}, Unit ${unit[2]}` : data.unit, data.hoursLeft != null ? `${data.hoursLeft}h left this week` : null]
          .filter(Boolean).join(" · "))),
    h("button.link", { type: "button", onclick: () => { editing = !editing; render(); } }, editing ? "Done" : "Edit"));
  // Parked cars (and permits for unsaved plates) first, then the rest.
  const parked = editing ? [] : [
    ...data.cars.filter((c) => c.permit),
    ...(data.others || []).map((o) => ({ nickname: o.plate, plate: o.plate, permit: o.permit })),
  ];
  const rest = editing ? data.cars : data.cars.filter((c) => !c.permit);
  const list = data.cars.length || parked.length
    ? [h("ul.cars", {}, [...parked, ...rest].map(carRow))]
    : [h("p.empty", {}, "Add a car with +")];
  const others = [];
  const footer = editing ? h("button.link", { type: "button", onclick: logout, style: "display:block;margin:24px auto" }, "Sign out") : null;
  app.className = editing ? "edit" : "";
  app.replaceChildren(head, ...list.filter(Boolean), ...others, footer || "");
  if (!$(".fab")) document.body.append(h("button.fab", { type: "button", "aria-label": "Add car", onclick: () => openCar() }, icon(PLUS)));
}

async function load() {
  try {
    data = await api("GET", "state");
    render();
  } catch (x) {
    if (x.signin) return showLogin();
    if (!data) app.replaceChildren(h("p.empty", {}, x.message));
    else toast(x.message);
  }
}

async function logout() {
  await api("POST", "logout").catch(() => {});
  editing = false;
  showLogin();
}

// ---------- Add / edit car ----------

const dlg = $("#car");
const form = $("#carForm");
let editId = null;

function openCar(car) {
  editId = car?.id || null;
  form.reset();
  $("#carTitle").textContent = car ? "Edit car" : "Add car";
  form.nickname.value = car?.nickname || "";
  form.plate.value = car?.plate || "";
  form.aliases.value = (car?.aliases || []).join(", ");
  $("#carDelete").hidden = !car;
  $("#carErr").textContent = "";
  dlg.showModal();
  if (!car) form.nickname.focus();
}

$("#carCancel").addEventListener("click", () => dlg.close());
dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("PUT", "cars", {
      id: editId || undefined,
      nickname: form.nickname.value,
      plate: form.plate.value,
      aliases: form.aliases.value.split(",").map((s) => s.trim()).filter(Boolean),
    });
    dlg.close();
    await load();
  } catch (x) {
    if (x.signin) return dlg.close(), showLogin();
    $("#carErr").textContent = x.message;
  }
});

$("#carDelete").addEventListener("click", async () => {
  if (!editId || !confirm("Delete this car?")) return;
  try {
    await api("DELETE", "cars/" + encodeURIComponent(editId));
    dlg.close();
    await load();
  } catch (x) {
    if (x.signin) return dlg.close(), showLogin();
    $("#carErr").textContent = x.message;
  }
});

// ---------- Start ----------

document.addEventListener("visibilitychange", () => { if (!document.hidden && data && !busy) load(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
load();
