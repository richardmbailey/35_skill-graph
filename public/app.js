import { apiBase, defaultProvider, sessionSkill } from "./provider-config.js";
import { templates, plainType, art } from "./art.js";
import { graph } from "./graph.js";
const $ = (s) => document.querySelector(s),
  field = $("#field"),
  store = "skill-arcade-v1";
const escape = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const definitions = await fetch("/api/skills").then((response) =>
  response.json(),
);
const roles = templates.map(([name, category, color, slug]) => [
  name,
  category,
  color,
  definitions[slug],
  "",
]);
const bundled = new Set(templates.map((template) => template[3]));
for (const [slug, instructions] of Object.entries(definitions)) {
  if (!bundled.has(slug))
    roles.push([slug, "Markdown skill", "#d4e4df", instructions, ""]);
}
function skill(type, x, y) {
  const [name, , color, system, prompt] = roles[type];
  return {
    id: crypto.randomUUID(),
    type: type >= templates.length ? plainType : type,
    name,
    color,
    system,
    prompt,
    x,
    y,
    creativity: 60,
  };
}
function initial() {
  const skills = [
    skill(0, 0.5, 0.2),
    skill(1, 0.22, 0.5),
    skill(2, 0.78, 0.5),
    skill(3, 0.5, 0.79),
  ];
  return {
    skills,
    entry: skills[0].id,
    goal: "Build a small browser-based countdown timer with start, pause, and reset controls.",
    edges: [
      [0, 1, ""],
      [1, 2, ""],
      [2, 1, "Needs revision"],
      [2, 3, "Approved"],
    ].map(([a, b, condition]) => [skills[a].id, skills[b].id, condition]),
    max: 12,
  };
}
let state;
try {
  state = JSON.parse(localStorage.getItem(store));
} catch {}
state ||= initial();
state.providerDefaults = { ...defaultProvider, ...state.providerDefaults };
const save = () => localStorage.setItem(store, JSON.stringify(state));
let selected = state.skills[0]?.id,
  tab = "Configure",
  mode = "select",
  start = null,
  drag = null,
  temp = null,
  scale = 1,
  run = null,
  current = null,
  total = 0;
const get = (id) => state.skills.find((a) => a.id === id),
  node = (id) => document.getElementById(id),
  draw = graph($("#wires"));
