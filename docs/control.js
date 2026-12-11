// Coffee Rig control page. Talks to the ESP (env:main) through EMQX.
//   publishes:  coffee/brew (NOT retained), coffee/disarm (NOT retained),
//               coffee/schedule/set (retained), coffee/sleep/set (retained)
//   subscribes: coffee/status, coffee/schedule, coffee/sleep, coffee/online (all retained by the ESP)
// Opened from disk (file://) or with ?demo, it runs against a simulated ESP instead of the broker.
const T = {
  brew: "coffee/brew", disarm: "coffee/disarm",
  scheduleSet: "coffee/schedule/set", sleepSet: "coffee/sleep/set",
  status: "coffee/status", schedule: "coffee/schedule", sleep: "coffee/sleep", online: "coffee/online",
};
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const LETTERS = "MTWTFSS";
const BREW_TIMEOUT_MS = 8000;        // until the ESP says BREWING (or refuses)
const BREW_DONE_TIMEOUT_MS = 20000;  // then until it says the presses are done

const $ = (id) => document.getElementById(id);
const DEMO = location.protocol === "file:" || new URLSearchParams(location.search).has("demo");

let espOnline = null;          // true / false / "asleep"
let status = null;             // last coffee/status
let savedSchedule = null;      // last coffee/schedule (what the ESP actually saved)
let savedSleep = null;
let scheduleDirty = false, sleepDirty = false;
let brewPending = false, brewTimer = null;

// ------------------------------------------------------------ UI helpers
function setDot(dot, text, cls, label) { dot.className = "dot " + cls; text.textContent = label; }
function note(t) { $("note").textContent = t; }
function shake(el) { el.classList.remove("failed"); void el.offsetWidth; el.classList.add("failed"); }

function selectedSize() { return Number(document.querySelector(".size[aria-pressed=true]").dataset.size); }
function strongOn() { return $("strongBtn").getAttribute("aria-pressed") === "true"; }

function connected() { return client && client.connected; }

// Enables/disables buttons: brewing needs the broker, an online ESP and a READY pod.
function refreshButtons() {
  const reachable = connected() && espOnline === true;
  const st = status ? status.state : null;
  $("brewBtn").disabled = !reachable || st !== "READY" || brewPending;
  $("emptyBtn").disabled = !reachable || st !== "READY";
  $("saveSchedule").disabled = !connected();
  $("saveSleep").disabled = !connected();
}

// Draws the status card from the last coffee/status + coffee/online.
function renderStatus() {
  const el = $("state");
  let word = "UNKNOWN";
  if (espOnline === false) word = "OFFLINE";
  else if (espOnline === "asleep" || (status && status.state === "ASLEEP")) word = "ASLEEP";
  else if (status) word = status.state;
  el.textContent = word;
  el.className = "state " + word;

  if (status && status.next_brew) {
    $("nextBrew").textContent = `${status.next_brew} · ${status.next_size} oz${status.next_strong ? " Strong" : ""}`;
  } else $("nextBrew").textContent = "None scheduled";

  let msg = status ? status.msg || "–" : "–";
  if (word === "ASLEEP" && status && status.asleep_until) msg = `Asleep until ${status.asleep_until}`;
  if (word === "OFFLINE") msg = "The ESP is off or has no WiFi";
  $("msg").textContent = msg;
  $("clock").textContent = !status ? "–" : status.time_ok ? "Synced" : "Waiting for internet time (schedule paused)";
  refreshButtons();
}

// step 1 (evans) website press
// ------------------------------------------------------------ brew now
document.querySelectorAll(".size").forEach((b) => (b.onclick = () => {
  document.querySelectorAll(".size").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
}));
$("strongBtn").onclick = () => $("strongBtn").setAttribute("aria-pressed", String(!strongOn()));

function endBrewPending() {
  brewPending = false;
  clearTimeout(brewTimer);
  $("brewBtn").classList.remove("pending");
  refreshButtons();
}

