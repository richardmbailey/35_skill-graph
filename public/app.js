import { apiBase, codexLocalProviders, defaultCodexLocalProvider, defaultProvider, isCodexProvider, isControlBlock, isHumanReview, isIfBlock, isPromptMessage, reasoningEfforts, reviewResponseLimit, reviewResponseModes, rewriteRoute, sessionSkill, skillProvider, usesSkillOutcome, usesTestAudit, validModelId } from "./provider-config.js";
import { templates, plainType, art } from "./art.js";
import { graph } from "./graph.js";
import { fitCanvasAxis, fitCanvasView, maximumZoom, minimumZoom, nextZoom } from "./canvas-geometry.js";
import { enableLogResize } from "./pane-layout.js";
import { promptDetails } from "./prompt-view.js";
const $ = (s) => document.querySelector(s),
  field = $("#field"),
  canvasWorld = $("#world"),
  store = "skill-arcade-v1";
const sidebarTabs = [...$("#sidebarTabs").querySelectorAll('[role="tab"]')];
const sidebarPreference = "skill-graph-sidebar-view";
function selectSidebarTab(active) {
  for (const tab of sidebarTabs) {
    const selected = tab === active;
    tab.setAttribute("aria-selected", selected);
    tab.tabIndex = selected ? 0 : -1;
    document.getElementById(tab.getAttribute("aria-controls")).hidden = !selected;
  }
  sessionStorage.setItem(sidebarPreference, active.id);
}
selectSidebarTab(sidebarTabs.find((tab) => tab.id === sessionStorage.getItem(sidebarPreference)) ?? sidebarTabs[0]);
sidebarTabs.forEach((tab, index) => {
  tab.onclick = () => selectSidebarTab(tab);
  tab.onkeydown = (event) => {
    let next;
    if (event.key === "ArrowLeft") next = (index + sidebarTabs.length - 1) % sidebarTabs.length;
    else if (event.key === "ArrowRight") next = (index + 1) % sidebarTabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = sidebarTabs.length - 1;
    else return;
    event.preventDefault();
    selectSidebarTab(sidebarTabs[next]);
    sidebarTabs[next].focus();
  };
});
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
const promptType = roles.push(["Prompt message", "Append text", "#d5efbd"]) - 1;
const ifType = roles.push(["If", "Branch on outcome", "#f8df92"]) - 1;
const reviewType = roles.push(["Human review", "Pause for a decision", "#c7e1ee"]) - 1;
const promptIcon = '<span class="prompt-icon" aria-hidden="true"></span>';
const ifIcon = '<span class="if-icon" aria-hidden="true"></span>';
const reviewIcon = '<span class="review-icon" aria-hidden="true"></span>';
const outcomeLabels = { pass: "Pass", fail: "Fail" };
const bundled = new Set(templates.map((template) => template[3]));
for (const [slug, instructions] of Object.entries(definitions)) {
  if (!bundled.has(slug))
    roles.push([slug, "Markdown skill", "#d4e4df", instructions, ""]);
}
function skill(type, x, y) {
  const [name, , color, system, prompt, installed] = roles[type];
  const block = {
    id: crypto.randomUUID(),
    name,
    color,
    x,
    y,
  };
  if (type === promptType) return { ...block, kind: "prompt-message", prompt: "" };
  if (type === ifType) return { ...block, kind: "if", prompt: "", auditFolder: ".suite-audit-state" };
  if (type === reviewType) return { ...block, kind: "human-review", prompt: "", responseMode: "optional" };
  return {
    ...block,
    type: type >= templates.length ? plainType : type,
    system,
    prompt,
    ...(installed ? { skillPath: installed.path } : {}),
    creativity: 60,
  };
}
const initialPromptTemplate = `Software to build
[Describe the problem and who will use the software.]

Required behaviour
[Describe what it must do and how it should handle failures.]

Constraints
[List any platform, dependency, or other requirements.]

Acceptance checks
[Describe how to verify the result.]

Delivery format
[Specify the files or package to deliver.]`;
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
    goal: initialPromptTemplate,
    edges: [
      [0, 1, ""],
      [1, 2, ""],
      [2, 1, "Needs revision"],
      [2, 3, "Approved"],
    ].map(([a, b, condition]) => [skills[a].id, skills[b].id, condition]),
    max: Number($("#max").defaultValue),
  };
}
let state;
try {
  state = JSON.parse(localStorage.getItem(store));
} catch {}
const existingDraft = Boolean(state);
state ||= initial();
const initialPromptNode = {
  id: "initial-prompt",
  name: "Initial prompt",
  x: 0.17,
  y: 0.17,
  color: "#d5efbd",
};
state.initialPrompt ||= { ...initialPromptNode };
state.providerDefaults = { ...defaultProvider, ...state.providerDefaults };
state.workflow ||= { id: null, revision: 0, name: "", saved: existingDraft ? null : workflowFingerprint("", workflowDefinition()) };
function save() {
  localStorage.setItem(store, JSON.stringify(state));
  syncWorkflowControls();
}
let selected = state.initialPrompt.id,
  tab = "Configure",
  mode = "select",
  start = null,
  drag = null,
  temp = null,
  scale = 1,
  effectiveScale = 1,
  pan = { x: 0, y: 0 },
  panDrag = null,
  run = null,
  current = null,
  total = 0;
let workflowBusy = false, inspectorEdited = false;
const resumeUrl = new URL(location.href);
let resumeId = resumeUrl.searchParams.get("resume");
const get = (id) => id === state.initialPrompt.id ? state.initialPrompt : state.skills.find((a) => a.id === id),
  node = (id) => document.getElementById(id),
  draw = graph($("#wires"));
