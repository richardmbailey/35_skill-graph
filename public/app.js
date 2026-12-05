import { apiBase, defaultProvider, sessionAgent } from "./provider-config.js";
import { roles, plainType, art } from "./art.js";
import { graph } from "./graph.js";
const $ = (s) => document.querySelector(s),
  field = $("#field"),
  store = "agent-arcade-v1";
const escape = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
function agent(type, x, y) {
  const [name, , color, system, prompt] = roles[type];
  return {
    id: crypto.randomUUID(),
    type,
    name,
    color,
    system,
    prompt,
    x,
    y,
    creativity: 60,
    limit: 4000,
  };
}
function initial() {
  const agents = [
    agent(0, 0.5, 0.2),
    agent(1, 0.22, 0.5),
    agent(2, 0.78, 0.5),
    agent(3, 0.5, 0.79),
  ];
  return {
    agents,
    edges: [
      [0, 1],
      [0, 2],
      [1, 3],
      [2, 3],
    ].map(([a, b]) => [agents[a].id, agents[b].id]),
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
let selected = state.agents[0]?.id,
  tab = "Configure",
  mode = "select",
  start = null,
  drag = null,
  temp = null,
  scale = 1,
  run = null,
  current = null,
  total = 0;
const get = (id) => state.agents.find((a) => a.id === id),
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
  function route(a, b, color, hot) {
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
    routes.push({
      points: [
        [x1, y1],
        [horiz ? mx : x1, horiz ? y1 : my],
        [horiz ? mx : x2, horiz ? y2 : my],
        [x2, y2],
      ],
      color,
      hot,
    });
  }
  for (const [a, b] of state.edges)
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
      );
  if (temp && start) route(get(start), temp, "#77608e", true);
  draw(w, h, routes);
}
function render() {
  const area = $("#nodes");
  area.replaceChildren();
  for (const a of state.agents) {
    const n = document.createElement("div");
    n.id = a.id;
    n.tabIndex = 0;
    n.className = "node" + (a.id === selected ? " selected" : "");
    n.setAttribute("aria-label", a.name + " agent");
    n.style.cssText =
      "--card:" + a.color + ";left:" + a.x * 100 + "%;top:" + a.y * 100 + "%";
    n.innerHTML =
      '<canvas class="sprite"></canvas><strong>' +
      escape(a.name) +
      "</strong><small>" +
      roles[a.type][1] +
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
    state.agents.length + " agents · " + state.edges.length + " links";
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
  state.edges.push([a, b]);
  save();
  render();
  inspector();
  log("Link", get(a).name + " → " + get(b).name);
  status("Ready to play");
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
  const a = agent(
    type,
    Math.min(0.88, Math.max(0.12, p.x)),
    Math.min(0.84, Math.max(0.16, p.y)),
  );
  const used = state.agents.map((a) => a.name);
  for (let i = 2; used.includes(a.name); i++) a.name = roles[type][0] + " " + i;
  state.agents.push(a);
  selected = a.id;
  tab = "Configure";
  save();
  render();
  inspector();
  log("Canvas", a.name + " joined the team.");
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
    name +
    "</strong><small>" +
    role +
    '</small></span><span class="grip">⠿</span>';
  art(el.querySelector("canvas"), i);
  el.ondragstart = (e) => e.dataTransfer.setData("text/agent", String(i));
  el.onclick = () =>
    add(i, { x: 0.32 + Math.random() * 0.3, y: 0.36 + Math.random() * 0.3 });
  $("#roles").append(el);
}
field.ondragover = (e) => e.preventDefault();
field.ondrop = (e) => {
  e.preventDefault();
  const t = e.dataTransfer.getData("text/agent");
  if (/^\d+$/.test(t) && roles[Number(t)]) add(Number(t), pos(e));
};
function setMode(m) {
  mode = m;
  start = null;
  temp = null;
  $("#pointer").classList.toggle("on", m === "select");
  $("#link").classList.toggle("on", m === "link");
  status(m === "link" ? "Select a sender, then a recipient" : "Ready to play");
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
  agentScope,
  onChange = () => {},
) {
  const prefix = agentScope ? "agent" : "global";
  const choice =
    settings.providerMode === "custom" || !agentScope
      ? settings
      : state.providerDefaults;
  const customSettings = agentScope && !settings.provider ? choice : settings;
  container.innerHTML =
    (agentScope
      ? '<fieldset class="provider-group"><legend>Model provider</legend><label><input type="radio" name="providerMode" value="default"> Use default</label><label><input type="radio" name="providerMode" value="custom"> Specify for this agent</label><small class="inherited"></small></fieldset>'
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
    'Address" type="text" placeholder="http://127.0.0.1:1234/v1"><small>The Agent Arcade server connects to this address.</small>' +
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
  if (agentScope) {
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
      providerMode: agentScope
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
    if (agentScope) container.querySelector(".inherited").hidden = !inherit;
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
    ins.textContent = "Add an agent to configure it.";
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
    ["Configure", "Memory", "Links"]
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
      '<label for="name">Agent name</label><input type="text" id="name" required maxlength="100"><label for="system">System prompt</label><textarea id="system"></textarea><label for="prompt">Main prompt</label><textarea id="prompt"></textarea><div id="agentProvider"></div><div id="codexModelField"><label for="model">Codex model</label><input type="text" id="model" maxlength="100" placeholder="Local Codex default" title="Enter a model ID supported by your Codex CLI, or leave blank for its configured default."></div><label for="creativity">Creativity <span class="val">' +
      a.creativity +
      '%</span></label><input type="range" min="0" max="100" id="creativity"><div class="range-ends"><span>Precise</span><span>Imaginative</span></div><button class="apply">✓ &nbsp; Save changes</button>';
    for (const key of ["name", "system", "prompt", "creativity", "model"]) {
      const el = form.querySelector("#" + key);
      el.value = a[key] ?? "";
      el.disabled = !!run;
    }
    const readProvider = providerControls(
      $("#agentProvider"),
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
        status("Enter an agent name");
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
  } else if (tab === "Memory") {
    form.innerHTML =
      '<label for="limit">Compaction limit <span class="val">' +
      a.limit +
      ' chars</span></label><input id="limit" type="range" min="500" max="16000" step="100"><p class="note">Older messages are summarized first. Recent messages stay in full when they fit.</p><label>Markdown memory</label><pre id="memoryText">Loading…</pre>';
    const limit = $("#limit");
    limit.value = a.limit;
    limit.disabled = !!run;
    limit.oninput = () => {
      a.limit = +limit.value;
      form.querySelector(".val").textContent = a.limit + " chars";
      save();
    };
    const pre = $("#memoryText");
    fetch("/api/memory/" + a.id)
      .then((r) => r.json())
      .then(
        (d) =>
          (pre.textContent =
            d.text || "Memory is empty. Play a session to add messages."),
      )
      .catch(() => (pre.textContent = "Memory could not be loaded."));
  } else {
    form.innerHTML = "<label>Outgoing links</label>";
    const links = state.edges.filter((e) => e[0] === a.id);
    if (!links.length) form.append("Drag a port to another agent to connect.");
    for (const e of links) {
      const b = document.createElement("button");
      b.className = "smallbtn";
      b.textContent = get(e[1]).name + " ×";
      b.title = "Remove this link";
      b.disabled = !!run;
      b.onclick = () => {
        state.edges = state.edges.filter((l) => l !== e);
        save();
        render();
        inspector();
      };
      form.append(b);
    }
    const del = document.createElement("button");
    del.className = "apply";
    del.textContent = "Remove agent";
    del.disabled = !!run;
    del.onclick = () => {
      state.agents = state.agents.filter((n) => n !== a);
      state.edges = state.edges.filter((e) => !e.includes(a.id));
      selected = state.agents[0]?.id;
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
state.boardLimit ??= 20;
let board = { turn: 0, limit: state.boardLimit, active: [], expiring: [] };
function renderBoard() {
  $("#boardCount").textContent = board.active.length + board.expiring.length;
  $("#activeTitle").textContent =
    "Active notices · " + board.active.length + " / " + board.limit;
  $("#expiringTitle").textContent =
    "Expiring notices · " + board.expiring.length;
  for (const [kind, posts] of [
    ["active", board.active],
    ["expiring", board.expiring],
  ]) {
    const list = $("#" + kind + "Notices");
    list.replaceChildren();
    if (!posts.length) {
      const empty = document.createElement("li");
      empty.className = "empty-notices";
      empty.textContent =
        kind === "active"
          ? "No active notices."
          : "No notices awaiting deletion.";
      list.append(empty);
    }
    for (const post of posts) {
      const row = document.createElement("li");
      const byline = document.createElement("strong");
      const text = document.createElement("p");
      byline.textContent = post.author + " · notice #" + post.id;
      text.textContent = post.text;
      row.append(byline, text);
      if (post.expires) {
        const countdown = document.createElement("small");
        const left = post.expires - (board.checks ?? board.turn);
        countdown.textContent =
          "Deleted after " +
          left +
          (board.checks === undefined ? " more turn" : " more team check") +
          (left === 1 ? "" : "s");
        row.append(countdown);
      }
      list.append(row);
    }
  }
}
async function refreshBoard() {
  const id = state.lastSession;
  if (!id) return;
  try {
    const res = await fetch("/api/sessions/" + id + "/board");
    if (!res.ok) throw Error("Could not load the saved notice board.");
    const saved = await res.json();
    if (
      id === state.lastSession &&
      (saved.turn > board.turn ||
        (saved.turn === board.turn &&
          (saved.checks ?? 0) >= (board.checks ?? 0)))
    ) {
      board = saved;
      renderBoard();
    }
  } catch (error) {
    status(error.message);
  }
}
$("#boardLimit").value = state.boardLimit;
$("#boardLimit").onchange = (event) => {
  const input = event.target;
  state.boardLimit = Math.max(
    1,
    Math.min(100, Math.round(Number(input.value)) || 20),
  );
  input.value = state.boardLimit;
  if (!state.lastSession) board.limit = state.boardLimit;
  save();
  renderBoard();
};
$("#openBoard").onclick = () => {
  $("#noticeBoard").showModal();
  refreshBoard();
};
$("#closeBoard").onclick = () => $("#noticeBoard").close();
renderBoard();
refreshBoard();
$("#max").value = state.max;
$("#max").onchange = (e) => {
  state.max = Math.max(1, Math.min(200, Math.round(+e.target.value) || 12));
  e.target.value = state.max;
  save();
};
async function teamBoardCheck(session, signal) {
  status("Team board check · " + state.agents.length + " agents");
  const response = await fetch("/api/board-check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session, expectedTurn: total }),
    signal,
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  const posted = result.board.nextId - board.nextId;
  board = result.board;
  renderBoard();
  log(
    "Board",
    "All " +
      state.agents.length +
      " agents checked · " +
      posted +
      (posted === 1 ? " new notice." : " new notices."),
  );
  if (tab === "Memory") inspector();
}
$("#play").onclick = async () => {
  if (run) {
    run.abort();
    return;
  }
  if (!state.agents.length) {
    status("Add an agent before playing");
    return;
  }
  run = new AbortController();
  const signal = run.signal;
  $("#play").textContent = "■  Stop session";
  $("#max").disabled = true;
  total = 0;
  $("#msgCount").textContent = "0 messages";
  inspector();
  const roster = state.agents.map((agent) =>
    sessionAgent(agent, state.providerDefaults),
  );
  const sessionAgents = new Map(roster.map((agent) => [agent.id, agent]));
  const turns = new Map();
  let next = selected;
  log("Session", "Session started.");
  try {
    const response = await fetch("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardLimit: state.boardLimit,
        agents: roster,
      }),
      signal,
    });
    const session = await response.json();
    if (!response.ok) throw Error(session.error);
    state.lastSession = session.id;
    board = session.board;
    renderBoard();
    save();
    await teamBoardCheck(session.id, signal);
    while (state.edges.length && total < state.max && !signal.aborted) {
      const min = Math.min(...state.edges.map((e) => turns.get(e) || 0));
      const available = state.edges.filter((e) => (turns.get(e) || 0) === min),
        edge = available.find((e) => e[0] === next) || available[0];
      turns.set(edge, min + 1);
      const from = sessionAgents.get(edge[0]),
        to = sessionAgents.get(edge[1]);
      current = edge;
      paths();
      bubble(from, "··· → " + to.name);
      status(from.name + " is talking to " + to.name);
      const res = await fetch("/api/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from,
          to,
          session: session.id,
          expectedTurn: total,
        }),
        signal,
      });
      const data = await res.json();
      if (!res.ok) throw Error(data.error);
      board = data.board;
      renderBoard();
      total++;
      $("#msgCount").textContent =
        total + " message" + (total === 1 ? "" : "s");
      bubble(
        from,
        data.message.slice(0, 115) + (data.message.length > 115 ? "…" : ""),
      );
      log(from.name + " → " + to.name, data.message);
      if (data.files.length) log("Files", data.files.join(", "));
      next = to.id;
      if (tab === "Memory") inspector();
      await new Promise((r) => setTimeout(r, 1400));
      if (!signal.aborted && (board.active.length || board.expiring.length)) {
        bubble(null);
        current = null;
        paths();
        await teamBoardCheck(session.id, signal);
      }
    }
    status(signal.aborted ? "Session stopped" : "Session complete");
    log(
      "Session",
      signal.aborted
        ? "Stopped."
        : state.edges.length
          ? "Message limit reached."
          : "Opening board check complete. No direct links.",
    );
  } catch (e) {
    status(signal.aborted ? "Session stopped" : "Session paused · check log");
    log(
      signal.aborted ? "Session" : "Error",
      signal.aborted ? "Stopped." : e.message,
    );
  } finally {
    run = null;
    current = null;
    bubble(null);
    paths();
    $("#play").innerHTML = "▶ &nbsp; Play session";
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
log("System", "Playground initialized.");
log("Canvas", state.agents.length + " agents connected to the workspace.");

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
      list.textContent = "Play a session to start an archive.";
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
