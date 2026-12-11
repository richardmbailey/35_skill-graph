import { applyWorkflowReviewEdits, persistReviewedWorkflow } from "./workflow-review-edits.js";
import { skillReference, skillSourceQuery } from "./skill-source.js";
import { configureSkillLibrary, readSkillLibrary } from "./skill-library.js";
import { libraryElements } from "./library-elements.js";
import { validOutputRequirements } from "./output-requirements.js";
import { apiBase, codexLocalProviders, defaultCodexLocalProvider, defaultProvider, isCodexProvider, isControlBlock, isHumanReview, isIfBlock, isPromptMessage, reasoningEfforts, reviewResponseLimit, reviewResponseModes, rewriteRoute, sessionSkill, providerProblem, localReviewOnly, usesSkillOutcome, usesSkillTools, usesTestAudit, validModelId } from "./provider-config.js";
import { runStatus } from "./run-status.js";
import { canvasBoards } from "./message-board.js";
import { templates, plainType, art } from "./art.js";
import { graph } from "./graph.js";
import { fitCanvasAxis, fitCanvasView, maximumZoom, minimumZoom, nextZoom } from "./canvas-geometry.js";
import { enableLogResize } from "./pane-layout.js";
import { promptDetails } from "./prompt-view.js";
import { applyRouteConditions, downstreamOutcomeRoutes, validatedRouteConditions } from "./workflow-routes.js";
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
const roles = templates.map(([name, category, color, slug]) => [
  name,
  category,
  color,
  slug,
]);
function elementRole(id, category, color) {
  return roles.push([libraryElements[id], category, color, id]) - 1;
}
const promptType = elementRole("prompt-message", "Append text", "#d5efbd");
const ifType = elementRole("if", "Branch on outcome", "#f8df92");
const reviewType = elementRole("human-review", "Pause for a decision", "#c7e1ee");
const boardType = elementRole("message-board", "Share findings", "#ffedb6");
const openingType = elementRole("initial-prompt", "Workflow brief", "#d5efbd");
const elementTypes = [openingType, promptType, ifType, reviewType, boardType];
const elementDescriptions = new Map([
  [promptType, "Appends text to the incoming message and passes it to the next step."],
  [ifType, "Chooses a route using a skill’s reported outcome or the result of a test audit."],
  [reviewType, "Pauses the run for a person to review the preceding result and choose how to continue."],
  [boardType, "Delivers posts to connected skills. Shared conversations can retain earlier posts."],
]);
const boardIcon = '<span class="board-icon" aria-hidden="true">▤</span>';
const promptIcon = '<span class="prompt-icon" aria-hidden="true"></span>';
const ifIcon = '<span class="if-icon" aria-hidden="true"></span>';
const reviewIcon = '<span class="review-icon" aria-hidden="true"></span>';
const outcomeLabels = { pass: "Pass", fail: "Fail" };
const libraryRoles = new Map(templates.map((template, index) => [template[3], index]));
let visibleSkillRoles = new Set();
let visibleElements = new Set(elementTypes);
let libraryEntries;
function skill(type, x, y) {
  const [name, , color, libraryId, { toolAccess } = {}] = roles[type];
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
    prompt: "",
    ...skillReference(libraryId, toolAccess),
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
    reviewSuggested: true,
    boards: [],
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
state.boards = canvasBoards(state);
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
let draftMigrationError;
function unresolvedSkillReference(skill) {
  return typeof skill.librarySkill === "string" &&
    /^legacy-path-[a-z0-9-]{1,48}-[a-f0-9]{40}$/.test(skill.librarySkill);
}
if (state.skills.some((skill) => !isControlBlock(skill) &&
  (skill.skillPath || typeof skill.system === "string" || unresolvedSkillReference(skill)))) {
  try {
    const { name, saved } = state.workflow;
    const wasSaved = saved === workflowFingerprint(name, workflowDefinition());
    const { definition } = await send("/api/normalize-workflow", { definition: { skills: state.skills } });
    state.skills = definition.skills;
    if (wasSaved) state.workflow.saved = workflowFingerprint(name, workflowDefinition());
  } catch (error) {
    draftMigrationError = error.message;
  }
}
function save() {
  if (!archivedView) localStorage.setItem(store, JSON.stringify(state));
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
let boardSession = null;
let archivedView = null;
const canvasReadOnly = () => Boolean(run || archivedView);
const isBoard = (item) => state.boards.includes(item);
const canvasItems = () => [state.initialPrompt, ...state.skills, ...state.boards];
let workflowBusy = false, inspectorEdited = false;
const resumeUrl = new URL(location.href);
let resumeId = resumeUrl.searchParams.get("resume");
const get = (id) => id === state.initialPrompt.id ? state.initialPrompt : state.skills.find((a) => a.id === id) ?? state.boards.find((a) => a.id === id),
  node = (id) => document.getElementById(id),
  draw = graph($("#wires"));
const category = (a) => isIfBlock(a) ? roles[ifType][1] : isPromptMessage(a) ? roles[promptType][1] : isHumanReview(a) ? roles[reviewType][1] : usesSkillTools(a) ? "Skill with tool access" : roles[a.type][1];
function canvasSubtitle(item) {
  if (item.id === state.entry) return isControlBlock(item) ? "▶ First step" : "▶ First skill";
  if (isBoard(item)) return item.skills.length + (item.skills.length === 1 ? " skill" : " skills");
  if (isHumanReview(item)) return "Human decision";
  if (isIfBlock(item)) return "Choose route";
  if (isPromptMessage(item)) return "Append text";
  if (usesSkillTools(item)) return "Tools used";
  if (item.readWorkspace || item.independentReview) return "Read-only tools";
  return "No tools used";
}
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
function showVisibilityNotice(message = "") {
  const notice = $("#visibilityNotice");
  notice.textContent = message;
  notice.hidden = !message;
}
function logRunSettings(skills, preflight, hiddenItems) {
  const names = [
    ...(hiddenItems?.skills ?? []).map(id => roles[libraryRoles.get(id)]?.[0] ?? id),
    ...(hiddenItems?.elements ?? []).map(id => libraryElements[id]),
  ];
  showVisibilityNotice(names.length
    ? "This workflow includes items hidden from your menus: " + names.join(", ") + ". They remain available to the run."
    : hiddenItems === null ? "Menu visibility settings could not be read." : "");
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
  if (step.trials) log("Research trials", step.trials.map((trial) => trial.id + " · " + trial.status).join("\n"), undefined, true, time);
  if (step.reviewerThread) log("Independent review", "Reviewed in a fresh Codex conversation.", undefined, false, time);
  if (step.files.length) log("Files", step.files.join(", "), undefined, false, time);
  const checks = step.handoff;
  if (checks) {
    for (const check of checks.pending.filter(item => item.requestedAt === step.number)) {
      const reason = check.changed ? "Inputs changed: " + check.changed.join(", ") : "Revision requested";
      log("Recheck pending", reason + " · " + nodes.get(check.reviewer)?.name +
        " must assess the revised work.", undefined, true, time);
    }
    for (const check of checks.completed) {
      log("Rechecked", nodes.get(check.reviewer)?.name + " reassessed the request from step " +
        check.requestedAt + ".", undefined, true, time);
    }
    if (!step.next && checks.pending.length) {
      const names = checks.pending.map(check => nodes.get(check.reviewer)?.name);
      log("Outstanding checks", names.join(", "), undefined, true, time);
    }
  }
  if (step.isolatedTest) {
    const { status, message, output } = step.isolatedTest;
    log("Isolated tests", [status.replaceAll("_", " ") + " · " + message, output].filter(Boolean).join("\n\n"), undefined, true, time);
  }
  if (step.next) log("Route", step.name + " → " + nodes.get(step.next)?.name, undefined, false, time);
  if (step.pauseReason && step.next) log("Run paused", step.pauseReason, undefined, false, time);
}
function restoreRunLog({ flow, history, preflight, hiddenItems, failures = [] }, session) {
  $("#logs").replaceChildren();
  logRunSettings(flow.skills, preflight, hiddenItems);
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
  function route(a, b, color, hot, labelText, membership = false) {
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
      hot, membership,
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
  for (const board of state.boards)
    for (const skill of board.skills)
      if (positions.has(board.id) && positions.has(skill))
        route(positions.get(board.id), positions.get(skill), "#a57327", false, undefined, true);
  const entry = positions.get(state.entry);
  if (entry) route(positions.get(state.initialPrompt.id), entry, "#67968a", false);
  if (temp && positions.has(start)) route(positions.get(start), { ...temp, width: 0, height: 0 }, "#77608e", true);
  draw(field.clientWidth, field.clientHeight, routes, effectiveScale);
}
function render() {
  const area = $("#nodes");
  area.replaceChildren();
  for (const a of canvasItems()) {
    const opening = a === state.initialPrompt;
    const board = isBoard(a);
    const control = isControlBlock(a) || board;
    const n = document.createElement("div");
    n.id = a.id;
    n.tabIndex = 0;
    n.className = "node" + (opening ? " initial-prompt" : board ? " control-block message-board" : control ? " control-block" : "") + (a.id === selected ? " selected" : "");
    n.setAttribute("aria-label", a.name + (opening || control ? "" : " skill"));
    n.style.cssText =
      "--card:" + (board ? roles[boardType][2] : a.color) + ";left:" + a.x * 100 + "%;top:" + a.y * 100 + "%";
    n.innerHTML =
      (opening ? "" : board ? boardIcon : blockIcon(a)) + "<strong>" +
      escape(a.name) +
      "</strong>" +
      (opening ? "" : "<small>" + canvasSubtitle(a) + "</small>") +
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
    n.querySelector("strong").title = a.name;
    if (!opening && !control) art(n.querySelector("canvas"), a.type);
    area.append(n);
    n.onkeydown = (e) => {
      if (e.key === "Enter" && e.target === n) {
        e.preventDefault();
        if (select(a.id)) node(a.id).focus();
      }
    };
    n.onpointerdown = (e) => {
      if (panDrag || !e.isPrimary || e.button !== 0) return;
      if (canvasReadOnly()) { select(a.id); return; }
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
      if (!select(a.id)) return;
      const active = node(a.id);
      const bounds = active.getBoundingClientRect();
      drag = { id: a.id, dx: e.clientX - bounds.left - bounds.width / 2, dy: e.clientY - bounds.top - bounds.height / 2 };
    };
  }
  const blocks = state.skills.length + state.boards.length;
  const links = state.edges.length + Number(Boolean(state.entry)) + state.boards.reduce((n,b) => n+b.skills.length, 0);
  const noun = (state.boards.length || state.skills.some(isControlBlock)) ? "block" : "skill";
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
function applyInspector() {
  if (inspectorEdited) $("#ins .apply").click();
  return !inspectorEdited;
}
function select(id) {
  if (!applyInspector()) return false;
  selected = id;
  document
    .querySelectorAll(".node")
    .forEach((n) => n.classList.toggle("selected", n.id === id));
  inspector();
  return true;
}
function connect(a, b) {
  if (!applyInspector()) return;
  const board = state.boards.find(item => item.id === a || item.id === b);
  if (board) {
    const member = state.skills.find(item => item.id === (board.id === a ? b : a));
    if (!member || isControlBlock(member)) return status("Connect a message board to a skill");
    if (board.skills.includes(member.id)) return status("This skill is already connected");
    board.skills.push(member.id);
    save(); render(); inspector();
    return status(member.name + " joined " + board.name);
  }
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
  if (elementTypes.includes(type) && !visibleElements.has(type)) return;
  if (type === openingType) return select(state.initialPrompt.id);
  if (canvasReadOnly() || (!elementTypes.includes(type) && !visibleSkillRoles.has(type))) return;
  if (!applyInspector()) return;
  const a = type === boardType
    ? {id: crypto.randomUUID(), name: "Message board", x: p.x, y: p.y, skills: []}
    : skill(type, p.x, p.y);
  const used = canvasItems().map((a) => a.name);
  for (let i = 2; used.includes(a.name); i++) a.name = roles[type][0] + " " + i;
  if (type === boardType) state.boards.push(a);
  else {
    state.skills.push(a);
    state.entry ||= a.id;
  }
  selected = a.id;
  state.reviewSuggested = true;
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
function addToLibrary(i) {
  const [name, role, color, id, metadata] = roles[i];
  const label = metadata?.toolAccess ? "Skill with tool access" : role;
  const el = document.createElement("button");
  el.className = "role";
  el.draggable = true;
  el.title = metadata?.description || "Click to inspect or drag onto the canvas";
  el.dataset.roleIndex = String(i);
  el.dataset.search = [name, label, id, metadata?.description].join(" ").toLowerCase();
  el.style.setProperty("--card", color);
  el.innerHTML =
    (i === boardType ? boardIcon : i === ifType ? ifIcon : i === promptType || i === openingType ? promptIcon : i === reviewType ? reviewIcon : '<canvas class="sprite"></canvas>') + '<span><strong>' +
    escape(name) +
    "</strong><small>" +
    label +
    '</small></span><span class="grip">⠿</span>';
  if (el.querySelector("canvas")) art(el.querySelector("canvas"), i >= templates.length ? plainType : i);
  el.ondragstart = (e) => e.dataTransfer.setData("text/skill", String(i));
  el.onclick = () => {
    // Library selections are role indexes. Canvas selections are node IDs.
    select(i === openingType ? state.initialPrompt.id : i);
  };
  if (i === openingType) { el.draggable = false; el.title = "Select the workflow’s initial prompt"; }
  $(elementTypes.includes(i) ? "#elements" : "#roles").append(el);
}
elementTypes.forEach(addToLibrary);
function filterLibrary() {
  const query = $("#skillSearch").value.trim().toLowerCase();
  for (const el of $("#roles").children) el.hidden = !el.dataset.search.includes(query);
}
$("#skillSearch").oninput = filterLibrary;
function renderSkillPalette({ skills, hidden, hiddenElements = [] }) {
  visibleElements = new Set(elementTypes.filter(type => !hiddenElements.includes(roles[type][3])));
  $("#elements").replaceChildren();
  visibleElements.forEach(addToLibrary);
  const allowed = new Set();
  const hiddenSkills = new Set(hidden);
  libraryEntries = new Map(skills.map((item) => [item.id, item]));
  for (const item of skills) {
    const { id } = item;
    if (!libraryRoles.has(id)) {
      libraryRoles.set(id, roles.length);
      roles.push([id, "Markdown skill", "#d4e4df", id]);
    }
    const type = libraryRoles.get(id);
    roles[type][4] = item;
    if (!hiddenSkills.has(id)) allowed.add(type);
  }
  visibleSkillRoles = allowed;
  $("#roles").replaceChildren();
  if (allowed.has(plainType)) addToLibrary(plainType);
  [...allowed].filter((type) => type !== plainType).sort((a, b) => a - b).forEach(addToLibrary);
  const message = $("#skillCatalogStatus");
  message.textContent = "No skills are visible in the menu.";
  message.hidden = Boolean(allowed.size);
  filterLibrary();
  if (typeof selected === "number") {
    if (!visibleElements.has(selected) && !allowed.has(selected)) select(state.initialPrompt.id);
    else inspector();
  } else updateReplacementChoices(get(selected));
}
configureSkillLibrary({ send, onUpdate: renderSkillPalette, onRefresh: resolveDraftSkillAliases });
readSkillLibrary().then(renderSkillPalette).catch((error) => {
  $("#skillCatalogStatus").textContent = error.message;
});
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
$("#link").onclick = () => { if (!canvasReadOnly()) setMode("link"); };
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
  const blocks = canvasItems().map((block) => {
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
  const customSettings = choice;
  const usesTools = usesSkillTools(settings);
  const inheritedProvider = state.providerDefaults.provider;
  container.innerHTML =
    (skillScope
      ? '<fieldset class="provider-group"><legend>Model provider</legend><label><input type="radio" name="providerMode" value="default"> Use default</label><label><input type="radio" name="providerMode" value="custom"> Specify for this skill</label><small class="inherited"></small></fieldset>'
      : "") +
    `<fieldset class="provider-group provider-choice"><legend>Provider</legend>
      <label><input type="radio" name="${prefix}Provider" value="codex"> Codex</label>
      <label><input type="radio" name="${prefix}Provider" value="codex-local"> Codex + local model</label>
      ${usesTools ? "" : `<label><input type="radio" name="${prefix}Provider" value="local"> Local model</label>`}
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
  const selectedProvider = usesTools && customSettings.provider === "local" ? "codex-local" : customSettings.provider;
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
        ? (usesTools || settings.readWorkspace || settings.independentReview ? "Local model cannot provide file access. Choose a Codex runtime." : "Local model · " + state.providerDefaults.localAddress)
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
    controls.disabled = inherit || canvasReadOnly();
    if (skillScope) container.querySelector(".inherited").hidden = !inherit;
    const showLocal = !inherit && value.provider === "local";
    container.querySelector(".local-fields").hidden = !showLocal;
    address.disabled = model.disabled = !showLocal || canvasReadOnly();
    const showCodexLocal = !inherit && value.provider === "codex-local";
    container.querySelector(".codex-local-fields").hidden = !showCodexLocal;
    runtime.disabled = codexModel.disabled = !showCodexLocal || canvasReadOnly();
    onChange(inherit ? inheritedProvider : value.provider);
  }
  container.querySelectorAll("input").forEach((el) => (el.disabled = canvasReadOnly()));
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
  if (!applyInspector()) return;
  const dialog = $("#appOptions");
  const read = providerControls(
    $("#globalProvider"),
    state.providerDefaults,
    false,
  );
  $("#optionsForm .apply").disabled = canvasReadOnly();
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
  for (const input of [model, effort, repeat, browser]) input.disabled = canvasReadOnly();
  const limitFields = $("#visitLimits");
  limitFields.hidden = !state.visitLimits?.length;
  const limits = (state.visitLimits ?? []).map(limit => {
    const label = document.createElement("label");
    const field = document.createElement("input");
    Object.assign(field, { type: "number", min: 0, max: limit.ceiling, required: true,
      value: limit.max, disabled: canvasReadOnly() });
    label.append(limit.name + " (0–" + limit.ceiling + ")", field);
    return { limit, label, field };
  });
  $("#visitLimitFields").replaceChildren(...limits.map(item => item.label));
  $("#optionsForm").onsubmit = (e) => {
    e.preventDefault();
    if (canvasReadOnly()) return;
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
    for (const { limit, field } of limits) limit.max = field.valueAsNumber;
    state.providerDefaults = defaults;
    state.runOptions = repeat.checked || browser.checked
      ? { pauseOnRepeat: repeat.checked, browserPreflight: browser.checked }
      : undefined;
    save();
    dialog.close();
    inspector();
    status("Options saved");
  };
  dialog.showModal();
};
$("#closeOptions").onclick = () => $("#appOptions").close();

async function showSkillText(form, skill, session = (run || archivedView) ? boardSession : null) {
  form.innerHTML = '<label for="skillText">Skill definition</label>' +
    '<p class="skill-source" hidden></p>' +
    '<p class="note" role="status" hidden></p>' +
    '<textarea id="skillText" readonly spellcheck="false"></textarea>';
  const text = form.querySelector("#skillText");
  const source = form.querySelector(".skill-source");
  const notice = form.querySelector("[role=status]");
  const query = skillSourceQuery(skill, session);
  function showInline() {
    notice.textContent = session ? "Instructions saved in this run’s workflow." :
      "Older draft instructions. Saving or running the workflow will give them a shared source file.";
    text.value = skill.system;
  }
  notice.hidden = false;
  if (!query) {
    if (typeof skill.system === "string") showInline();
    else if (skill.skillPath) notice.textContent = "This draft’s older skill reference could not be moved into the library.";
    else notice.textContent = "This node has no skill source.";
    return;
  }
  notice.textContent = "Loading skill definition…";
  try {
    const response = await fetch("/api/skill-source?" + query);
    const data = await response.json();
    if (session && response.status === 404 && !skill.skillPath && typeof skill.system === "string") {
      showInline();
      return;
    }
    if (!response.ok) throw Error(data.error);
    source.textContent = data.source;
    source.hidden = false;
    text.value = data.content;
    notice.textContent = session ? "Captured for this run" + (data.digest ? " · SHA-256 " + data.digest : "") :
      "Current source file";
    notice.style.overflowWrap = "anywhere";
  } catch (error) {
    notice.textContent = error.message;
  }
}

function updateReplacementChoices(skill) {
  const field = $("#replaceSkillField");
  if (!field || !libraryEntries) return;
  const mustReplace = !canvasReadOnly() &&
    (skill.skillPath || !libraryEntries.has(skill.librarySkill));
  field.hidden = !mustReplace;
  if (!mustReplace) return;
  const picker = $("#replacementSkill");
  const currentChoice = picker.value;
  picker.replaceChildren(new Option("Choose a local skill", ""));
  for (const id of [...libraryEntries.keys()].sort((a, b) => a.localeCompare(b))) {
    picker.add(new Option(id, id));
  }
  picker.value = libraryEntries.has(currentChoice) ? currentChoice : "";
  picker.disabled = !libraryEntries.size;
}

async function resolveDraftSkillAliases() {
  if (canvasReadOnly()) return;
  const draft = state;
  const pending = draft.skills.filter(unresolvedSkillReference)
    .map((skill) => ({ skill, reference: skill.librarySkill }));
  if (!pending.length) return;
  try {
    const { definition } = await send("/api/normalize-workflow", {
      definition: { skills: pending.map(({ skill }) => skill) },
    });
    if (state !== draft || canvasReadOnly()) return;
    const { name, saved } = state.workflow;
    const wasSaved = saved === workflowFingerprint(name, workflowDefinition());
    let changed = false;
    let selectionChanged = false;
    for (const [index, { skill, reference }] of pending.entries()) {
      const resolved = definition.skills[index];
      if (skill.librarySkill !== reference || resolved.librarySkill === reference ||
        !draft.skills.includes(skill)) continue;
      if (skill.id === selected && $("#replacementSkill")?.value) continue;
      skill.librarySkill = resolved.librarySkill;
      skill.usesTools = resolved.usesTools;
      changed = true;
      if (skill.id === selected) selectionChanged = true;
    }
    if (!changed) return;
    if (wasSaved) state.workflow.saved = workflowFingerprint(name, workflowDefinition());
    save();
    if (!selectionChanged) return;
    if (inspectorEdited) updateReplacementChoices(get(selected));
    else inspector();
  } catch (error) {
    log("Skill sources", error.message);
  }
}

function inspectBoard(board, ins) {
  ins.innerHTML = '<div class="form"><label>Board name<input maxlength="100"></label><p class="note">Connect skills to deliver posts automatically. Other skills can still see earlier posts in a shared conversation or workspace. Keep sensitive information off the board.</p><div class="members"></div><button class="apply remove-board">Remove board</button><div class="posts"></div></div>';
  const input = ins.querySelector("input");
  input.value = board.name; input.disabled = canvasReadOnly();
  input.onchange = () => { board.name = input.value.trim() || board.name; input.value = board.name; save(); render(); };
  const members = ins.querySelector(".members");
  for (const id of board.skills) {
    const button = document.createElement("button");
    button.textContent = "Disconnect " + get(id).name;
    button.disabled = canvasReadOnly();
    button.onclick = () => { board.skills = board.skills.filter(item => item !== id); save(); render(); inspector(); };
    members.append(button);
  }
  const available = state.skills.filter(skill => !isControlBlock(skill) && !board.skills.includes(skill.id));
  if (available.length && !canvasReadOnly()) {
    const picker = document.createElement("select");
    picker.setAttribute("aria-label", "Connect a skill to " + board.name);
    picker.add(new Option("Connect a skill…", ""));
    for (const skill of available) picker.add(new Option(skill.name, skill.id));
    picker.onchange = () => { if (picker.value) connect(board.id, picker.value); };
    members.append(picker);
  }
  const remove = ins.querySelector(".remove-board");
  remove.disabled = canvasReadOnly();
  remove.onclick = () => {
    state.boards = state.boards.filter(item => item !== board);
    selected = state.initialPrompt.id;
    save(); render(); inspector();
  };
  if (boardSession) {
    const posts = ins.querySelector(".posts");
    const refresh = document.createElement("button");
    refresh.textContent = "Read board posts";
    const list = document.createElement("div");
    posts.append(refresh, list);
    let lastPosts;
    let poll;
    refresh.onclick = async () => {
      clearTimeout(poll);
      if (!refresh.isConnected) return;
      refresh.disabled = true;
      try {
        const response = await fetch("/api/sessions/" + encodeURIComponent(boardSession) + "/boards/" + encodeURIComponent(board.id));
        if (!response.ok) throw Error("Could not load board posts.");
        const {posts} = await response.json();
        const version = JSON.stringify(posts);
        if (version === lastPosts) return;
        lastPosts = version;
        list.textContent = posts.length ? "" : "No posts yet.";
        for (const post of posts) {
          const title = document.createElement("strong"), body = document.createElement("p");
          title.textContent = post.author; body.className = "board-post"; body.textContent = post.text;
          list.append(title,body);
        }
      } catch (error) { lastPosts = undefined; list.textContent = error.message; }
      finally {
        refresh.disabled = false;
        if (run && refresh.isConnected) poll = setTimeout(() => refresh.click(), 3000);
      }
    };
    refresh.click();
  }
}
function inspector() {
  inspectorEdited = false;
  const ins = $("#ins");
  for (const button of document.querySelectorAll(".role[data-role-index]"))
    button.toggleAttribute("data-previewed", Number(button.dataset.roleIndex) === selected);
  if (elementDescriptions.has(selected)) {
    const [name, role, color] = roles[selected];
    ins.innerHTML = '<div class="profile" style="--card:' + color + '"><div><strong>' +
      escape(name) + '</strong><small>' + role +
      '</small></div></div><div class="form"></div>';
    ins.querySelector(".form").textContent = elementDescriptions.get(selected);
    return;
  }
  const preview = typeof selected === "number";
  const a = preview ? skill(selected, 0, 0) : get(selected);
  if (!a) {
    ins.textContent = "Add a skill to configure it.";
    return;
  }
  if (a === state.initialPrompt) {
    ins.innerHTML = '<div class="form initial-form"><label for="initialText">Initial prompt</label><textarea id="initialText" rows="8" placeholder="Describe the software, required behaviour, acceptance checks, and delivery format."></textarea><p class="note" id="firstSkill"></p></div>';
    $("#initialText").value = state.goal;
    $("#initialText").disabled = canvasReadOnly();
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
  if (isBoard(a)) return inspectBoard(a, ins);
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
    '</small></div></div>' +
    (preview ? '<p class="note">Library preview. Drag this skill onto the canvas to edit its settings and connect routes.</p>' : "") +
    '<div class="tabs">' +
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
    '</div>';
  if (!control) art(ins.querySelector("canvas"), a.type);
  ins.querySelectorAll(".tabs button").forEach(
    (el) =>
      (el.onclick = () => {
        if (!applyInspector()) return;
        tab = el.textContent;
        inspector();
      }),
  );
  const previewControls = preview && tab !== "Skill";
  const form = document.createElement(previewControls ? "fieldset" : "div");
  form.className = "form";
  if (previewControls) form.disabled = true;
  ins.append(form);
  if (tab === "Skill") {
    showSkillText(form, a, preview ? null : undefined);
    return;
  }
  if (message && tab === "Configure") {
    form.innerHTML =
      '<label for="promptMessageText">Text to append</label><textarea id="promptMessageText" rows="8"></textarea>' +
      '<p class="note">The next block receives the incoming text followed by this message.</p>';
    const text = $("#promptMessageText");
    text.value = a.prompt;
    text.disabled = canvasReadOnly();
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
    prompt.disabled = mode.disabled = canvasReadOnly();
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
    source.disabled = canvasReadOnly();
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
    folder.disabled = canvasReadOnly();
    folder.oninput = () => {
      a.auditFolder = folder.value.trim();
      save();
    };
    const retries = $("#retryLimit");
    retries.value = a.retryLimit ?? "";
    retries.disabled = canvasReadOnly();
    retries.oninput = () => {
      if (retries.validity.badInput) return;
      if (retries.value === "") delete a.retryLimit;
      else a.retryLimit = retries.valueAsNumber;
      save();
    };
    return;
  }
  if (tab === "Configure") {
    form.innerHTML =
      '<div id="replaceSkillField" hidden><label for="replacementSkill">Replace missing skill</label><select id="replacementSkill"></select><p class="note">Import the original in Skill library settings, or choose a local replacement and save changes.</p></div>' +
      '<label for="name">Skill name</label><input type="text" id="name" required maxlength="100"><label for="prompt">Step directions (optional)</label><textarea id="prompt"></textarea><label for="requiredFiles">Required output files</label><textarea id="requiredFiles" placeholder="One path per line, or outcome => path"></textarea><label><input type="checkbox" id="requireBoardPost"> Require a post on each connected board</label><div id="skillProvider"></div><div id="codexModelField"><label for="model">Codex model</label><input type="text" id="model" maxlength="100" placeholder="Local Codex default" title="Enter a model ID supported by your Codex CLI, or leave blank for its configured default."></div><div id="creativityField" hidden><label for="creativity">Creativity <span class="val">' +
      a.creativity +
      '%</span></label><input type="range" min="0" max="100" id="creativity"><div class="range-ends"><span>Precise</span><span>Imaginative</span></div></div>' +
      '<div id="readWorkspaceField" hidden><label><input type="checkbox" id="readWorkspace"> Read files in the run workspace</label></div>' +
      '<div id="independentReviewField" hidden><label><input type="checkbox" id="independentReview"> Review in a fresh Codex conversation</label></div>' +
      '<div id="parallelTrialsField" hidden><label><input type="checkbox" id="parallelTrials"> Run the research trial plan with parallel agents</label></div>' +
      '<div id="auditTargetField" hidden><label for="auditTarget">Audit evidence for</label><select id="auditTarget"></select></div>' +
      '<label><input type="checkbox" id="isolatedTests"> Run isolated tests after this skill</label><button class="apply">✓ &nbsp; Save changes</button>';
    updateReplacementChoices(a);
    for (const key of ["name", "prompt", "creativity", "model"]) {
      const el = form.querySelector("#" + key);
      if (!el) continue;
      el.value = a[key] ?? "";
      el.disabled = canvasReadOnly();
    }
    const requiredFiles = $("#requiredFiles"), requireBoardPost = $("#requireBoardPost");
    requiredFiles.value = (a.requiredFiles ?? []).map(f => f.outcome ? f.outcome + " => " + f.path : f.path).join("\n");
    requireBoardPost.checked = Boolean(a.requireBoardPost);
    requiredFiles.disabled = requireBoardPost.disabled = canvasReadOnly();
    const isolatedTests = $("#isolatedTests");
    isolatedTests.checked = a.isolatedTests ?? false;
    isolatedTests.disabled = canvasReadOnly();
    const readWorkspace = $("#readWorkspace"), auditTarget = $("#auditTarget");
    const parallelTrials = $("#parallelTrials");
    $("#parallelTrialsField").hidden = a.librarySkill !== "conduct-research" &&
      !a.skillPath?.endsWith("/conduct-research/SKILL.md");
    parallelTrials.checked = Boolean(a.parallelTrials);
    parallelTrials.disabled = canvasReadOnly();
    const independentReview = $("#independentReview");
    independentReview.checked = Boolean(a.independentReview);
    independentReview.disabled = Boolean(run);
    readWorkspace.checked = a.readWorkspace ?? false;
    readWorkspace.disabled = auditTarget.disabled = canvasReadOnly();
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
        $("#independentReviewField").hidden = usesSkillTools(a);
        $("#readWorkspaceField").hidden = usesSkillTools(a);
      },
    );
    form.querySelector(".apply").disabled = canvasReadOnly();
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
      const outputs = requiredFiles.value.split("\n").map(line => line.trim()).filter(Boolean).map(line => {
        const split = line.indexOf("=>");
        return split < 0 ? { path: line } : { outcome: line.slice(0, split).trim(), path: line.slice(split + 2).trim() };
      });
      if (!validOutputRequirements(outputs)) {
        status("Enter relative file paths and valid outcome labels.");
        requiredFiles.focus();
        return;
      }
      const settings = readProvider();
      if (!settings) return;
      if (outputs.length) a.requiredFiles = outputs;
      else delete a.requiredFiles;
      if (requireBoardPost.checked) a.requireBoardPost = true;
      else delete a.requireBoardPost;
      Object.assign(a, settings);
      a.name = name;
      a.prompt = $("#prompt").value;
      a.creativity = +$("#creativity").value;
      a.model = $("#model").value.trim();
      if (isolatedTests.checked) a.isolatedTests = true;
      else delete a.isolatedTests;
      if (readWorkspace.checked && !$("#readWorkspaceField").hidden) a.readWorkspace = true;
      else delete a.readWorkspace;
      if (independentReview.checked && !$("#independentReviewField").hidden) a.independentReview = true;
      else delete a.independentReview;
      if (parallelTrials.checked && !$("#parallelTrialsField").hidden) a.parallelTrials = true;
      else delete a.parallelTrials;
      if (auditTarget.value) a.auditTarget = auditTarget.value;
      else delete a.auditTarget;
      const replacement = libraryEntries?.get($("#replacementSkill").value);
      if (replacement && !$("#replaceSkillField").hidden) {
        delete a.skillPath;
        delete a.system;
        delete a.usesTools;
        Object.assign(a, skillReference(replacement.id, replacement.toolAccess));
        if (replacement.toolAccess) {
          // Preserve the selected runtime. Incompatible steps are listed before a run.
          delete a.independentReview;
          delete a.readWorkspace;
        }
        if (!replacement.toolAccess || replacement.id !== "conduct-research") delete a.parallelTrials;
      }
      inspectorEdited = false;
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
    entry.disabled = canvasReadOnly() || a.id === state.entry;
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
      : humanReview ? "The workflow finishes after this review." : preview ? "No workflow connections yet." : "The session finishes after this skill.");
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
      condition.disabled = canvasReadOnly();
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
      remove.disabled = canvasReadOnly();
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
        rewrite.disabled = canvasReadOnly() || a.responseMode === "none";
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
  }
  if (tab === "Configure" || control) {
    const del = document.createElement("button");
    del.className = "apply";
    del.textContent = branch ? "Remove If block" : message ? "Remove prompt message" : humanReview ? "Remove Human review" : "Remove skill";
    del.disabled = canvasReadOnly();
    del.onclick = () => {
      state.skills = state.skills.filter((n) => n !== a);
      if (state.visitLimits) {
        state.visitLimits = state.visitLimits.map(limit => ({ ...limit, steps: limit.steps.filter(id => id !== a.id) }))
          .filter(limit => limit.steps.length);
      }
      state.edges = state.edges.filter(([from, to]) => from !== a.id && to !== a.id);
      for (const board of state.boards) board.skills = board.skills.filter(id => id !== a.id);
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
  if (select(state.initialPrompt.id)) $("#initialText").focus();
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
  if (!response.ok) throw Object.assign(Error(data.error), { category: data.category });
  return data;
}
function graphDefinition(source = state) {
  return {
    skills: source.skills.map((skill) => sessionSkill(skill, source.providerDefaults)),
    boards: source.boards,
    edges: source.edges,
    entry: source.entry,
    max: source.max,
    ...(source.visitLimits && { visitLimits: source.visitLimits }),
    ...(source.runOptions && { runOptions: source.runOptions }),
  };
}
function workflowDefinition(source = state) {
  const graph = graphDefinition(source);
  return {
    ...graph,
    skills: graph.skills.map((skill, index) => ({
      ...skill,
      model: source.skills[index].model,
      reasoningEffort: source.skills[index].reasoningEffort,
    })),
    initialPrompt: { x: source.initialPrompt.x, y: source.initialPrompt.y },
    providerDefaults: source.providerDefaults,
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
  const title = state.workflow.name.trim() || (archivedView && state.workflowName === undefined ? "Archived workflow" : "Untitled workflow");
  const heading = $("#canvasTitle");
  heading.textContent = title;
  heading.title = title;
  $("#workflowControls").disabled = canvasReadOnly() || workflowBusy;
  $("#reloadWorkflow").disabled = !id;
  const reviewButton = $("#openWorkflowReview");
  reviewButton.hidden = canvasReadOnly();
  reviewButton.disabled = workflowBusy;
  reviewButton.classList.toggle("review-suggested", state.reviewSuggested === true);
  $("#link").disabled = canvasReadOnly();
  $("#max").disabled = canvasReadOnly();
  $("#returnDraft").hidden = !archivedView;
  $("#returnDraft").disabled = Boolean(run || workflowBusy);
  $("#replayRun").hidden = !archivedView?.canReplay;
  $("#replayRun").disabled = Boolean(run || workflowBusy);
  $("#play").disabled = Boolean(workflowBusy || (archivedView && !resumeId && !run));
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
function showArchivedCanvas(savedRun, id) {
  const { flow, history } = savedRun;
  archivedView ||= {
    draft: state,
    boardSession,
    resumeId,
    selected,
    tab,
    log: [...$("#logs").childNodes],
    visibilityNotice: $("#visibilityNotice").textContent,
    steps: $("#msgCount").textContent,
  };
  archivedView.canReplay = savedRun.canReplay;
  state = {
    ...flow,
    boards: savedRun.canvasBoards ?? canvasBoards(flow, history),
    initialPrompt: { ...initialPromptNode, ...flow.initialPrompt },
    providerDefaults: { ...defaultProvider, ...flow.providerDefaults },
    workflow: { id: null, revision: 0, name: typeof flow.workflowName === "string" ? flow.workflowName : "", saved: null },
  };
  boardSession = id;
  selected = state.initialPrompt.id;
  current = null;
  drag = null;
  $("#workflowName").value = state.workflow.name;
  $("#max").value = state.max;
  $("#msgCount").textContent = history.length + (history.length === 1 ? " step" : " steps");
  setMode("select");
  render();
  fitWorkflow(true);
  inspector();
  return restoreRunLog(savedRun, id);
}
$("#returnDraft").onclick = () => {
  if (!archivedView || run || workflowBusy) return;
  const saved = archivedView;
  const finishedDraftRun = !resumeId && boardSession === saved.resumeId;
  archivedView = null;
  state = saved.draft;
  boardSession = saved.boardSession;
  selected = saved.selected;
  tab = saved.tab;
  if (saved.resumeId && !finishedDraftRun) rememberResume(saved.resumeId);
  else clearResume();
  $("#workflowName").value = state.workflow.name;
  $("#max").value = state.max;
  $("#msgCount").textContent = saved.steps;
  $("#logs").replaceChildren(...saved.log);
  showVisibilityNotice(saved.visibilityNotice);
  $("#play").textContent = resumeId ? "▶ Resume workflow" : "▶ Run workflow";
  setMode("select");
  render();
  fitWorkflow(true);
  inspector();
  syncWorkflowControls();
};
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
  boardSession = null;
  state = {
    ...flow,
    boards: canvasBoards(flow),
    initialPrompt: { ...initialPromptNode, ...flow.initialPrompt },
    providerDefaults: { ...defaultProvider, ...flow.providerDefaults },
    goal: workflow.id ? "" : initialPromptTemplate,
    reviewSuggested: !workflow.id,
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
  showVisibilityNotice();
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
  if (canvasReadOnly() || workflowBusy || !canReplaceDraft()) return;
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
async function saveNamedWorkflow(name, copy = false, review) {
  if (canvasReadOnly() || workflowBusy) return false;
  if (inspectorEdited) {
    $("#ins .apply").click();
    if (inspectorEdited) {
      const message = "Check the skill settings before saving the workflow.";
      syncWorkflowControls(message);
      if (copy) $("#saveCopyMessage").textContent = message;
      return false;
    }
  }
  const flow = review?.flow ?? workflowDefinition();
  const problem = providerProblem(flow);
  if (problem) {
    syncWorkflowControls(problem);
    if (copy) $("#saveCopyMessage").textContent = problem;
    if (review) workflowReviewMessage.textContent = problem;
    return false;
  }
  const savedFingerprint = workflowFingerprint(name, flow);
  const { id, revision } = state.workflow;
  const updating = id && !copy;
  workflowBusy = true;
  syncWorkflowControls("Saving workflow…");
  let message;
  try {
    const publish = () => send(updating ? "/api/workflows/" + encodeURIComponent(id) : "/api/workflows",
      { name, flow, revision }, undefined, updating ? "PUT" : "POST");
    const saved = review ? await persistReviewedWorkflow(state, review.edits, publish) : await publish();
    state.workflow = { ...saved, name, saved: savedFingerprint };
    $("#workflowName").value = name;
    save();
    await showWorkflows();
    return true;
  } catch (error) {
    message = error.message;
    if (copy) $("#saveCopyMessage").textContent = message;
    if (review && error.category === "workflow-revision") {
      message = "A newer workflow revision already exists. Your selected changes are on the canvas. Save this draft as a copy or close to keep editing.";
      save();
      render();
      inspector();
      workflowReviewDialog.close();
      openSaveCopyDialog(message);
    } else if (review) {
      workflowReviewMessage.textContent = message;
    }
    return false;
  } finally {
    workflowBusy = false;
    syncWorkflowControls(message);
  }
}
$("#newWorkflow").onclick = () => {
  if (canvasReadOnly() || workflowBusy || !canReplaceDraft()) return;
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
function openSaveCopyDialog(message = "") {
  $("#copyName").value = state.workflow.name.trim().slice(0, 95) + (state.workflow.name.trim() ? " copy" : "");
  $("#saveCopyMessage").textContent = message;
  $("#saveCopyDialog").showModal();
  $("#copyName").select();
}
$("#copyWorkflow").onclick = () => openSaveCopyDialog();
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
const workflowReviewDialog = $("#workflowReviewDialog"),
  workflowReviewMessage = $("#workflowReviewMessage"),
  workflowReviewFindings = $("#workflowReviewFindings"),
  workflowReviewName = $("#workflowReviewName"),
  applyWorkflowReview = $("#applyWorkflowReview"),
  dismissWorkflowReview = $("#dismissWorkflowReview");
let workflowReview;

function workflowReviewFingerprint(flow = workflowDefinition()) {
  const { id, revision, name } = state.workflow;
  return JSON.stringify([id, revision, name, state.goal, flow]);
}

function workflowReviewProposal(flow, edit) {
  if (!edit || typeof edit.node !== "string") return;
  const skill = flow.skills.find(({ id }) => id === edit.node);
  if (!skill) return;
  const { type, node, value } = edit;
  const key = JSON.stringify(type === "removeRoute" ? [type, node, value] : [type, node]);
  if (type === "routeConditions") {
    const changes = validatedRouteConditions(skill, flow.edges, value);
    if (!changes) return;
    const routes = flow.edges.filter(([from]) => from === node);
    const describe = edges => edges.map(([, to, label]) =>
      `${flow.skills.find(s => s.id === to).name} — ${label || "(empty)"}`).join("\n");
    return { key, edit: { type, node, value: changes }, label: `Arrows from ${skill.name}`,
      before: describe(routes), after: describe(applyRouteConditions(routes, node, changes)),
      fillsBlanks: changes.every(({ to }) => !routes.find(edge => edge[1] === to)[2].trim()) };
  }
  if (type === "removeRoute" && typeof value === "string") {
    const routes = flow.edges.filter(([from, to]) => from === node && to === value);
    const destination = flow.skills.find(({ id }) => id === value);
    if (routes.length !== 1 || !destination) return;
    const [, , condition, action] = routes[0];
    const before = `${skill.name} → ${destination.name}` + (condition ? ` (${condition})` : "") +
      (action === rewriteRoute ? " · rewrite with feedback" : "");
    return { key, edit: { type, node, value }, label: "Remove route", before, after: "Route removed" };
  }
  if (isControlBlock(skill)) return;
  if (type === "directions" && typeof value === "string" && value !== skill.prompt) {
    return { key, edit: { type, node, value }, label: `Step directions for ${skill.name}`, before: skill.prompt, after: value };
  }
  if (type === "outputs" && validOutputRequirements(value)) {
    const files = value.map(({ path, outcome }) => outcome === undefined ? { path } : { path, outcome });
    const showFiles = (outputs) => outputs.map(({ path, outcome }) => outcome ? `${outcome} => ${path}` : path).join("\n");
    const before = showFiles(skill.requiredFiles ?? []), after = showFiles(files);
    if (before !== after) return { key, edit: { type, node, value: files }, label: `Required output files for ${skill.name}`, before, after };
  }
  if (type === "readWorkspace" && value === true && !skill.readWorkspace && !skill.independentReview && isCodexProvider(skill.provider) && !usesSkillTools(skill)) {
    return { key, edit: { type, node, value }, label: `Workspace file access for ${skill.name}`, before: "Off", after: "Read files in the run workspace" };
  }
}

function reviewRouteSelectionError(original, updated) {
  const nodes = new Map(original.skills.map(skill => [skill.id, skill]));
  const graph = (flow) => {
    const edges = flow.edges.filter(([from, to]) => nodes.has(from) && nodes.has(to));
    const next = new Map();
    for (const [from, id] of edges) {
      if (!next.has(from)) next.set(from, []);
      next.get(from).push({ id });
    }
    const reachable = new Set();
    const pending = [flow.entry];
    while (pending.length) {
      const id = pending.pop();
      if (!nodes.has(id) || reachable.has(id)) continue;
      reachable.add(id);
      for (const route of next.get(id) ?? []) pending.push(route.id);
    }
    return { reachable, outcomes: id => downstreamOutcomeRoutes(next.get(id) ?? [], nodes, edges) };
  };
  const before = graph(original), after = graph(updated);
  for (const id of before.reachable) {
    const { name } = nodes.get(id);
    if (!after.reachable.has(id)) return `The selected route removals would make “${name}” unreachable. Deselect a route removal and try again.`;
    if (isControlBlock(nodes.get(id))) continue;
    const remaining = after.outcomes(id);
    const lost = before.outcomes(id).find(({ gate, outcome }) => !remaining.some(branch => branch.gate === gate && branch.outcome === outcome));
    if (lost) return `The selected route removals would take away the “${lost.outcome}” outcome for “${name}”. Deselect a route removal and try again.`;
  }
}

function updateWorkflowReviewControls() {
  const locked = !workflowReview || workflowReview.saving || workflowReview.stale;
  const choices = workflowReview?.choices ?? [];
  for (const { checkbox } of choices) checkbox.disabled = locked;
  if (workflowReview?.focusToggle) workflowReview.focusToggle.disabled = locked;
  workflowReviewName.disabled = locked;
  const selected = choices.filter(choice => choice.checkbox.checked);
  applyWorkflowReview.hidden = !selected.length;
  applyWorkflowReview.disabled = locked || !selected.length;
  applyWorkflowReview.textContent = selected.length && selected.every(choice => choice.edit.type === "routeConditions")
    ? "Save arrow conditions" : selected.length && selected.every(choice => choice.recommended)
    ? "Save file checks" : "Save changes";
}

function showWorkflowReviewFindings(findings, review, focusIndex) {
  const proposedFields = new Set();
  for (const [index, finding] of findings.entries()) {
    if (typeof finding?.title !== "string" || typeof finding.reason !== "string") continue;
    const item = document.createElement("li");
    const title = document.createElement("strong"), reason = document.createElement("p");
    title.textContent = finding.title;
    reason.textContent = finding.reason;
    const proposal = workflowReviewProposal(review.flow, finding.edit);
    if (proposal && !proposedFields.has(proposal.key)) {
      proposedFields.add(proposal.key);
      const label = document.createElement("label"), checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      const recommended = finding.recommended === true && proposal.edit.type === "outputs";
      checkbox.checked = recommended || proposal.fillsBlanks === true;
      checkbox.onchange = () => {
        if (index === focusIndex && review.focusToggle) review.focusToggle.checked = checkbox.checked;
        updateWorkflowReviewControls();
      };
      review.choices.push({checkbox, edit:proposal.edit, recommended, index});
      label.append(checkbox, title);
      item.append(label, reason);
      const preview = document.createElement("details"), summary = document.createElement("summary");
      summary.textContent = proposal.label;
      preview.append(summary);
      for (const [heading, text] of [["Current", proposal.before], ["Suggested", proposal.after]]) {
        const description = document.createElement("span"), value = document.createElement("pre");
        description.textContent = heading;
        value.textContent = text || "(empty)";
        preview.append(description, value);
      }
      item.append(preview);
    } else {
      item.append(title, reason);
    }
    workflowReviewFindings.append(item);
  }
}

$("#openWorkflowReview").onclick = async () => {
  if (canvasReadOnly() || workflowBusy) return;
  if (!applyInspector()) return;
  if (!localReviewOnly(workflowDefinition()) && state.skills.length &&
      !window.confirm("Send the brief, workflow and skill instructions to Codex for review?")) return;
  state.reviewSuggested = false;
  save();
  workflowReview?.controller.abort();
  workflowReview = null;
  workflowReviewFindings.replaceChildren();
  $("#workflowReviewNameField").hidden = true;
  workflowReviewName.required = false;
  workflowReviewName.disabled = true;
  workflowReviewName.value = "";
  applyWorkflowReview.disabled = true;
  workflowReviewMessage.textContent = inspectorEdited
    ? "Save changes in the Inspector before reviewing the workflow." : "Reviewing the workflow…";
  $("#workflowReviewFocus").replaceChildren();
  $("#workflowReviewFocus").hidden = true;
  $("#workflowReviewDetails").open = false;
  $("#workflowReviewDetails").hidden = true;
  applyWorkflowReview.hidden = true;
  workflowReviewDialog.showModal();
  if (inspectorEdited) return;
  const flow = structuredClone(workflowDefinition());
  const controller = new AbortController();
  const review = { flow, controller, choices: [], fingerprint: workflowReviewFingerprint(flow) };
  workflowReview = review;
  try {
    const { findings, notice, focus } = await send("/api/workflow-review", {
      flow: { ...flow, workflowName: state.workflow.name }, ...(hasInitialBrief() && { goal: state.goal }),
    }, controller.signal);
    if (!workflowReviewDialog.open || workflowReview !== review) return;
    if (!Array.isArray(findings)) throw Error("The workflow review returned an invalid result.");
    showWorkflowReviewFindings(findings, review, focus);
    const detail = $("#workflowReviewDetails");
    detail.hidden = findings.length === 0;
    detail.querySelector("summary").textContent = `Review details (${findings.length})`;
    const finding = Number.isInteger(focus) ? findings[focus] : undefined;
    if (finding) {
      const card = $("#workflowReviewFocus");
      const heading = document.createElement("strong"), description = document.createElement("p");
      const choice = review.choices.find(item => item.index === focus);
      const stepName = review.flow.skills.find(skill => skill.id === choice?.edit.node)?.name;
      let question = finding.userQuestion;
      if (choice?.edit.type === "readWorkspace") question = `Should “${stepName}” be able to read the project files?`;
      if (choice?.edit.type === "removeRoute") {
        const nextName = review.flow.skills.find(skill => skill.id === choice.edit.value)?.name;
        question = `Should we remove the shortcut from “${stepName}” to “${nextName}”?`;
      }
      heading.textContent = question || finding.title;
      description.textContent = finding.reason;
      if (choice?.edit.type === "routeConditions") description.style.whiteSpace = "pre-line";
      card.append(heading, description);
      card.hidden = false;
      if (choice) {
        const label = document.createElement("label"), toggle = document.createElement("input");
        toggle.type = "checkbox";
        toggle.checked = choice.checkbox.checked;
        toggle.onchange = () => { choice.checkbox.checked = toggle.checked; updateWorkflowReviewControls(); };
        review.focusToggle = toggle;
        label.append(toggle, question ? "Yes, include this change" : "Include this change");
        card.append(label);
      }
    }
    const needsName = review.choices.length > 0 && !state.workflow.name.trim();
    $("#workflowReviewNameField").hidden = !needsName;
    workflowReviewName.required = needsName;
    updateWorkflowReviewControls();
    const hasNotice = typeof notice === "string" && notice.trim();
    const fileChecks = review.choices.filter(choice => choice.recommended).length;
    let summary;
    if (review.choices.some(choice => choice.edit.type === "routeConditions")) {
      summary = "Review the suggested arrow conditions and save the choices you want to use.";
    } else if (fileChecks) {
      summary = `On ${fileChecks === 1 ? "one handoff" : fileChecks + " handoffs"}, the next step needs a file the previous step already promises to produce. Save the file checks to catch a missing report before work continues.`;
    } else if (finding) {
      summary = "The review found something that could affect the result.";
    } else if (findings.length) {
      summary = "There are suggestions in the review details.";
    } else {
      summary = hasNotice ? "The canvas checks found no issues." : "The review found no issues.";
    }
    workflowReviewMessage.textContent = hasNotice ? `${notice} ${summary}` : summary;
  } catch (error) {
    if (workflowReviewDialog.open && workflowReview === review && !controller.signal.aborted) {
      workflowReviewMessage.textContent = "Could not review the workflow. " + error.message;
    }
  }
};
dismissWorkflowReview.onclick = () => workflowReviewDialog.close();
workflowReviewDialog.oncancel = (event) => {
  if (workflowReview?.saving) event.preventDefault();
};
workflowReviewDialog.onclose = () => {
  if (workflowReviewDialog.open) return;
  workflowReview?.controller.abort();
  workflowReview = null;
};
$("#workflowReviewForm").onsubmit = async (event) => {
  event.preventDefault();
  const review = workflowReview;
  if (!review || review.saving || canvasReadOnly() || workflowBusy) return;
  if (inspectorEdited || workflowReviewFingerprint() !== review.fingerprint) {
    review.stale = true;
    updateWorkflowReviewControls();
    workflowReviewMessage.textContent = "The workflow changed during review. Dismiss this review and open a new one.";
    workflowReviewMessage.focus();
    return;
  }
  const name = state.workflow.name.trim() || workflowReviewName.value.trim();
  if (!name) {
    workflowReviewMessage.textContent = "Enter a name for the workflow.";
    workflowReviewName.focus();
    return;
  }
  const edits = review.choices.filter(({ checkbox }) => checkbox.checked).map(({ edit }) => edit);
  if (!edits.length) return;
  const draft = { ...state, skills: structuredClone(state.skills) };
  applyWorkflowReviewEdits(draft, edits);
  const flow = workflowDefinition(draft);
  const removals = edits.filter(({ type }) => type === "removeRoute");
  const retained = { ...review.flow };
  applyWorkflowReviewEdits(retained, removals);
  const routeError = removals.length && reviewRouteSelectionError(review.flow, retained);
  if (routeError) {
    workflowReviewMessage.textContent = routeError;
    workflowReviewMessage.focus();
    return;
  }
  review.saving = true;
  dismissWorkflowReview.disabled = true;
  updateWorkflowReviewControls();
  workflowReviewMessage.textContent = "Saving the selected changes…";
  try {
    if (await saveNamedWorkflow(name, false, { flow, edits })) {
      render();
      inspector();
      status(`${name} saved with the selected review changes.`);
      workflowReviewDialog.close();
    } else if (workflowReviewDialog.open) {
      workflowReviewMessage.focus();
    }
  } finally {
    review.saving = false;
    dismissWorkflowReview.disabled = false;
    updateWorkflowReviewControls();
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
function confirmRecordedProviders(flow, draft = flow) {
  const cloud = flow.skills.filter(s => !isControlBlock(s) && s.provider === "codex");
  return !cloud.length || (!localReviewOnly(flow) && !localReviewOnly(draft)) ||
    window.confirm("These steps use standard Codex and can send the brief and evidence to it: " +
      cloud.map(s => s.name).join(", ") + ". Continue with these providers?");
}

$("#play").onclick = async () => {
  if (run) {
    run.abort();
    return;
  }
  if (workflowBusy || (archivedView && !resumeId)) return;
  if (!applyInspector()) return;
  if (!resumeId) {
    const definition = workflowDefinition();
    const problem = providerProblem(definition);
    if (problem) {
      status("Check model providers");
      log("Provider", problem, undefined, true);
      return;
    }
    if (!confirmRecordedProviders(definition)) return;
  }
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
  if (!resumeId) boardSession = null;
  syncWorkflowControls();
  total = 0;
  inspector();
  let updateStep, session;
  try {
    let next;
    if (resumeId) {
      const response = await fetch("/api/sessions/" + encodeURIComponent(resumeId), { signal });
      const savedRun = await response.json();
      const { history, error } = savedRun;
      if (!response.ok) throw Error(error);
      for (const step of history) {
        if (step.humanReview) forgetReviewDraft(reviewDraftKey(resumeId, step.number));
      }
      const last = history.at(-1);
      if ((!last || last.next) && !confirmRecordedProviders(savedRun.flow, workflowDefinition(archivedView?.draft ?? state))) {
        status("Resume cancelled");
        return;
      }
      session = { id: resumeId };
      total = history.length;
      next = showArchivedCanvas(savedRun, session.id)?.id;
      syncWorkflowControls();
      if (!next) {
        clearResume();
        const end = runStatus(history.at(-1));
        status(end);
        log("Run", end);
        return;
      }
      log("Run", "Running the saved workflow.");
    } else {
      $("#msgCount").textContent = "0 steps";
      const flow = { ...workflowDefinition(), ...graphDefinition(), goal: state.goal, workflowName: state.workflow.name.trim() };
      if (flow.runOptions?.browserPreflight) status("Checking browser availability");
      session = await send("/api/sessions", flow, signal);
      rememberResume(session.id);
      boardSession = session.id;
      inspector();
      next = state.entry;
      logRunSettings(session.runtimes ?? flow.skills, session.preflight, session.hiddenItems);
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
        const end = runStatus(step);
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
if (draftMigrationError) log("Skill sources", draftMigrationError);
showWorkflows();

$("#archive").onclick = async () => {
  const dialog = $("#archives"),
    list = $("#savedSessions"),
    message = $("#archiveMessage");
  dialog.showModal();
  message.hidden = true;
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
      view.disabled = Boolean(run);
      view.onclick = async () => {
        view.disabled = true;
        message.hidden = true;
        try {
          const response = await fetch("/api/sessions/" + encodeURIComponent(id));
          if (!response.ok) throw Error("Could not open the saved log.");
          const savedRun = await response.json();
          if (run || workflowBusy || !dialog.open) return;
          if (inspectorEdited) {
            $("#ins .apply").click();
            if (inspectorEdited) throw Error("Check the skill settings before opening the saved run.");
          }
          const pending = showArchivedCanvas(savedRun, id);
          if (pending) {
            rememberResume(id);
            $("#play").textContent = "▶ Resume workflow";
            status(isHumanReview(pending) ? "Waiting for human review" : "Run paused");
            log(pending.name, "Select Resume workflow to continue.",
              isControlBlock(pending) ? undefined : { session: id, number: savedRun.history.length + 1 });
          } else {
            clearResume();
            status(runStatus(savedRun.history.at(-1)));
          }
          syncWorkflowControls();
          dialog.close();
        } catch (error) {
          message.textContent = error.message;
          message.hidden = false;
        } finally {
          view.disabled = Boolean(run);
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
$("#replayRun").onclick = async () => {
  if (run || workflowBusy || !archivedView?.canReplay) return;
  workflowBusy = true;
  syncWorkflowControls();
  status("Creating a replay…");
  let id;
  try {
    ({ id } = await send("/api/sessions/" + encodeURIComponent(boardSession) + "/replay", {}));
    rememberResume(id);
  } catch (error) {
    status(error.message);
  } finally {
    workflowBusy = false;
    syncWorkflowControls();
  }
  if (id) $("#play").click();
};