function log(tag, message) {
  const row = document.createElement("div");
  row.className = "entry";
  row.innerHTML =
    "<time>" +
    new Date().toLocaleTimeString("en-GB") +
    '</time><span class="tag">' +
    escape(tag) +
    "</span><span>" +
    escape(message) +
    "</span>";
  $("#logs").append(row);
  $("#logs").scrollTop = $("#logs").scrollHeight;
}
const status = (t) => ($("#status").textContent = t);
function paths() {
  const w = field.clientWidth,
    h = field.clientHeight;
  let routes = [];
  const labels = $("#routeLabels");
  labels.replaceChildren();
  function route(a, b, color, hot, condition) {
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const horiz = Math.abs(dx) * w > Math.abs(dy) * h * 1.7;
    const nx = node(a.id),
      ny = node(b.id);
    const sign = Math.sign(horiz ? dx : dy) || 1;
    const x1 = a.x * w + (horiz ? (sign * (nx?.offsetWidth || 0)) / 2 : 0),
      y1 = a.y * h + (horiz ? 0 : (sign * (nx?.offsetHeight || 0)) / 2);
    const x2 = b.x * w - (horiz ? (sign * (ny?.offsetWidth || 0)) / 2 : 0),
      y2 = b.y * h - (horiz ? 0 : (sign * (ny?.offsetHeight || 0)) / 2);
    const mx = (x1 + x2) / 2,
      my = (y1 + y2) / 2;
    const paired = state.edges.some((e) => e[0] === b.id && e[1] === a.id);
    const bend = paired ? sign * 28 : 0;
    if (condition) {
      const label = document.createElement("span");
      label.textContent = condition;
      label.title = condition;
      label.style.left = mx + (horiz ? 0 : bend * 0.75) + "px";
      label.style.top = my + (horiz ? bend * 0.75 : 0) - 12 + "px";
      labels.append(label);
    }
    routes.push({
      points: [
        [x1, y1],
        [horiz ? mx : x1 + bend, horiz ? y1 + bend : my],
        [horiz ? mx : x2 + bend, horiz ? y2 + bend : my],
        [x2, y2],
      ],
      color,
      hot,
    });
  }
  for (const [a, b, condition] of state.edges)
    if (get(a) && get(b))
      route(
        get(a),
        get(b),
        current?.[0] === a && current[1] === b
          ? "#814ec8"
          : [
              "#9274c2",
              "#599b79",
              "#c57d93",
              "#c19168",
              "#789db6",
              "#b8a359",
              "#67968a",
            ][get(b).type],
        current?.[0] === a && current[1] === b,
        condition,
      );
  if (temp && start) route(get(start), temp, "#77608e", true);
  draw(w, h, routes);
}
function render() {
  const area = $("#nodes");
  area.replaceChildren();
  for (const a of state.skills) {
    const n = document.createElement("div");
    n.id = a.id;
    n.tabIndex = 0;
    n.className = "node" + (a.id === selected ? " selected" : "");
    n.setAttribute("aria-label", a.name + " skill");
    n.style.cssText =
      "--card:" + a.color + ";left:" + a.x * 100 + "%;top:" + a.y * 100 + "%";
    n.innerHTML =
      '<canvas class="sprite"></canvas><strong>' +
      escape(a.name) +
      "</strong><small>" +
      (a.id === state.entry ? "▶ Entry" : roles[a.type][1]) +
      "</small>" +
      ["north", "east", "south", "west"]
        .map(
          (p) =>
            '<button class="port ' +
            p +
            '" aria-label="Connect ' +
            escape(a.name) +
            '"></button>',
        )
        .join("");
    art(n.querySelector("canvas"), a.type);
    area.append(n);
    n.onkeydown = (e) => {
      if (e.key === "Enter") select(a.id);
    };
    n.onpointerdown = (e) => {
      if (run) return;
      e.preventDefault();
      const p = pos(e);
      if (mode === "link" && !e.target.classList.contains("port")) {
        if (start) {
          connect(start, a.id);
          start = null;
        } else {
          start = a.id;
          status("Select a recipient");
        }
        return;
      }
      if (e.target.classList.contains("port")) {
        start = a.id;
        temp = p;
        drag = { wire: true };
        return;
      }
      select(a.id);
      drag = { id: a.id, dx: p.x - a.x, dy: p.y - a.y };
    };
  }
  $("#counts").textContent =
    state.skills.length + " skills · " + state.edges.length + " links";
  paths();
}
function pos(e) {
  const r = $("#world").getBoundingClientRect();
  return {
    x: (e.clientX - r.left) / r.width,
    y: (e.clientY - r.top) / r.height,
  };
}
function select(id) {
  selected = id;
  document
    .querySelectorAll(".node")
    .forEach((n) => n.classList.toggle("selected", n.id === id));
  inspector();
}
function connect(a, b) {
  if (a === b || state.edges.some(([x, y]) => x === a && y === b)) {
    status("Choose a different recipient");
    return;
  }
  state.edges.push([a, b, ""]);
  save();
  render();
  inspector();
  log("Link", get(a).name + " → " + get(b).name);
  status("Ready to run");
}
window.onpointermove = (e) => {
  if (!drag) return;
  const p = pos(e);
  if (drag.wire) temp = p;
  else {
    const a = get(drag.id);
    a.x = Math.min(0.91, Math.max(0.09, p.x - drag.dx));
    a.y = Math.min(0.85, Math.max(0.15, p.y - drag.dy));
    node(a.id).style.left = a.x * 100 + "%";
    node(a.id).style.top = a.y * 100 + "%";
  }
  paths();
};
window.onpointerup = (e) => {
  if (!drag) return;
  if (drag.wire) {
    const n = document.elementFromPoint(e.clientX, e.clientY)?.closest(".node");
    if (n) connect(start, n.id);
    temp = null;
    start = null;
  }
  drag = null;
  save();
  paths();
};
window.onpointercancel = () => {
  drag = null;
  start = null;
  temp = null;
  paths();
};
function add(type, p) {
  if (run) return;
  const a = skill(
    type,
    Math.min(0.88, Math.max(0.12, p.x)),
    Math.min(0.84, Math.max(0.16, p.y)),
  );
  const used = state.skills.map((a) => a.name);
  for (let i = 2; used.includes(a.name); i++) a.name = roles[type][0] + " " + i;
  state.skills.push(a);
  state.entry ||= a.id;
  selected = a.id;
  tab = "Configure";
  save();
  render();
  inspector();
  log("Canvas", a.name + " added to the flow.");
}
const pickerOrder = [
  plainType,
  ...Array.from(roles.keys()).filter((type) => type !== plainType),
];
for (const i of pickerOrder) {
  const [name, role, color] = roles[i];
  const el = document.createElement("button");
  el.className = "role";
  el.draggable = true;
  el.title = "Drag or click to add " + name;
  el.style.setProperty("--card", color);
  el.innerHTML =
    '<canvas class="sprite"></canvas><span><strong>' +
    escape(name) +
    "</strong><small>" +
    role +
    '</small></span><span class="grip">⠿</span>';
  art(el.querySelector("canvas"), i >= templates.length ? plainType : i);
  el.ondragstart = (e) => e.dataTransfer.setData("text/skill", String(i));
  el.onclick = () =>
    add(i, { x: 0.32 + Math.random() * 0.3, y: 0.36 + Math.random() * 0.3 });
  $("#roles").append(el);
}
field.ondragover = (e) => e.preventDefault();
field.ondrop = (e) => {
  e.preventDefault();
  const t = e.dataTransfer.getData("text/skill");
  if (/^\d+$/.test(t) && roles[Number(t)]) add(Number(t), pos(e));
};
function setMode(m) {
  mode = m;
  start = null;
  temp = null;
  $("#pointer").classList.toggle("on", m === "select");
  $("#link").classList.toggle("on", m === "link");
  status(m === "link" ? "Select a sender, then a recipient" : "Ready to run");
}
$("#pointer").onclick = () => setMode("select");
$("#link").onclick = () => setMode("link");
function zoom(delta) {
  scale = Math.min(1.5, Math.max(0.5, Math.round((scale + delta) * 10) / 10));
  $("#world").style.transform = "scale(" + scale + ")";
  $("#percent").textContent = Math.round(scale * 100) + "%";
}
$("#plus").onclick = () => zoom(0.1);
$("#minus").onclick = () => zoom(-0.1);
function providerControls(
  container,
  settings,
  skillScope,
  onChange = () => {},
) {
  const prefix = skillScope ? "skill" : "global";
  const choice =
    settings.providerMode === "custom" || !skillScope
      ? settings
      : state.providerDefaults;
  const customSettings = skillScope && !settings.provider ? choice : settings;
  container.innerHTML =
    (skillScope
      ? '<fieldset class="provider-group"><legend>Model provider</legend><label><input type="radio" name="providerMode" value="default"> Use default</label><label><input type="radio" name="providerMode" value="custom"> Specify for this skill</label><small class="inherited"></small></fieldset>'
      : "") +
    '<fieldset class="provider-group provider-choice"><legend>Provider</legend><label><input type="radio" name="' +
    prefix +
    'Provider" value="codex"> Codex</label><label><input type="radio" name="' +
    prefix +
    'Provider" value="local"> Local model</label>' +
    '<div class="local-fields"><label for="' +
    prefix +
    'Address">Local server address</label><input id="' +
    prefix +
    'Address" type="text" placeholder="http://127.0.0.1:1234/v1"><small>The Skill Arcade server connects to this address.</small>' +
    '<label for="' +
    prefix +
    'LocalModel">Local model ID (optional)</label><input id="' +
    prefix +
    'LocalModel" type="text" placeholder="First model served by the endpoint"></div></fieldset>';
  const controls = container.querySelector(".provider-choice");
  const address = container.querySelector("#" + prefix + "Address"),
    model = container.querySelector("#" + prefix + "LocalModel");
  address.value = customSettings.localAddress ?? defaultProvider.localAddress;
  model.value = customSettings.localModel ?? "";
  controls.querySelector(
    "input[value=" +
      (customSettings.provider === "local" ? "local" : "codex") +
      "]",
  ).checked = true;
  if (skillScope) {
    container.querySelector(
      "input[name=providerMode][value=" +
        (settings.providerMode === "custom" ? "custom" : "default") +
        "]",
    ).checked = true;
    container.querySelector(".inherited").textContent =
      "App default · " +
      (state.providerDefaults.provider === "local"
        ? "Local model · " + state.providerDefaults.localAddress
        : "Codex");
  }
  function read() {
    return {
      providerMode: skillScope
        ? container.querySelector("input[name=providerMode]:checked").value
        : "custom",
      provider: controls.querySelector("input[type=radio]:checked").value,
      localAddress: address.value.trim(),
      localModel: model.value.trim(),
    };
  }
  function update() {
    address.setCustomValidity("");
    const value = read(),
      inherit = value.providerMode === "default";
    controls.hidden = inherit;
    controls.disabled = inherit || !!run;
    if (skillScope) container.querySelector(".inherited").hidden = !inherit;
    const showLocal = !inherit && value.provider === "local";
    container.querySelector(".local-fields").hidden = !showLocal;
    address.disabled = model.disabled = !showLocal || !!run;
    onChange(inherit ? state.providerDefaults.provider : value.provider);
  }
  container.querySelectorAll("input").forEach((el) => (el.disabled = !!run));
  container.onchange = update;
  address.oninput = () => address.setCustomValidity("");
  update();
  return () => {
    const value = read();
    if (value.providerMode === "custom" && value.provider === "local") {
      try {
        value.localAddress = apiBase(value.localAddress).replace(/\/$/, "");
      } catch (error) {
        address.setCustomValidity(error.message);
        address.reportValidity();
        return null;
      }
    }
    return value;
  };
}
$("#openOptions").onclick = () => {
  const dialog = $("#appOptions");
  const read = providerControls(
    $("#globalProvider"),
    state.providerDefaults,
    false,
  );
  $("#optionsForm .apply").disabled = !!run;
  $("#optionsForm").onsubmit = (e) => {
    e.preventDefault();
    if (run) return;
    const settings = read();
    if (!settings) return;
    const { provider, localAddress, localModel } = settings;
    state.providerDefaults = { provider, localAddress, localModel };
    save();
    dialog.close();
    inspector();
    status("Default provider saved");
  };
  dialog.showModal();
};
$("#closeOptions").onclick = () => $("#appOptions").close();