// step 2 (evans) website publishes
$("brewBtn").onclick = () => {
  const payload = { size: selectedSize(), strong: strongOn() };
  brewPending = true;
  $("brewBtn").classList.add("pending");
  refreshButtons();
  client.publish(T.brew, JSON.stringify(payload), { qos: 1, retain: false });   // NEVER retained
  note(`Sent: ${payload.size} oz${payload.strong ? " Strong" : ""}…`);
  brewTimer = setTimeout(() => { endBrewPending(); shake($("brewBtn")); note("No answer from the ESP"); }, BREW_TIMEOUT_MS);
};

// Arming (pod loaded) is only possible with the button at the machine. The page can only disarm.
$("emptyBtn").onclick = () => { client.publish(T.disarm, "1", { qos: 1, retain: false }); note("Marked empty"); };

// ------------------------------------------------------------ schedule editor
// One row per weekday: on/off, time, size, strong.
function buildDays() {
  $("days").innerHTML = `<div class="day head"><span>Day</span><span>Time</span><span>Size (oz)</span><span>Strong</span></div>` +
    DAYS.map((d, i) => `
    <div class="day off" data-i="${i}">
      <label><input type="checkbox" class="on"> ${d}</label>
      <input type="time" class="when" value="07:00" aria-label="${d} time">
      <select class="sz" aria-label="${d} size"><option>8</option><option>10</option><option>12</option></select>
      <label class="st"><input type="checkbox" class="strong" aria-label="${d} strong"></label>
    </div>`).join("");
  $("days").addEventListener("input", (e) => {
    const row = e.target.closest(".day");
    row.classList.toggle("off", !row.querySelector(".on").checked);
    scheduleDirty = true;
    showScheduleSync();
  });
}

function readDays() {
  return [...document.querySelectorAll(".day:not(.head)")].map((r) => ({
    on: r.querySelector(".on").checked,
    time: r.querySelector(".when").value || "07:00",
    size: Number(r.querySelector(".sz").value),
    strong: r.querySelector(".strong").checked,
  }));
}

// One entry per distinct (time, size, strong), with a days string like "MTWTF.."
function daysToSchedule(rows) {
  const groups = new Map();
  rows.forEach((r, i) => {
    if (!r.on) return;
    const key = `${r.time}|${r.size}|${r.strong}`;
    if (!groups.has(key)) groups.set(key, { days: ".......".split(""), time: r.time, size: r.size, strong: r.strong });
    groups.get(key).days[i] = LETTERS[i];
  });
  return [...groups.values()].map((g) => ({ ...g, days: g.days.join("") }));
}

// Reverse of daysToSchedule: the ESP's entries back into one row per weekday.
function scheduleToDays(brews) {
  const rows = DAYS.map(() => ({ on: false, time: "07:00", size: 8, strong: false }));
  for (const b of brews || [])
    for (let i = 0; i < 7; i++)
      if (b.days[i] !== "." && b.days[i] !== "-" && !rows[i].on) rows[i] = { on: true, time: b.time, size: b.size, strong: !!b.strong };
  return rows;
}

function writeDays(rows) {
  document.querySelectorAll(".day:not(.head)").forEach((r, i) => {
    r.querySelector(".on").checked = rows[i].on;
    r.querySelector(".when").value = rows[i].time;
    r.querySelector(".sz").value = String(rows[i].size);
    r.querySelector(".strong").checked = rows[i].strong;
    r.classList.toggle("off", !rows[i].on);
  });
}

// True if two schedules hold the same entries, in any order.
function sameBrews(a, b) {
  const norm = (x) => JSON.stringify((x || []).map((e) => [e.days, e.time, e.size, !!e.strong]).sort());
  return norm(a) === norm(b);
}