const category = (a) => isIfBlock(a) ? roles[ifType][1] : isPromptMessage(a) ? roles[promptType][1] : isHumanReview(a) ? roles[reviewType][1] : a.skillPath ? "Installed Codex skill" : roles[a.type][1];
const blockIcon = (a) => isIfBlock(a) ? ifIcon : isPromptMessage(a) ? promptIcon : isHumanReview(a) ? reviewIcon : '<canvas class="sprite"></canvas>';
function log(tag, message, input, multiline = false, time = new Date()) {
  const row = document.createElement("div");
  row.className = "entry";
  row.innerHTML =
    '<time class="entry-time">' +
    (time === null ? "—" : new Date(time).toLocaleTimeString("en-GB")) +
    '</time><span class="tag">' +
    escape(tag) +
    '</span><div class="entry-content"><span></span></div>';
  const content = row.querySelector(".entry-content");
  const text = content.querySelector("span");
  text.textContent = message;
  text.classList.toggle("multiline", multiline);
  const viewer = input ? promptDetails(input) : null;
  if (viewer) content.append(viewer.details);
  $("#logs").append(row);
  $("#logs").scrollTop = $("#logs").scrollHeight;
  return (updated) => {
    text.textContent = updated;
    viewer?.refresh();
  };
}
function logStep(block, message, session, number, time) {
  const control = isControlBlock(block);
  return log(block.name, message, control ? undefined : { session, number }, control, time);
}
function logInitialPrompt(flow, session) {
  const input = flow.skills.some((skill) => !isControlBlock(skill) && isCodexProvider(skill.provider)) ? { session, number: 0 } : undefined;
  log("Initial prompt", flow.goal, input);
}
function logRunSettings(skills, preflight) {
  const runtimes = new Set();
  for (const skill of skills.filter((block) => !isControlBlock(block))) {
    if (skill.provider === "codex")
      runtimes.add(`Codex · ${skill.model || "CLI default model"} · ${skill.reasoningEffort || "CLI default"} reasoning`);
    else if (skill.provider === "codex-local")
      runtimes.add(`Codex + ${codexLocalProviders[skill.codexLocalProvider]} · ${skill.codexLocalModel}`);
    else runtimes.add(`Local model · ${skill.localModel || "server default model"}`);
  }
  if (runtimes.size) log("Runtime", [...runtimes].join("\n"), undefined, true);
  if (preflight) log("Browser preflight", preflight.message);
}
function logStepResult(step, nodes) {
  const time = step.time ?? null;
  if (step.files.length) log("Files", step.files.join(", "), undefined, false, time);
  if (step.isolatedTest) {
    const { status, message, output } = step.isolatedTest;
    log("Isolated tests", [status.replaceAll("_", " ") + " · " + message, output].filter(Boolean).join("\n\n"), undefined, true, time);
  }
  if (step.next) log("Route", step.name + " → " + nodes.get(step.next)?.name, undefined, false, time);
  if (step.pauseReason && step.next) log("Run paused", step.pauseReason, undefined, false, time);
}
function restoreRunLog({ flow, history, preflight, failures = [] }, session) {
  $("#logs").replaceChildren();
  logRunSettings(flow.skills, preflight);
  logInitialPrompt(flow, session);
  const nodes = new Map(flow.skills.map((block) => [block.id, block]));
  const byStep = new Map();
  for (const failure of failures) {
    if (!byStep.has(failure.number)) byStep.set(failure.number, []);
    byStep.get(failure.number).push(failure);
  }
  for (const step of history) {
    for (const failure of byStep.get(step.number) ?? [])
      log("Step failed", failure.error, undefined, false, failure.time);
    logStep(nodes.get(step.skill), step.message, session, step.number, step.time ?? null);
    logStepResult(step, nodes);
  }
  const pending = nodes.get(history.length ? history.at(-1).next : flow.entry);
  if (pending) {
    for (const failure of byStep.get(history.length + 1) ?? [])
      log("Step failed", failure.error, isControlBlock(pending) ? undefined : { session, number: history.length + 1 }, false, failure.time);
  }
  return pending;
}
const status = (t) => ($("#status").textContent = t);
function paths() {
  const viewport = field.getBoundingClientRect();
  const routes = [];
  const positions = new Map([...$("#nodes").children].map((element) => {
    const rect = element.getBoundingClientRect();
    return [element.id, {
      id: element.id,
      x: rect.left - viewport.left + rect.width / 2,
      y: rect.top - viewport.top + rect.height / 2,
      width: rect.width,
      height: rect.height,
    }];
  }));
  const labels = $("#routeLabels");
  labels.replaceChildren();
  function route(a, b, color, hot, labelText) {
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const horiz = Math.abs(dx) > Math.abs(dy) * 1.7;
    const sign = Math.sign(horiz ? dx : dy) || 1;
    const x1 = a.x + (horiz ? sign * a.width / 2 : 0),
      y1 = a.y + (horiz ? 0 : sign * a.height / 2);
    const x2 = b.x - (horiz ? sign * b.width / 2 : 0),
      y2 = b.y - (horiz ? 0 : sign * b.height / 2);
    const mx = (x1 + x2) / 2,
      my = (y1 + y2) / 2;
    const paired = state.edges.some((e) => e[0] === b.id && e[1] === a.id);
    const bend = paired ? sign * 28 * effectiveScale : 0;
    if (labelText) {
      const label = document.createElement("span");
      label.textContent = labelText;
      label.title = labelText;
      label.style.left = mx + (horiz ? 0 : bend * 0.75) + "px";
      label.style.top = my + (horiz ? bend * 0.75 : 0) - 12 * effectiveScale + "px";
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
    if (positions.has(a) && positions.has(b))
      route(
        positions.get(a),
        positions.get(b),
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
            ][get(b).type] ?? "#67968a",
        current?.[0] === a && current[1] === b,
        isIfBlock(get(a)) && !usesSkillOutcome(get(a)) && Object.hasOwn(outcomeLabels, condition)
          ? outcomeLabels[condition]
          : undefined,
      );
  const entry = positions.get(state.entry);
  if (entry) route(positions.get(state.initialPrompt.id), entry, "#67968a", false);
  if (temp && positions.has(start)) route(positions.get(start), { ...temp, width: 0, height: 0 }, "#77608e", true);
  draw(field.clientWidth, field.clientHeight, routes, effectiveScale);
}
function render() {
  const area = $("#nodes");
  area.replaceChildren();
  for (const a of [state.initialPrompt, ...state.skills]) {
    const opening = a === state.initialPrompt;
    const control = isControlBlock(a);
    const n = document.createElement("div");
    n.id = a.id;
    n.tabIndex = 0;
    n.className = "node" + (opening ? " initial-prompt" : control ? " control-block" : "") + (a.id === selected ? " selected" : "");
    n.setAttribute("aria-label", a.name + (opening || control ? "" : " skill"));
    n.style.cssText =
      "--card:" + a.color + ";left:" + a.x * 100 + "%;top:" + a.y * 100 + "%";
    n.innerHTML =
      (opening ? "" : blockIcon(a)) + "<strong>" +
      escape(a.name) +
      "</strong>" +
      (opening ? "" : "<small>" + (a.id === state.entry ? (control ? "▶ First step" : "▶ First skill") : category(a)) + "</small>") +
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
    if (!opening && !control) art(n.querySelector("canvas"), a.type);
    area.append(n);
    n.onkeydown = (e) => {
      if (e.key === "Enter") select(a.id);
    };
    n.onpointerdown = (e) => {
      if (run || panDrag || !e.isPrimary || e.button !== 0) return;
      e.preventDefault();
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
        temp = canvasPoint(e);
        drag = { wire: true };
        return;
      }
      select(a.id);
      const bounds = n.getBoundingClientRect();
      drag = { id: a.id, dx: e.clientX - bounds.left - bounds.width / 2, dy: e.clientY - bounds.top - bounds.height / 2 };
    };
  }
  const blocks = state.skills.length;
  const links = state.edges.length + Number(Boolean(state.entry));
  const noun = state.skills.some(isControlBlock) ? "block" : "skill";
  $("#counts").textContent = `${blocks} ${noun}${blocks === 1 ? "" : "s"} · ${links} link${links === 1 ? "" : "s"}`;
  paths();
}
function canvasPoint(e) {
  const bounds = field.getBoundingClientRect();
  return { x: e.clientX - bounds.left, y: e.clientY - bounds.top };
}
function pos(e) {
  const r = canvasWorld.getBoundingClientRect();
  return {
    x: (e.clientX - r.left) / r.width,
    y: (e.clientY - r.top) / r.height,
  };
}
function fittedNodePosition(point, element, viewport, world) {
  const portClearance = 7;
  const insetX = (element.offsetWidth / 2 + portClearance) * effectiveScale;
  const insetY = (element.offsetHeight / 2 + portClearance) * effectiveScale;
  return {
    x: fitCanvasAxis(point.x, world.left, world.width, viewport.left, viewport.width, insetX),
    y: fitCanvasAxis(point.y, world.top, world.height, viewport.top, viewport.height, insetY),
  };
}
function setNodePosition(element, point) {
  element.style.left = point.x * 100 + "%";
  element.style.top = point.y * 100 + "%";
}
function select(id) {
  selected = id;
  document
    .querySelectorAll(".node")
    .forEach((n) => n.classList.toggle("selected", n.id === id));
  inspector();
}
function connect(a, b) {
  if (b === state.initialPrompt.id) {
    status("The initial prompt starts the workflow");
    return;
  }
  if (a === state.initialPrompt.id) {
    state.entry = b;
    save();
    render();
    inspector();
    log("Link", "Initial prompt → " + get(b).name);
    status("Ready to run");
    return;
  }
  if (a === b || state.edges.some(([x, y]) => x === a && y === b)) {
    status("Choose a different recipient");
    return;
  }
  if (isPromptMessage(get(a)) && state.edges.some(([from]) => from === a)) {
    status("Remove the Prompt message’s existing route first");
    return;
  }
  let condition = "";
  if (isIfBlock(get(a)) && !usesSkillOutcome(get(a))) {
    const used = new Set(state.edges.filter(([from]) => from === a).map((edge) => edge[2]));
    condition = Object.keys(outcomeLabels).find((outcome) => !used.has(outcome));
    if (!condition) {
      status("An If block already has Pass and Fail routes");
      return;
    }
  }
  state.edges.push([a, b, condition]);
  save();
  render();
  inspector();
  log("Link", get(a).name + " → " + get(b).name);
  status("Ready to run");
}
window.onpointermove = (e) => {
  if (!drag) return;
  if (drag.wire) temp = canvasPoint(e);
  else {
    const a = get(drag.id);
    const element = node(a.id);
    const point = pos({ clientX: e.clientX - drag.dx, clientY: e.clientY - drag.dy });
    Object.assign(a, fittedNodePosition(point, element, field.getBoundingClientRect(), canvasWorld.getBoundingClientRect()));
    setNodePosition(element, a);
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
  const a = skill(type, p.x, p.y);
  const used = state.skills.map((a) => a.name);
  for (let i = 2; used.includes(a.name); i++) a.name = roles[type][0] + " " + i;
  state.skills.push(a);
  state.entry ||= a.id;
  selected = a.id;
  tab = "Configure";
  render();
  const element = node(a.id);
  Object.assign(a, fittedNodePosition(a, element, field.getBoundingClientRect(), canvasWorld.getBoundingClientRect()));
  setNodePosition(element, a);
  paths();
  save();
  inspector();
  log("Canvas", a.name + " added to the flow.");
}
const pickerOrder = [
  promptType,
  ifType,
  reviewType,
  plainType,
  ...Array.from(roles.keys()).filter((type) => ![plainType, promptType, ifType, reviewType].includes(type)),
];
function addToLibrary(i) {
  const [name, role, color, , , installed] = roles[i];
  const el = document.createElement("button");
  el.className = "role";
  el.draggable = true;
  el.title = installed?.description || "Drag or click to add " + name;
  el.dataset.search = [name, role, installed?.description].join(" ").toLowerCase();
  el.style.setProperty("--card", color);
  el.innerHTML =
    (i === ifType ? ifIcon : i === promptType ? promptIcon : i === reviewType ? reviewIcon : '<canvas class="sprite"></canvas>') + '<span><strong>' +
    escape(name) +
    "</strong><small>" +
    role +
    '</small></span><span class="grip">⠿</span>';
  if (el.querySelector("canvas")) art(el.querySelector("canvas"), i >= templates.length ? plainType : i);
  el.ondragstart = (e) => e.dataTransfer.setData("text/skill", String(i));
  el.onclick = () => {
    const viewport = field.getBoundingClientRect();
    add(i, pos({
      clientX: viewport.left + (0.32 + Math.random() * 0.3) * viewport.width,
      clientY: viewport.top + (0.36 + Math.random() * 0.3) * viewport.height,
    }));
  };
  $("#roles").append(el);
}
pickerOrder.forEach(addToLibrary);
function filterLibrary() {
  const query = $("#skillSearch").value.trim().toLowerCase();
  for (const el of $("#roles").children) el.hidden = !el.dataset.search.includes(query);
}
$("#skillSearch").oninput = filterLibrary;
async function loadInstalledSkills() {
  const status = $("#skillCatalogStatus");
  try {
    const response = await fetch("/api/installed-skills");
    if (!response.ok) throw Error("Installed skills could not be loaded. Check Codex and reload.");
    for (const installed of await response.json()) {
      roles.push([installed.name, "Installed Codex skill", "#d4e4df", undefined, "", installed]);
      addToLibrary(roles.length - 1);
    }
    status.hidden = true;
    filterLibrary();
  } catch (error) {
    status.textContent = error.message;
  }
}
loadInstalledSkills();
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
field.addEventListener("pointerdown", (e) => {
  if (drag || panDrag || !e.isPrimary || e.button !== 0 ||
      e.target.closest(".node, .canvas-tools, .zoom")) return;
  field.setPointerCapture(e.pointerId);
  panDrag = { id: e.pointerId, x: e.clientX, y: e.clientY };
  field.classList.add("panning");
});
field.addEventListener("pointermove", (e) => {
  if (panDrag?.id !== e.pointerId) return;
  pan.x += (e.clientX - panDrag.x) / effectiveScale;
  pan.y += (e.clientY - panDrag.y) / effectiveScale;
  panDrag.x = e.clientX;
  panDrag.y = e.clientY;
  paintCanvas();
});
field.addEventListener("lostpointercapture", (e) => {
  if (panDrag?.id !== e.pointerId) return;
  panDrag = null;
  field.classList.remove("panning");
});
function zoom(delta) {
  scale = nextZoom(scale, delta);
  sizeCanvas();
}
function paintCanvas() {
  const x = pan.x * effectiveScale;
  const y = pan.y * effectiveScale;
  canvasWorld.style.transform = `translate(${x}px, calc(-50% + ${y}px)) scale(${effectiveScale})`;
  field.style.backgroundPosition = `${x}px ${y}px`;
  paths();
}
function sizeCanvas() {
  const height = Math.max(300, field.clientHeight);
  effectiveScale = Math.max(minimumZoom, scale * Math.min(1, field.clientHeight / height));
  canvasWorld.style.height = height + "px";
  field.style.setProperty("--canvas-scale", effectiveScale);
  $("#percent").textContent = Math.round(effectiveScale * 100) + "%";
  $("#minus").disabled = scale <= minimumZoom;
  $("#plus").disabled = scale >= maximumZoom;
  paintCanvas();
}
function fitWorkflow(onlyWhenClipped = false) {
  const width = field.clientWidth;
  const height = Math.max(300, field.clientHeight);
  const blocks = [state.initialPrompt, ...state.skills].map((block) => {
    const element = node(block.id);
    return {
      x: (block.x - 0.5) * width,
      y: (block.y - 0.5) * height,
      halfWidth: element.offsetWidth / 2 + 7,
      halfHeight: element.offsetHeight / 2 + 7,
    };
  });
  const baseZoom = Math.max(minimumZoom, field.clientHeight / height);
  const view = fitCanvasView(blocks, width, field.clientHeight, baseZoom, onlyWhenClipped);
  scale = view.zoom / baseZoom;
  pan = { x: view.x, y: view.y };
  sizeCanvas();
}
$("#plus").onclick = () => zoom(0.1);
$("#minus").onclick = () => zoom(-0.1);
$("#fitWorkflow").onclick = () => fitWorkflow();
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
  const installed = Boolean(settings.skillPath);
  const inheritedProvider = skillProvider(state.providerDefaults.provider, installed);
  container.innerHTML =
    (skillScope
      ? '<fieldset class="provider-group"><legend>Model provider</legend><label><input type="radio" name="providerMode" value="default"> Use default</label><label><input type="radio" name="providerMode" value="custom"> Specify for this skill</label><small class="inherited"></small></fieldset>'
      : "") +
    `<fieldset class="provider-group provider-choice"><legend>Provider</legend>
      <label><input type="radio" name="${prefix}Provider" value="codex"> Codex</label>
      <label><input type="radio" name="${prefix}Provider" value="codex-local"> Codex + local model</label>
      ${installed ? "" : `<label><input type="radio" name="${prefix}Provider" value="local"> Local model</label>`}
      <div class="codex-local-fields">
        <label for="${prefix}CodexRuntime">Local runtime</label>
        <select id="${prefix}CodexRuntime">${Object.entries(codexLocalProviders).map(([id, name]) => `<option value="${id}">${name}</option>`).join("")}</select>
        <label for="${prefix}CodexLocalModel">Installed model ID</label>
        <input id="${prefix}CodexLocalModel" type="text" maxlength="160" placeholder="Model ID from the local runtime">
      </div>
      <div class="local-fields">
        <label for="${prefix}Address">Local server address</label>
        <input id="${prefix}Address" type="text" placeholder="http://127.0.0.1:1234/v1">
        <small>The Skill-graph server connects to this address.</small>
        <label for="${prefix}LocalModel">Local model ID (optional)</label>
        <input id="${prefix}LocalModel" type="text" placeholder="First model served by the endpoint">
      </div>
    </fieldset>`;
  const controls = container.querySelector(".provider-choice");
  const address = container.querySelector("#" + prefix + "Address"),
    model = container.querySelector("#" + prefix + "LocalModel"),
    runtime = container.querySelector("#" + prefix + "CodexRuntime"),
    codexModel = container.querySelector("#" + prefix + "CodexLocalModel");
  address.value = customSettings.localAddress ?? defaultProvider.localAddress;
  model.value = customSettings.localModel ?? "";
  runtime.value = Object.hasOwn(codexLocalProviders, customSettings.codexLocalProvider)
    ? customSettings.codexLocalProvider : defaultCodexLocalProvider;
  codexModel.value = customSettings.codexLocalModel ?? "";
  const selectedProvider = skillProvider(customSettings.provider, installed);
  const providerChoice = [...controls.querySelectorAll('input[type="radio"]')].find((input) => input.value === selectedProvider);
  (providerChoice ?? controls.querySelector('input[value="codex"]')).checked = true;
  if (skillScope) {
    container.querySelector(
      "input[name=providerMode][value=" +
        (settings.providerMode === "custom" ? "custom" : "default") +
        "]",
    ).checked = true;
    container.querySelector(".inherited").textContent =
      "App default · " +
      (inheritedProvider === "local"
        ? "Local model · " + state.providerDefaults.localAddress
        : inheritedProvider === "codex-local"
          ? "Codex + local model · " + state.providerDefaults.codexLocalModel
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
      codexLocalProvider: runtime.value,
      codexLocalModel: codexModel.value.trim(),
    };
  }
  function update() {
    address.setCustomValidity("");
    codexModel.setCustomValidity("");
    const value = read(),
      inherit = value.providerMode === "default";
    controls.hidden = inherit;
    controls.disabled = inherit || !!run;
    if (skillScope) container.querySelector(".inherited").hidden = !inherit;
    const showLocal = !inherit && value.provider === "local";
    container.querySelector(".local-fields").hidden = !showLocal;
    address.disabled = model.disabled = !showLocal || !!run;
    const showCodexLocal = !inherit && value.provider === "codex-local";
    container.querySelector(".codex-local-fields").hidden = !showCodexLocal;
    runtime.disabled = codexModel.disabled = !showCodexLocal || !!run;
    onChange(inherit ? inheritedProvider : value.provider);
  }
  container.querySelectorAll("input").forEach((el) => (el.disabled = !!run));
  container.onchange = update;
  address.oninput = () => address.setCustomValidity("");
  codexModel.oninput = () => codexModel.setCustomValidity("");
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
    if (value.providerMode === "custom" && value.provider === "codex-local" && !value.codexLocalModel) {
      codexModel.setCustomValidity("Enter a model ID from the local runtime.");
      codexModel.reportValidity();
      return null;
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
  const model = $("#defaultCodexModel");
  const effort = $("#defaultReasoningEffort");
  const repeat = $("#pauseOnRepeat");
  const browser = $("#browserPreflight");
  model.value = state.providerDefaults.codexModel ?? "";
  model.setCustomValidity("");
  model.oninput = () => model.setCustomValidity("");
  effort.replaceChildren(new Option("CLI default", ""), ...reasoningEfforts.map((value) => new Option(value, value)));
  effort.value = state.providerDefaults.reasoningEffort ?? "";
  repeat.checked = state.runOptions?.pauseOnRepeat ?? false;
  browser.checked = state.runOptions?.browserPreflight ?? false;
  for (const input of [model, effort, repeat, browser]) input.disabled = !!run;
  $("#optionsForm").onsubmit = (e) => {
    e.preventDefault();
    if (run) return;
    const settings = read();
    if (!settings) return;
    const { providerMode, ...defaults } = settings;
    const codexModel = model.value.trim();
    if (codexModel && !validModelId(codexModel)) {
      model.setCustomValidity("Enter a valid Codex model ID.");
      model.reportValidity();
      return;
    }
    if (codexModel) defaults.codexModel = codexModel;
    if (effort.value) defaults.reasoningEffort = effort.value;
    state.providerDefaults = defaults;
    state.runOptions = repeat.checked || browser.checked
      ? { pauseOnRepeat: repeat.checked, browserPreflight: browser.checked }
      : undefined;
    save();
    dialog.close();
    inspector();
    status("Default provider saved");
  };
  dialog.showModal();
};
$("#closeOptions").onclick = () => $("#appOptions").close();

async function showSkillText(form, skill) {
  form.innerHTML = '<label for="skillText">Skill text</label>' +
    '<p class="skill-source" hidden></p>' +
    '<p class="note" role="status" hidden></p>' +
    '<textarea id="skillText" readonly spellcheck="false"></textarea>';
  const text = form.querySelector("#skillText");
  if (!skill.skillPath) {
    text.value = skill.system ?? "";
    return;
  }
  const source = form.querySelector(".skill-source");
  const notice = form.querySelector("[role=status]");
  source.hidden = false;
  source.textContent = skill.skillPath;
  notice.textContent = "Loading skill text…";
  notice.hidden = false;
  try {
    const response = await fetch("/api/installed-skills/source?" + new URLSearchParams({ path: skill.skillPath }));
    const data = await response.json();
    if (!response.ok) throw Error(data.error);
    text.value = data.text;
    notice.hidden = true;
  } catch (error) {
    notice.textContent = error.message;
  }
}

function inspector() {
  inspectorEdited = false;
  const a = get(selected),
    ins = $("#ins");
  if (!a) {
    ins.textContent = "Add a skill to configure it.";
    return;
  }
  if (a === state.initialPrompt) {
    ins.innerHTML = '<div class="form initial-form"><label for="initialText">Initial prompt</label><textarea id="initialText" rows="8" placeholder="Describe the software, required behaviour, acceptance checks, and delivery format."></textarea><p class="note" id="firstSkill"></p></div>';
    $("#initialText").value = state.goal;
    $("#initialText").disabled = !!run;
    $("#initialText").oninput = (event) => {
      state.goal = event.target.value;
      save();
    };
    const first = get(state.entry);
    $("#firstSkill").textContent = first
      ? (isControlBlock(first) ? "First step · " : "First skill · ") + first.name
      : "Connect the initial prompt to the first block.";
    return;
  }
  const message = isPromptMessage(a);
  const branch = isIfBlock(a);
  const humanReview = isHumanReview(a);
  const skillOutcome = usesSkillOutcome(a);
  const control = isControlBlock(a);
  const views = control ? ["Configure", "Routes"] : ["Configure", "Routes", "Skill"];
  if (control && tab === "Skill") tab = "Configure";
  ins.innerHTML =
    '<div class="profile" style="--card:' +
    a.color +
    '">' + blockIcon(a) + '<div><strong>' +
    escape(a.name) +
    "</strong><small>" +
    category(a) +
    '</small></div></div><div class="tabs">' +
    views
      .map(
        (t) =>
          '<button type="button" aria-pressed="' + (t === tab) + '" class="' +
          (t === tab ? "active" : "") +
          '">' +
          t +
          "</button>",
      )
      .join("") +
    '</div><div class="form"></div>';
  if (!control) art(ins.querySelector("canvas"), a.type);
  ins.querySelectorAll(".tabs button").forEach(
    (el) =>
      (el.onclick = () => {
        tab = el.textContent;
        inspector();
      }),
  );
  const form = ins.querySelector(".form");
  if (tab === "Skill") {
    showSkillText(form, a);
    return;
  }
  if (message && tab === "Configure") {
    form.innerHTML =
      '<label for="promptMessageText">Text to append</label><textarea id="promptMessageText" rows="8"></textarea>' +
      '<p class="note">The next block receives the incoming text followed by this message.</p>';
    const text = $("#promptMessageText");
    text.value = a.prompt;
    text.disabled = !!run;
    text.oninput = () => {
      a.prompt = text.value;
      save();
    };
    return;
  }
  if (humanReview && tab === "Configure") {
    form.innerHTML =
      '<label for="reviewPrompt">Question or instructions (optional)</label><textarea id="reviewPrompt"></textarea>' +
      '<label for="responseMode">Written response</label><select id="responseMode"></select>' +
      '<p class="note">Connect multiple destinations to offer a choice. Use Routes to name the options.</p>';
    const prompt = $("#reviewPrompt"), mode = $("#responseMode");
    prompt.value = a.prompt;
    const hasRewrite = state.edges.some(([from,,, action]) => from === a.id && action === rewriteRoute);
    for (const [value, label] of Object.entries(reviewResponseModes)) {
      if (value !== "none" || !hasRewrite) mode.add(new Option(label, value));
    }
    mode.value = a.responseMode ?? "optional";
    prompt.disabled = mode.disabled = !!run;
    form.oninput = () => {
      a.prompt = prompt.value;
      a.responseMode = mode.value;
      save();
    };
    return;
  }
  if (branch && tab === "Configure") {
    form.innerHTML =
      '<label for="outcomeSource">Outcome source</label><select id="outcomeSource"><option value="audit">Test audit</option><option value="skill">Skill outcome</option></select>' +
      (skillOutcome
        ? '<p class="note">Match the preceding skill’s outcome to a label in Routes. The skill receives the allowed outcomes and gives a reason for its choice.</p>'
        : "");
    const source = $("#outcomeSource");
    source.value = skillOutcome ? "skill" : "audit";
    source.disabled = !!run;
    source.onchange = () => {
      if (source.value === "audit") {
        const links = state.edges.filter(([from]) => from === a.id);
        if (links.length > 2) {
          status("Remove extra routes before switching to Test audit");
          source.value = "skill";
          return;
        }
        const labels = new Set(links.map((edge) => edge[2]));
        if (labels.size !== links.length || [...labels].some((label) => !Object.hasOwn(outcomeLabels, label)))
          links.forEach((edge, index) => edge[2] = Object.keys(outcomeLabels)[index]);
        a.auditFolder ??= ".suite-audit-state";
      }
      if (source.value === "skill") {
        for (const block of state.skills) if (block.auditTarget === a.id) delete block.auditTarget;
      }
      a.outcomeSource = source.value;
      save();
      paths();
      inspector();
    };
    if (skillOutcome) return;
    form.insertAdjacentHTML("beforeend",
      '<label for="auditFolder">Audit state folder</label><input id="auditFolder" type="text" maxlength="240">' +
      '<p class="note">Enter the folder relative to this run’s workspace. If checks the coordinator’s state.json and chooses Pass or Fail. Incomplete evidence pauses the run.</p>' +
      '<label for="retryLimit">Retry limit</label><input id="retryLimit" type="number" min="0" max="1000" step="1" placeholder="No separate limit">' +
      '<p class="note">How many times Fail can send the run to repair. Connect repair back to Test and record a new round in the same audit folder. Max steps still applies.</p>');
    const folder = $("#auditFolder");
    folder.value = a.auditFolder ?? ".suite-audit-state";
    folder.disabled = !!run;
    folder.oninput = () => {
      a.auditFolder = folder.value.trim();
      save();
    };
    const retries = $("#retryLimit");
    retries.value = a.retryLimit ?? "";
    retries.disabled = !!run;
    retries.oninput = () => {
      if (retries.validity.badInput) return;
      if (retries.value === "") delete a.retryLimit;
      else a.retryLimit = retries.valueAsNumber;
      save();
    };
    return;
  }
  if (tab === "Configure") {
    const definition = a.skillPath
      ? '<p class="skill-source" id="skillSource"></p>'
      : '<label for="system">Skill instructions</label><textarea id="system"></textarea>';
    form.innerHTML =
      '<label for="name">Skill name</label><input type="text" id="name" required maxlength="100">' + definition + '<label for="prompt">Step directions (optional)</label><textarea id="prompt"></textarea><div id="skillProvider"></div><div id="codexModelField"><label for="model">Codex model</label><input type="text" id="model" maxlength="100" placeholder="Local Codex default" title="Enter a model ID supported by your Codex CLI, or leave blank for its configured default."></div><div id="creativityField" hidden><label for="creativity">Creativity <span class="val">' +
      a.creativity +
      '%</span></label><input type="range" min="0" max="100" id="creativity"><div class="range-ends"><span>Precise</span><span>Imaginative</span></div></div>' +
      '<div id="readWorkspaceField" hidden><label><input type="checkbox" id="readWorkspace"> Read files in the run workspace</label></div>' +
      '<div id="auditTargetField" hidden><label for="auditTarget">Audit evidence for</label><select id="auditTarget"></select></div>' +
      '<label><input type="checkbox" id="isolatedTests"> Run isolated tests after this skill</label><button class="apply">✓ &nbsp; Save changes</button>';
    for (const key of ["name", "system", "prompt", "creativity", "model"]) {
      const el = form.querySelector("#" + key);
      if (!el) continue;
      el.value = a[key] ?? "";
      el.disabled = !!run;
    }
    if (a.skillPath) $("#skillSource").textContent = a.skillPath;
    const isolatedTests = $("#isolatedTests");
    isolatedTests.checked = a.isolatedTests ?? false;
    isolatedTests.disabled = !!run;
    const readWorkspace = $("#readWorkspace"), auditTarget = $("#auditTarget");
    readWorkspace.checked = a.readWorkspace ?? false;
    readWorkspace.disabled = auditTarget.disabled = !!run;
    const gates = state.skills.filter(usesTestAudit);
    $("#auditTargetField").hidden = !gates.length;
    auditTarget.add(new Option("None", ""));
    for (const gate of gates) auditTarget.add(new Option(gate.name, gate.id));
    auditTarget.value = a.auditTarget ?? "";
    const readProvider = providerControls(
      $("#skillProvider"),
      a,
      true,
      (provider) => {
        $("#codexModelField").hidden = provider !== "codex";
        $("#creativityField").hidden = provider !== "local";
        $("#readWorkspaceField").hidden = Boolean(a.skillPath) || !isCodexProvider(provider);
      },
    );
    form.querySelector(".apply").disabled = !!run;
    form.oninput = () => {
      inspectorEdited = true;
      syncWorkflowControls();
    };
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
      if (!a.skillPath) a.system = $("#system").value;
      a.prompt = $("#prompt").value;
      a.creativity = +$("#creativity").value;
      a.model = $("#model").value.trim();
      if (isolatedTests.checked) a.isolatedTests = true;
      else delete a.isolatedTests;
      if (readWorkspace.checked && !$("#readWorkspaceField").hidden) a.readWorkspace = true;
      else delete a.readWorkspace;
      if (auditTarget.value) a.auditTarget = auditTarget.value;
      else delete a.auditTarget;
      save();
      render();
      inspector();
      status(a.name + " settings saved");
      log("Settings", a.name + " updated.");
    };
  } else {
    const entry = document.createElement("button");
    entry.className = "apply";
    const firstLabel = isControlBlock(a) ? "First step" : "First skill";
    entry.textContent = a.id === state.entry ? "▶ " + firstLabel : "Set as " + firstLabel.toLowerCase();
    entry.disabled = !!run || a.id === state.entry;
    entry.onclick = () => {
      state.entry = a.id;
      save();
      render();
      inspector();
    };
    form.append(entry);
    const label = document.createElement("h3");
    label.textContent = humanReview ? "Review options" : "Outgoing routes";
    form.append(label);
    const links = state.edges.filter((edge) => edge[0] === a.id);
    if (branch && links.length < 2) form.append(skillOutcome
      ? "Connect at least two destinations and give each route a unique outcome."
      : "Connect a Pass route and a Fail route.");
    if (!links.length && !branch) form.append(message
      ? "Connect this message to the next block."
      : humanReview ? "The workflow finishes after this review." : "The session finishes after this skill.");
    for (const edge of links) {
      const row = document.createElement("div"),
        caption = document.createElement("label"),
        condition = document.createElement(branch && !skillOutcome ? "select" : "input"),
        remove = document.createElement("button");
      row.className = "route-row";
      caption.textContent = "To " + get(edge[1]).name;
      if (branch) condition.setAttribute("aria-label", "Outcome for " + get(edge[1]).name);
      if (branch && !skillOutcome) {
        for (const [value, text] of Object.entries(outcomeLabels)) condition.add(new Option(text, value));
      } else {
        condition.type = "text";
        condition.placeholder = humanReview ? get(edge[1]).name : skillOutcome ? "e.g. needs_changes" : links.length === 1 ? "Always continue" : "When should this path run?";
        if (skillOutcome) condition.maxLength = 64;
        if (humanReview) condition.maxLength = 100;
      }
      condition.value = edge[2] || "";
      condition.disabled = !!run;
      condition.oninput = () => {
        if (branch && !skillOutcome) {
          const other = links.find((link) => link !== edge && link[2] === condition.value);
          if (other) {
            other[2] = edge[2];
            form.querySelectorAll(".route-row select")[links.indexOf(other)].value = other[2];
          }
        }
        edge[2] = skillOutcome ? condition.value.trim() : condition.value;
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
      if (!message) caption.append(condition);
      row.append(caption);
      if (humanReview) {
        const rewriteLabel = document.createElement("label"), rewrite = document.createElement("input");
        rewrite.type = "checkbox";
        rewrite.checked = edge[3] === rewriteRoute;
        rewrite.disabled = !!run || a.responseMode === "none";
        rewrite.onchange = () => {
          if (rewrite.checked) edge[3] = rewriteRoute;
          else edge.length = 3;
          save();
        };
        rewriteLabel.append(rewrite, " Major rewrite · require feedback and start a fresh audit");
        row.append(rewriteLabel);
      }
      row.append(remove);
      form.append(row);
    }
    const del = document.createElement("button");
    del.className = "apply";
    del.textContent = branch ? "Remove If block" : message ? "Remove prompt message" : humanReview ? "Remove Human review" : "Remove skill";
    del.disabled = !!run;
    del.onclick = () => {
      state.skills = state.skills.filter((n) => n !== a);
      state.edges = state.edges.filter(([from, to]) => from !== a.id && to !== a.id);
      for (const block of state.skills) if (block.auditTarget === a.id) delete block.auditTarget;
      selected = state.initialPrompt.id;
      if (state.entry === a.id) state.entry = state.skills[0]?.id;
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
  select(state.initialPrompt.id);
  $("#initialText").focus();
};
$("#max").value = state.max;
$("#max").onchange = (e) => {
  const { min, max, valueAsNumber, defaultValue } = e.target;
  state.max = Math.max(+min, Math.min(+max, Math.round(valueAsNumber) || +defaultValue));
  e.target.value = state.max;
  save();
};
async function send(endpoint, body, signal, method = "POST") {
  const response = await fetch(endpoint, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error);
  return data;
}
function graphDefinition() {
  return {
    skills: state.skills.map((skill) => sessionSkill(skill, state.providerDefaults)),
    edges: state.edges,
    entry: state.entry,
    max: state.max,
    ...(state.runOptions && { runOptions: state.runOptions }),
  };
}
function workflowDefinition() {
  const graph = graphDefinition();
  return {
    ...graph,
    skills: graph.skills.map((skill, index) => ({
      ...skill,
      model: state.skills[index].model,
      reasoningEffort: state.skills[index].reasoningEffort,
    })),
    initialPrompt: { x: state.initialPrompt.x, y: state.initialPrompt.y },
    providerDefaults: state.providerDefaults,
  };
}
function workflowFingerprint(name, definition) {
  return JSON.stringify([name.trim(), definition]);
}
function workflowChanged() {
  return inspectorEdited || workflowFingerprint(state.workflow.name, workflowDefinition()) !== state.workflow.saved;
}
function syncWorkflowControls(message) {
  const { id, revision } = state.workflow;
  $("#workflowControls").disabled = !!run || workflowBusy;
  $("#reloadWorkflow").disabled = !id;
  $("#workflowMessage").textContent = message ?? (workflowChanged()
    ? "Unsaved changes"
    : id ? "Saved · revision " + revision : "New draft");
  for (const button of $("#savedWorkflows").querySelectorAll("button")) {
    if (button.dataset.id === id) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
}
function clearResume() {
  if (!resumeId) return;
  resumeId = null;
  resumeUrl.searchParams.delete("resume");
  history.replaceState(null, "", resumeUrl);
  $("#play").textContent = "▶ Run workflow";
}
function rememberResume(id) {
  resumeId = id;
  resumeUrl.searchParams.set("resume", id);
  history.replaceState(null, "", resumeUrl);
}
async function showWorkflows() {
  const list = $("#savedWorkflows");
  list.textContent = "Loading workflows…";
  try {
    const response = await fetch("/api/workflows");
    if (!response.ok) throw Error("Could not list workflows.");
    const { workflows } = await response.json();
    list.replaceChildren();
    if (!workflows.length) list.textContent = "No saved workflows yet.";
    for (const { id, name } of workflows) {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = name;
      button.dataset.id = id;
      button.onclick = () => openWorkflow(id);
      row.append(button);
      list.append(row);
    }
    syncWorkflowControls();
  } catch (error) {
    list.textContent = error.message;
  }
}
function replaceCanvas(flow, workflow) {
  state = {
    ...flow,
    initialPrompt: { ...initialPromptNode, ...flow.initialPrompt },
    providerDefaults: { ...defaultProvider, ...flow.providerDefaults },
    goal: workflow.id ? "" : initialPromptTemplate,
    workflow,
  };
  workflow.saved = workflowFingerprint(workflow.name, workflowDefinition());
  clearResume();
  selected = state.initialPrompt.id;
  current = null;
  drag = null;
  inspectorEdited = false;
  $("#workflowName").value = workflow.name;
  $("#max").value = state.max;
  $("#msgCount").textContent = "0 steps";
  $("#logs").replaceChildren();
  setMode("select");
  save();
  render();
  fitWorkflow(true);
  inspector();
}
function hasInitialBrief() {
  const brief = state.goal.trim();
  return brief !== "" && brief !== initialPromptTemplate;
}
function canReplaceDraft() {
  return (!workflowChanged() && !hasInitialBrief()) || window.confirm("Discard the unsaved changes and initial prompt on the current canvas?");
}
async function openWorkflow(id) {
  if (run || workflowBusy || !canReplaceDraft()) return;
  const before = JSON.stringify([state, inspectorEdited, $("#ins textarea")?.value]);
  workflowBusy = true;
  syncWorkflowControls("Opening workflow…");
  let message;
  try {
    const response = await fetch("/api/workflows/" + encodeURIComponent(id));
    if (!response.ok) throw Error("Could not open the workflow.");
    const { name, flow, revision } = await response.json();
    if (before !== JSON.stringify([state, inspectorEdited, $("#ins textarea")?.value]))
      throw Error("The canvas changed while loading. Your draft is still open.");
    replaceCanvas(flow, { id, name, revision });
    $("#initialText").focus();
    log("Workflow", name + " opened.");
  } catch (error) {
    message = error.message;
  } finally {
    workflowBusy = false;
    syncWorkflowControls(message);
  }
}
async function saveNamedWorkflow(name, copy = false) {
  if (run || workflowBusy) return false;
  if (inspectorEdited) {
    $("#ins .apply").click();
    if (inspectorEdited) {
      const message = "Check the skill settings before saving the workflow.";
      syncWorkflowControls(message);
      if (copy) $("#saveCopyMessage").textContent = message;
      return false;
    }
  }
  const flow = workflowDefinition();
  const savedFingerprint = workflowFingerprint(name, flow);
  const { id, revision } = state.workflow;
  const updating = id && !copy;
  workflowBusy = true;
  syncWorkflowControls("Saving workflow…");
  let message;
  try {
    const saved = await send(updating ? "/api/workflows/" + encodeURIComponent(id) : "/api/workflows",
      { name, flow, revision }, undefined, updating ? "PUT" : "POST");
    state.workflow = { ...saved, name, saved: savedFingerprint };
    $("#workflowName").value = name;
    save();
    await showWorkflows();
    return true;
  } catch (error) {
    message = error.message;
    if (copy) $("#saveCopyMessage").textContent = message;
    return false;
  } finally {
    workflowBusy = false;
    syncWorkflowControls(message);
  }
}
$("#newWorkflow").onclick = () => {
  if (run || workflowBusy || !canReplaceDraft()) return;
  replaceCanvas({ skills: [], edges: [], entry: null, max: Number($("#max").defaultValue), providerDefaults: state.providerDefaults },
    { id: null, revision: 0, name: "" });
  $("#workflowName").focus();
};
$("#reloadWorkflow").onclick = () => openWorkflow(state.workflow.id);
$("#workflowName").value = state.workflow.name;
$("#workflowName").oninput = (event) => {
  state.workflow.name = event.target.value;
  save();
};
$("#saveWorkflowForm").onsubmit = (event) => {
  event.preventDefault();
  saveNamedWorkflow(state.workflow.name.trim());
};
$("#copyWorkflow").onclick = () => {
  $("#copyName").value = state.workflow.name.trim().slice(0, 95) + (state.workflow.name.trim() ? " copy" : "");
  $("#saveCopyMessage").textContent = "";
  $("#saveCopyDialog").showModal();
  $("#copyName").select();
};
$("#closeSaveCopy").onclick = () => $("#saveCopyDialog").close();
$("#saveCopyForm").onsubmit = async (event) => {
  event.preventDefault();
  event.submitter.disabled = true;
  try {
    if (await saveNamedWorkflow($("#copyName").value.trim(), true)) $("#saveCopyDialog").close();
  } finally {
    event.submitter.disabled = false;
  }
};
function reviewDraftKey(session, step) {
  return `skill-graph-review-draft:${session}:${step}`;
}
function forgetReviewDraft(key) {
  try {
    localStorage.removeItem(key);
  } catch {}
}
function requestHumanReview({ name, prompt, source, options, responseMode, auditSummary }, signal, draftKey) {
  signal.throwIfAborted();
  const dialog = $("#reviewDialog"), form = $("#reviewForm");
  const option = $("#reviewOption"), response = $("#reviewResponse");
  const submit = $("#submitReview"), draftStatus = $("#reviewDraftStatus");
  $("#reviewTitle").textContent = name;
  $("#reviewQuestion").textContent = prompt;
  $("#reviewQuestion").hidden = !prompt.trim();
  $("#reviewSource").textContent = source.name;
  $("#reviewIncoming").textContent = (source.outcome ? `Outcome · ${source.outcome}\n\n` : "") + source.message;
  $("#reviewFiles").hidden = !source.files?.length;
  $("#reviewFiles").textContent = source.files?.length ? "Files · " + source.files.join(", ") : "";
  $("#reviewAuditSummary").hidden = !auditSummary;
  $("#reviewAuditSource").textContent = auditSummary?.name ?? "";
  $("#reviewAuditIncoming").textContent = auditSummary?.message ?? "";
  $("#reviewAuditFiles").hidden = !auditSummary?.files.length;
  $("#reviewAuditFiles").textContent = auditSummary?.files.length ? "Files · " + auditSummary.files.join(", ") : "";

  const choose = options.length > 1;
  $("#reviewOptionField").hidden = !choose;
  option.required = choose;
  option.replaceChildren(new Option("Select an option", ""));
  for (const { id, label } of options) option.add(new Option(label, id));
  $("#reviewResponseField").hidden = responseMode === "none";
  response.maxLength = reviewResponseLimit;
  submit.textContent = choose ? "Continue" : options[0]?.label ?? "Finish review";

  let draft;
  draftStatus.hidden = true;
  try {
    draft = JSON.parse(localStorage.getItem(draftKey));
  } catch {}
  option.value = choose && options.some(({ id }) => id === draft?.route) ? draft.route : "";
  response.value = responseMode !== "none" && typeof draft?.response === "string"
    ? draft.response.slice(0, reviewResponseLimit) : "";

  function syncResponseRequirement() {
    const selected = choose ? options.find(({ id }) => id === option.value) : options[0];
    const rewrite = selected?.requiresFeedback;
    response.required = responseMode === "required" || Boolean(rewrite);
    $("#reviewResponseLabel").textContent = rewrite ? "Rewrite feedback (required)" :
      response.required ? "Written response" : "Written response (optional)";
    response.setCustomValidity("");
  }
  syncResponseRequirement();

  function saveDraft() {
    const review = { route: choose ? option.value : options[0]?.id ?? null, response: response.value };
    try {
      localStorage.setItem(draftKey, JSON.stringify(review));
      draftStatus.hidden = true;
    } catch {
      draftStatus.textContent = "This browser could not save the review draft.";
      draftStatus.hidden = false;
    }
    return review;
  }

  return new Promise((resolve) => {
    let decision;
    const close = () => dialog.close();
    $("#reviewLater").onclick = close;
    option.oninput = () => {
      syncResponseRequirement();
      saveDraft();
    };
    response.oninput = () => {
      response.setCustomValidity("");
      saveDraft();
    };
    form.onsubmit = (event) => event.preventDefault();
    submit.onclick = () => {
      if (response.required && !response.value.trim()) {
        response.setCustomValidity("Enter a written response before continuing.");
        response.reportValidity();
        return;
      }
      if (!form.reportValidity()) return;
      decision = saveDraft();
      close();
    };
    dialog.addEventListener("close", () => {
      signal.removeEventListener("abort", close);
      option.oninput = response.oninput = submit.onclick = null;
      form.onsubmit = null;
      resolve(decision);
    }, { once: true });
    signal.addEventListener("abort", close, { once: true });
    dialog.showModal();
  });
}
$("#play").onclick = async () => {
  if (run) {
    run.abort();
    return;
  }
  if (workflowBusy) return;
  if (!resumeId && !state.entry) {
    status("Add a first block to run");
    return;
  }
  if (!resumeId && !hasInitialBrief()) {
    $("#editGoal").click();
    status("Complete the initial prompt to run");
    return;
  }
  run = new AbortController();
  const signal = run.signal;
  $("#play").textContent = "■ Stop run";
  $("#max").disabled = true;
  syncWorkflowControls();
  total = 0;
  $("#msgCount").textContent = "0 steps";
  inspector();
  let updateStep, session;
  try {
    let next;
    if (resumeId) {
      const response = await fetch("/api/sessions/" + encodeURIComponent(resumeId), { signal });
      const savedRun = await response.json();
      const { flow, history, error } = savedRun;
      if (!response.ok) throw Error(error);
      for (const step of history) {
        if (step.humanReview) forgetReviewDraft(reviewDraftKey(resumeId, step.number));
      }
      const last = history.at(-1);
      next = last ? last.next : flow.entry;
      for (const field of ["skills", "edges", "entry", "goal", "max"])
        state[field] = flow[field];
      state.initialPrompt = { ...initialPromptNode, ...flow.initialPrompt };
      state.providerDefaults = { ...defaultProvider, ...flow.providerDefaults };
      state.runOptions = flow.runOptions;
      state.workflow = { id: null, revision: 0, name: "", saved: null };
      $("#workflowName").value = "";
      selected = state.initialPrompt.id;
      $("#max").value = state.max;
      session = { id: resumeId };
      total = history.length;
      $("#msgCount").textContent = total + (total === 1 ? " step" : " steps");
      render();
      fitWorkflow(true);
      inspector();
      restoreRunLog(savedRun, session.id);
      if (!next) {
        clearResume();
        status("Workflow complete");
        log("Run", "This workflow is already complete.");
        return;
      }
      log("Run", "Resuming the saved workflow.");
    } else {
      const flow = { ...workflowDefinition(), ...graphDefinition(), goal: state.goal };
      if (flow.runOptions?.browserPreflight) status("Checking Chrome launch");
      session = await send("/api/sessions", flow, signal);
      rememberResume(session.id);
      next = state.entry;
      logRunSettings(session.runtimes ?? flow.skills, session.preflight);
      logInitialPrompt(flow, session.id);
    }
    const nodes = new Map(state.skills.map((block) => [block.id, block]));
    while (next) {
      const skill = get(next);
      bubble(skill, "Working…");
      status("Running " + skill.name);
      updateStep = logStep(skill, "Working…", session.id, total + 1);
      const request = { session: session.id, expectedStep: total };
      let step = await send("/api/step", request, signal);
      if (step.awaitingReview) {
        rememberResume(session.id);
        status("Waiting for human review");
        updateStep("Waiting for your decision.");
        const draftKey = reviewDraftKey(session.id, total + 1);
        const review = await requestHumanReview(step.awaitingReview, signal, draftKey);
        signal.throwIfAborted();
        if (!review) return;
        status("Recording human review");
        step = await send("/api/step", { ...request, review }, signal);
        forgetReviewDraft(draftKey);
      }
      total = step.number;
      $("#msgCount").textContent = total + (total === 1 ? " step" : " steps");
      updateStep(step.message);
      updateStep = null;
      current = step.next ? [next, step.next] : null;
      paths();
      bubble(skill, step.message.slice(0, 90));
      logStepResult(step, nodes);
      next = step.next;
      if (!next) {
        const end = step.stopReason ?? (step.limited ? "Step limit reached" : "Workflow complete");
        status(end);
        log("Run", end);
        clearResume();
      } else if (step.pauseReason) {
        status("Run paused · repeated blocker");
        return;
      } else await new Promise((r) => setTimeout(r, 500));
      signal.throwIfAborted();
    }
  } catch (error) {
    if (session) rememberResume(session.id);
    updateStep?.(signal.aborted ? "Stopped" : "Step did not complete.");
    status(signal.aborted ? "Run stopped" : "Run paused · check log");
    log("Run", signal.aborted ? "Stopped" : error.message);
  } finally {
    run = null;
    current = null;
    bubble(null);
    paths();
    $("#play").textContent = resumeId ? "▶ Resume workflow" : "▶ Run workflow";
    $("#max").disabled = false;
    syncWorkflowControls();
    inspector();
  }
};
if (resumeId) $("#play").textContent = "▶ Resume workflow";
art($('[data-art="brand"]'), 0);
save();
setMode("select");
render();
inspector();
enableLogResize($("#editorPanes"), $("#logSplitter"), $("#executionConsole"));
fitWorkflow(true);
new ResizeObserver(sizeCanvas).observe(field);
log("System", "Flow studio ready.");
log("Canvas", state.skills.length + " skills on the canvas.");
showWorkflows();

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
        link = document.createElement("a"),
        view = document.createElement("button");
      const iso = id
        .split("_")[0]
        .replace(/T(\d\d)-(\d\d)-(\d\d)/, "T$1:$2:$3");
      const timestamp = document.createElement("time");
      timestamp.dateTime = iso;
      timestamp.textContent = new Date(iso).toLocaleString();
      link.href = "/api/sessions/" + id + ".zip";
      link.download = id + ".zip";
      link.textContent = "Download ZIP";
      view.type = "button";
      view.textContent = "View log";
      view.disabled = !!run;
      view.onclick = async () => {
        view.disabled = true;
        try {
          const response = await fetch("/api/sessions/" + encodeURIComponent(id));
          if (!response.ok) throw Error("Could not open the saved log.");
          const savedRun = await response.json();
          const { flow, history } = savedRun;
          if (run || !dialog.open) return;
          $("#msgCount").textContent = history.length + (history.length === 1 ? " step" : " steps");
          const pending = restoreRunLog(savedRun, id);
          if (pending) {
            rememberResume(id);
            $("#play").textContent = "▶ Resume workflow";
            status(isHumanReview(pending) ? "Waiting for human review" : "Run paused");
            log(pending.name, "Select Resume workflow to continue.",
              isControlBlock(pending) ? undefined : { session: id, number: history.length + 1 });
          } else {
            clearResume();
            status("Viewing a completed workflow");
          }
          dialog.close();
        } catch (error) {
          status(error.message);
        } finally {
          view.disabled = !!run;
        }
      };
      row.append(timestamp, view, link);
      list.append(row);
    }
  } catch (error) {
    list.textContent = error.message;
  }
};
$("#closeArchives").onclick = () => $("#archives").close();