function inspector() {
  const a = get(selected),
    ins = $("#ins");
  if (!a) {
    ins.textContent = "Add a skill to configure it.";
    return;
  }
  ins.innerHTML =
    '<div class="profile" style="--card:' +
    a.color +
    '"><canvas class="sprite"></canvas><div><strong>' +
    escape(a.name) +
    "</strong><small>" +
    roles[a.type][1] +
    '</small></div></div><div class="tabs">' +
    ["Configure", "Routes"]
      .map(
        (t) =>
          '<button class="' +
          (t === tab ? "active" : "") +
          '">' +
          t +
          "</button>",
      )
      .join("") +
    '</div><div class="form"></div>';
  art(ins.querySelector("canvas"), a.type);
  ins.querySelectorAll(".tabs button").forEach(
    (el) =>
      (el.onclick = () => {
        tab = el.textContent;
        inspector();
      }),
  );
  const form = ins.querySelector(".form");
  if (tab === "Configure") {
    form.innerHTML =
      '<label for="name">Skill name</label><input type="text" id="name" required maxlength="100"><label for="system">Skill instructions</label><textarea id="system"></textarea><label for="prompt">Step directions</label><textarea id="prompt"></textarea><div id="skillProvider"></div><div id="codexModelField"><label for="model">Codex model</label><input type="text" id="model" maxlength="100" placeholder="Local Codex default" title="Enter a model ID supported by your Codex CLI, or leave blank for its configured default."></div><label for="creativity">Creativity <span class="val">' +
      a.creativity +
      '%</span></label><input type="range" min="0" max="100" id="creativity"><div class="range-ends"><span>Precise</span><span>Imaginative</span></div><button class="apply">✓ &nbsp; Save changes</button>';
    for (const key of ["name", "system", "prompt", "creativity", "model"]) {
      const el = form.querySelector("#" + key);
      el.value = a[key] ?? "";
      el.disabled = !!run;
    }
    const readProvider = providerControls(
      $("#skillProvider"),
      a,
      true,
      (provider) => {
        $("#codexModelField").hidden = provider !== "codex";
      },
    );
    form.querySelector(".apply").disabled = !!run;
    $("#creativity").oninput = (e) =>
      (form.querySelector(".val").textContent = e.target.value + "%");
    form.querySelector(".apply").onclick = () => {
      const name = $("#name").value.trim();
      if (!name) {
        $("#name").focus();
        status("Enter a skill name");
        return;
      }
      const settings = readProvider();
      if (!settings) return;
      Object.assign(a, settings);
      a.name = name;
      a.system = $("#system").value;
      a.prompt = $("#prompt").value;
      a.creativity = +$("#creativity").value;
      a.model = $("#model").value.trim();
      save();
      render();
      inspector();
      status(a.name + " settings saved");
      log("Settings", a.name + " updated.");
    };
  } else {
    const entry = document.createElement("button");
    entry.className = "apply";
    entry.textContent =
      a.id === state.entry ? "▶ Entry skill" : "Set as entry skill";
    entry.disabled = !!run || a.id === state.entry;
    entry.onclick = () => {
      state.entry = a.id;
      save();
      render();
      inspector();
    };
    form.append(entry);
    const label = document.createElement("h3");
    label.textContent = "Outgoing routes";
    form.append(label);
    const links = state.edges.filter((edge) => edge[0] === a.id);
    if (!links.length) form.append("The session finishes after this skill.");
    for (const edge of links) {
      const row = document.createElement("div"),
        caption = document.createElement("label"),
        condition = document.createElement("input"),
        remove = document.createElement("button");
      row.className = "route-row";
      caption.textContent = "To " + get(edge[1]).name;
      condition.type = "text";
      condition.value = edge[2] || "";
      condition.placeholder =
        links.length === 1 ? "Always continue" : "When should this path run?";
      condition.disabled = !!run;
      condition.oninput = () => {
        edge[2] = condition.value;
        save();
        paths();
      };
      remove.textContent = "Remove route";
      remove.className = "smallbtn";
      remove.disabled = !!run;
      remove.onclick = () => {
        state.edges = state.edges.filter((e) => e !== edge);
        save();
        render();
        inspector();
      };
      caption.append(condition);
      row.append(caption, remove);
      form.append(row);
    }
    const del = document.createElement("button");
    del.className = "apply";
    del.textContent = "Remove skill";
    del.disabled = !!run;
    del.onclick = () => {
      state.skills = state.skills.filter((n) => n !== a);
      state.edges = state.edges.filter((e) => !e.includes(a.id));
      selected = state.skills[0]?.id;
      if (state.entry === a.id) state.entry = selected;
      save();
      render();
      inspector();
    };
    form.append(del);
  }
}
function bubble(a, text) {
  document.querySelectorAll(".bubble").forEach((el) => el.remove());
  document
    .querySelectorAll(".talking")
    .forEach((el) => el.classList.remove("talking"));
  if (!a) return;
  node(a.id).classList.add("talking");
  const b = document.createElement("div");
  b.className = "bubble";
  if (a.y < 0.38) {
    b.style.top = "85%";
    b.style.bottom = "auto";
  }
  if (a.x > 0.65) {
    b.style.left = "auto";
    b.style.right = "25%";
  }
  b.textContent = text;
  node(a.id).append(b);
}
$("#editGoal").onclick = () => {
  $("#goal").value = state.goal;
  $("#goal").disabled = !!run;
  $("#briefForm button").disabled = !!run;
  $("#briefDialog").showModal();
};
$("#closeBrief").onclick = () => $("#briefDialog").close();
$("#briefForm").onsubmit = (e) => {
  e.preventDefault();
  const goal = $("#goal").value.trim();
  if (!goal || run) return;
  state.goal = goal;
  save();
  $("#briefDialog").close();
};
$("#max").value = state.max;
$("#max").onchange = (e) => {
  state.max = Math.max(1, Math.min(200, Math.round(+e.target.value) || 12));
  e.target.value = state.max;
  save();
};
async function post(endpoint, body, signal) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error);
  return data;
}
$("#play").onclick = async () => {
  if (run) {
    run.abort();
    return;
  }
  if (!state.entry) {
    status("Add an entry skill to run");
    return;
  }
  run = new AbortController();
  const signal = run.signal;
  $("#play").textContent = "■ Stop run";
  $("#max").disabled = true;
  total = 0;
  $("#msgCount").textContent = "0 steps";
  inspector();
  try {
    const definition = {
      skills: state.skills.map((skill) =>
        sessionSkill(skill, state.providerDefaults),
      ),
      edges: state.edges,
      entry: state.entry,
      goal: state.goal,
      max: state.max,
    };
    const session = await post("/api/sessions", definition, signal);
    let next = state.entry;
    log("Run", state.goal);
    while (next) {
      const skill = get(next);
      bubble(skill, "Working…");
      status("Running " + skill.name);
      const step = await post(
        "/api/step",
        { session: session.id, expectedStep: total },
        signal,
      );
      total = step.number;
      $("#msgCount").textContent = total + (total === 1 ? " step" : " steps");
      log(skill.name, step.message);
      if (step.files.length) log("Files", step.files.join(", "));
      current = step.next ? [next, step.next] : null;
      paths();
      bubble(skill, step.message.slice(0, 90));
      if (step.next) log("Route", skill.name + " → " + get(step.next).name);
      next = step.next;
      if (!next) {
        const end = step.limited ? "Step limit reached" : "Workflow complete";
        status(end);
        log("Run", end);
      } else await new Promise((r) => setTimeout(r, 500));
      signal.throwIfAborted();
    }
  } catch (error) {
    status(signal.aborted ? "Run stopped" : "Run paused · check log");
    log("Run", signal.aborted ? "Stopped" : error.message);
  } finally {
    run = null;
    current = null;
    bubble(null);
    paths();
    $("#play").textContent = "▶ Run workflow";
    $("#max").disabled = false;
    inspector();
  }
};
art($('[data-art="brand"]'), 0);
save();
setMode("select");
render();
inspector();
new ResizeObserver(paths).observe(field);
log("System", "Flow studio ready.");
log("Canvas", state.skills.length + " skills on the canvas.");

$("#archive").onclick = async () => {
  const dialog = $("#archives"),
    list = $("#savedSessions");
  dialog.showModal();
  list.textContent = "Loading sessions…";
  try {
    const res = await fetch("/api/sessions");
    if (!res.ok) throw Error("Could not load saved sessions.");
    const { sessions } = await res.json();
    list.replaceChildren();
    if (!sessions.length)
      list.textContent = "Run a workflow to create an archive.";
    for (const id of sessions) {
      const row = document.createElement("li"),
        link = document.createElement("a");
      const iso = id
        .split("_")[0]
        .replace(/T(\d\d)-(\d\d)-(\d\d)/, "T$1:$2:$3");
      const timestamp = document.createElement("time");
      timestamp.dateTime = iso;
      timestamp.textContent = new Date(iso).toLocaleString();
      link.href = "/api/sessions/" + id + ".zip";
      link.download = id + ".zip";
      link.textContent = "Download ZIP";
      row.append(timestamp, link);
      list.append(row);
    }
  } catch (error) {
    list.textContent = error.message;
  }
};
$("#closeArchives").onclick = () => $("#archives").close();