// Status line under the schedule: sent / unsaved / saved on the ESP.
function showScheduleSync(pendingVersion) {
  const el = $("scheduleSync");
  if (pendingVersion) { el.className = "sync"; el.textContent = "Sent, waiting for the ESP…"; return; }
  if (!savedSchedule) { el.className = "sync"; el.textContent = "Waiting for the ESP's copy…"; return; }
  if (scheduleDirty && !sameBrews(daysToSchedule(readDays()), savedSchedule.brews)) {
    el.className = "sync dirty"; el.textContent = "Unsaved changes";
  } else { el.className = "sync ok"; el.textContent = "✓ Saved on the ESP"; scheduleDirty = false; }
}

let scheduleWait = null;
$("saveSchedule").onclick = () => {
  const msg = { version: Math.floor(Date.now() / 1000), brews: daysToSchedule(readDays()) };
  client.publish(T.scheduleSet, JSON.stringify(msg), { qos: 1, retain: true });   // retained: reaches a sleeping ESP later
  showScheduleSync(msg.version);
  clearTimeout(scheduleWait);
  scheduleWait = setTimeout(() => {
    const el = $("scheduleSync");
    el.className = "sync bad";
    el.textContent = espOnline === true ? "ESP didn't confirm" : "Queued: the ESP gets it when it's back online";
  }, 6000);
};

function onSchedule(msg) {
  savedSchedule = msg;
  clearTimeout(scheduleWait);
  if (!scheduleDirty) writeDays(scheduleToDays(msg.brews));
  showScheduleSync();
}

// ------------------------------------------------------------ sleep editor
["sleepOn", "sleepAt", "wakeAt"].forEach((id) => $(id).addEventListener("input", () => { sleepDirty = true; showSleepSync(); }));

function readSleep() { return { enabled: $("sleepOn").checked, sleep: $("sleepAt").value, wake: $("wakeAt").value }; }

function showSleepSync(pending) {
  const el = $("sleepSync");
  if (pending) { el.className = "sync"; el.textContent = "Sent, waiting for the ESP…"; return; }
  if (!savedSleep) { el.className = "sync"; el.textContent = "Waiting for the ESP's copy…"; return; }
  const s = readSleep();
  const same = s.enabled === savedSleep.enabled && s.sleep === savedSleep.sleep && s.wake === savedSleep.wake;
  if (sleepDirty && !same) { el.className = "sync dirty"; el.textContent = "Unsaved changes"; }
  else { el.className = "sync ok"; el.textContent = "✓ Saved on the ESP"; sleepDirty = false; }
}

let sleepWait = null;
$("saveSleep").onclick = () => {
  const s = readSleep();
  if (s.sleep === s.wake) { $("sleepSync").className = "sync bad"; $("sleepSync").textContent = "Sleep and wake can't be the same"; return; }
  client.publish(T.sleepSet, JSON.stringify({ version: Math.floor(Date.now() / 1000), ...s }), { qos: 1, retain: true });
  showSleepSync(true);
  clearTimeout(sleepWait);
  sleepWait = setTimeout(() => {
    $("sleepSync").className = "sync bad";
    $("sleepSync").textContent = espOnline === true ? "ESP didn't confirm" : "Queued: the ESP gets it when it's back online";
  }, 6000);
};

function onSleep(msg) {
  savedSleep = msg;
  clearTimeout(sleepWait);
  if (!sleepDirty) { $("sleepOn").checked = msg.enabled; $("sleepAt").value = msg.sleep; $("wakeAt").value = msg.wake; }
  showSleepSync();
}

// ------------------------------------------------------------ incoming
// coffee/status. Also follows a pending brew: BREWING = accepted, BREWING -> RELOAD = done, anything else = refused.
function onStatus(msg) {
  const prev = status;
  status = msg;
  if (brewPending) {
    if (msg.state === "BREWING") {
      // Acknowledged: the press sequence itself takes ~7-9 s, so give it longer to finish
      note(`Brewing ${msg.last_size} oz${msg.last_strong ? " Strong" : ""}…`);
      clearTimeout(brewTimer);
      brewTimer = setTimeout(() => { endBrewPending(); note("The ESP never reported the brew finished"); }, BREW_DONE_TIMEOUT_MS);
    }
    else if (prev && prev.state === "BREWING" && msg.state === "RELOAD") { endBrewPending(); note(msg.msg); }
    else if (msg.state !== "BREWING") { endBrewPending(); shake($("brewBtn")); note(msg.msg); }   // refused
  }
  renderStatus();
}

function onMessage(topic, payload) {
  const text = payload.toString();
  try {
    if (topic === T.online) {
      espOnline = text === "online" ? true : text === "asleep" ? "asleep" : false;
      const label = { true: "ESP online", false: "ESP offline", asleep: "ESP asleep" }[String(espOnline)];
      setDot($("espDot"), $("espText"), espOnline === true ? "ok" : espOnline === "asleep" ? "busy" : "bad", label);
      renderStatus();
    }
    else if (topic === T.status) onStatus(JSON.parse(text));
    else if (topic === T.schedule) onSchedule(JSON.parse(text));
    else if (topic === T.sleep) onSleep(JSON.parse(text));
  } catch (e) { console.error("bad message on", topic, text, e); }
}

// ------------------------------------------------------------ connection
let client;
function start() {
  buildDays();
  client = DEMO ? demoClient() : mqtt.connect(window.APP_CONFIG.brokerUrl, {
    username: window.APP_CONFIG.username,
    password: window.APP_CONFIG.password,
    clientId: "coffeebot-control-" + Math.random().toString(16).slice(2, 10),   // random: tabs don't kick each other off
    clean: true,
    reconnectPeriod: 3000,
  });
  if (DEMO) {
    $("demoBanner").hidden = false;
    const b = document.createElement("button");
    b.className = "btn";
    b.style.marginLeft = "8px";
    b.textContent = "Press arm button";
    b.onclick = () => window.demoArmButton();
    $("demoBanner").appendChild(b);
  }

  // step 0 setup (evans)
  client.on("connect", () => {
    setDot($("brokerDot"), $("brokerText"), "ok", DEMO ? "Demo broker" : "Broker connected");
    client.subscribe([T.status, T.schedule, T.sleep, T.online], { qos: 1 }, (err) => {
      if (err) setDot($("espDot"), $("espText"), "bad", "Not allowed to subscribe (check EMQX ACL)");
    });
    refreshButtons();
  });
  client.on("reconnect", () => setDot($("brokerDot"), $("brokerText"), "", "Reconnecting…"));
  client.on("close", () => { setDot($("brokerDot"), $("brokerText"), "bad", "Broker offline"); endBrewPending(); refreshButtons(); });
  client.on("error", (err) => setDot($("brokerDot"), $("brokerText"), "bad", "Broker error: " + err.message));
  client.on("message", onMessage);
}

// ============================================================ demo: a fake broker + simulated ESP
// Mirrors BrewControl's rules closely enough to try the page without hardware.
function demoClient() {
  const handlers = {};
  const retained = {};
  const emit = (ev, ...a) => (handlers[ev] || []).forEach((h) => h(...a));
  const deliver = (topic, payload, retain) => {
    if (retain) retained[topic] = payload;
    setTimeout(() => emit("message", topic, payload), 0);
  };

  const esp = {
    state: "RELOAD", lastSize: 8, lastStrong: false, msg: "Load a pod, press arm",
    schedule: { version: 1, brews: [{ days: "MTWTF..", time: "07:00", size: 10, strong: true }] },
    sleep: { version: 1, enabled: true, sleep: "23:00", wake: "06:30" },
  };
  const statusJson = () => {
    const n = nextBrew(esp.schedule.brews, new Date());
    return JSON.stringify({
      state: esp.state, time_ok: true, msg: esp.msg, last_size: esp.lastSize, last_strong: esp.lastStrong,
      ...(n && { next_brew: formatWhen(n.at), next_ts: Math.floor(n.at / 1000), next_size: n.size, next_strong: n.strong }),
    });
  };
  const publishStatus = () => deliver(T.status, statusJson(), true);

  const fromPage = {
    [T.brew](p) {
      const { size, strong } = JSON.parse(p);
      if (esp.state === "BREWING") { esp.msg = "Busy: already brewing"; return publishStatus(); }
      if (esp.state !== "READY") { esp.msg = "Brew skipped: no pod"; return publishStatus(); }
      Object.assign(esp, { state: "BREWING", lastSize: size, lastStrong: strong, msg: `Brewing ${size} oz${strong ? " Strong" : ""}` });
      publishStatus();
      // wake + size + (strong) + brew, ~1.5 s per press plus gaps
      setTimeout(() => { Object.assign(esp, { state: "RELOAD", msg: `Brewed ${size} oz${strong ? " Strong" : ""}` }); publishStatus(); },
                 strong ? 8800 : 6600);
    },
    [T.disarm]() {   // the web can only disarm; arming is the physical button
      if (esp.state === "BREWING") return;
      Object.assign(esp, { state: "RELOAD", msg: "Load a pod, press arm" });
      publishStatus();
    },
    [T.scheduleSet](p) {
      const m = JSON.parse(p);
      if (m.version <= esp.schedule.version) return;
      esp.schedule = m;
      esp.msg = `Schedule saved (${m.brews.length})`;
      setTimeout(() => { deliver(T.schedule, JSON.stringify(m), true); publishStatus(); }, 500);
    },
    [T.sleepSet](p) {
      const m = JSON.parse(p);
      if (m.version <= esp.sleep.version) return;
      esp.sleep = m;
      esp.msg = m.enabled ? "Sleep schedule on" : "Sleep schedule off";
      setTimeout(() => { deliver(T.sleep, JSON.stringify(m), true); publishStatus(); }, 500);
    },
  };

  const c = {
    connected: false,
    on(ev, h) { (handlers[ev] ||= []).push(h); return c; },
    subscribe(topics, opts, cb) {
      cb && cb(null);
      topics.forEach((t) => retained[t] !== undefined && deliver(t, retained[t], false));
    },
    publish(topic, payload, opts) {
      if (opts && opts.retain) retained[topic] = payload;
      setTimeout(() => fromPage[topic] && fromPage[topic](payload), 300);   // network delay
    },
  };
  // "ESP boots": retained online/status/schedule/sleep, then the page connects
  retained[T.online] = "online";
  retained[T.status] = statusJson();
  retained[T.schedule] = JSON.stringify(esp.schedule);
  retained[T.sleep] = JSON.stringify(esp.sleep);
  setTimeout(() => { c.connected = true; emit("connect"); }, 400);
  window.demoEsp = esp;   // poke it from the console
  // Stand-in for the physical arm button (RELOAD -> READY, READY -> brew last settings)
  window.demoArmButton = () => {
    if (esp.state === "RELOAD") { Object.assign(esp, { state: "READY", msg: "Pod loaded, ready" }); publishStatus(); }
    else if (esp.state === "READY") fromPage[T.brew](JSON.stringify({ size: esp.lastSize, strong: esp.lastStrong }));
  };
  return c;
}

// Same rules as BrewControl::recomputeNext: earliest entry strictly after the current minute.
function nextBrew(brews, now) {
  const thisMinute = new Date(now); thisMinute.setSeconds(0, 0);
  let best = null;
  for (let d = 0; d <= 7 && !best; d++) {
    for (const b of brews || []) {
      const at = new Date(now);
      at.setDate(at.getDate() + d);
      const weekday = (at.getDay() + 6) % 7;   // Monday = 0
      if (b.days[weekday] === "." || b.days[weekday] === "-") continue;
      const [h, m] = b.time.split(":").map(Number);
      at.setHours(h, m, 0, 0);
      if (at <= thisMinute) continue;
      if (!best || at < best.at) best = { at, size: b.size, strong: !!b.strong };
    }
  }
  return best;
}

function formatWhen(d) {
  return d.toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" }).replace(",", "");
}

start();
