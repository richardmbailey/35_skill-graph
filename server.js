import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, readdir, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { localReply, parseLocalReply, skillOutcomeSchema, stepJsonInstructions } from "./local-model.js";
import { installedSkills, localCodexFlags } from "./skill-catalog.js";
import { codexSkillMessages, readPrompts, writePrompt } from "./prompt-records.js";
import { apiBase, codexLocalProviders, isCodexProvider, isControlBlock, isHumanReview, isIfBlock, isPromptMessage, reviewResponseLimit, reviewResponseModes, usesSkillOutcome, validOutcomeLabel } from "./public/provider-config.js";
import { readTestOutcome, validAuditFolder } from "./audit-outcome.js";
import { listWorkflows, readWorkflow, saveWorkflow } from "./workflows.js";
import {
  createSession,
  listSessions,
  sessionDirectory,
  readRun,
  saveStep,
  downloadSession,
} from "./sessions.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const busy = new Set();
const schemaPath = path.join(root, "step-schema.json");
function invalid(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
function validate(flow, requirePrompt = true) {
  if (
    !flow ||
    !Array.isArray(flow.skills) ||
    (requirePrompt && !flow.skills.length) ||
    !Array.isArray(flow.edges) ||
    !Number.isInteger(flow.max) ||
    flow.max < 1 ||
    flow.max > 1000
  )
    throw invalid("Supply a first skill and a valid step limit.");
  if (requirePrompt && (typeof flow.goal !== "string" || !flow.goal.trim()))
    throw invalid("Supply an initial prompt.");
  const nodes = new Map();
  const codexRuntimes = new Set();
  for (const skill of flow.skills) {
    if (
      !skill ||
      typeof skill.id !== "string" ||
      !skill.id ||
      nodes.has(skill.id) ||
      typeof skill.name !== "string" ||
      typeof skill.prompt !== "string"
    )
      throw invalid("Invalid skill definition.");
    nodes.set(skill.id, skill);
    if (isControlBlock(skill)) {
      if (skill.skillPath !== undefined)
        throw invalid("A control block cannot invoke a skill.");
      if (isHumanReview(skill) && !Object.hasOwn(reviewResponseModes, skill.responseMode ?? "optional"))
        throw invalid("Choose whether a written review response is optional, required or off.");
      if (isIfBlock(skill) && ![undefined, "audit", "skill"].includes(skill.outcomeSource))
        throw invalid("Choose a test audit or a skill outcome for the If block.");
      if (isIfBlock(skill) && !usesSkillOutcome(skill)) {
        if (!validAuditFolder(skill.auditFolder))
          throw invalid("Set an audit state folder relative to the run workspace.");
        if (skill.retryLimit !== undefined &&
            (!Number.isInteger(skill.retryLimit) || skill.retryLimit < 0 || skill.retryLimit > 1000))
          throw invalid("Set the If retry limit to a whole number from 0 to 1000 or leave it blank.");
      }
      continue;
    }
    if (skill.skillPath === undefined
      ? typeof skill.system !== "string"
      : typeof skill.skillPath !== "string" || !skill.skillPath)
      throw invalid("Invalid skill definition.");
    if (skill.skillPath && !isCodexProvider(skill.provider))
      throw invalid("Installed skills require Codex.");
    if (skill.provider === "local") {
      apiBase(skill.localAddress);
    } else if (skill.provider === "codex-local") {
      if (!Object.hasOwn(codexLocalProviders, skill.codexLocalProvider))
        throw invalid("Choose Ollama or LM Studio for Codex + local model.");
      if (typeof skill.codexLocalModel !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(skill.codexLocalModel))
        throw invalid("Enter an installed local model ID for Codex.");
      codexRuntimes.add(skill.codexLocalProvider);
    } else if (skill.provider === "codex" && (!skill.model || /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(skill.model))) {
      codexRuntimes.add("codex");
    } else {
      throw invalid("Invalid model provider or Codex model ID.");
    }
  }
  if (requirePrompt && codexRuntimes.size > 1)
    throw invalid("Select one Codex runtime for all Codex steps in a run.");
  if (
    ((requirePrompt || flow.entry != null) && !nodes.has(flow.entry)) ||
    flow.edges.some(
      (edge) =>
        !Array.isArray(edge) ||
        !nodes.has(edge[0]) ||
        !nodes.has(edge[1]) ||
        typeof edge[2] !== "string",
    )
  )
    throw invalid("A route or entry points to a missing block.");
  const messageRoutes = new Set();
  const ifRoutes = new Map();
  const reviewRoutes = new Map();
  for (const [source, destination, outcome] of flow.edges) {
    const node = nodes.get(source);
    if (isHumanReview(node)) {
      const choices = reviewRoutes.get(source) ?? new Map();
      const label = (outcome.trim() || nodes.get(destination).name.trim()).toLowerCase();
      if (!label || label.length > 100 || choices.has(destination) || [...choices.values()].includes(label))
        throw invalid("Give each Human review option a unique label of up to 100 characters and a different destination.");
      choices.set(destination, label);
      reviewRoutes.set(source, choices);
    }
    if (isIfBlock(node)) {
      const outcomes = ifRoutes.get(source) ?? new Set();
      if (usesSkillOutcome(node)) {
        if (!requirePrompt && outcome === "") continue;
        if (!validOutcomeLabel(outcome) || outcomes.has(outcome))
          throw invalid("Use a unique outcome for each If route. Start with a lowercase letter and use letters, numbers, underscores or hyphens.");
      } else if (!["pass", "fail"].includes(outcome) || outcomes.has(outcome)) {
        throw invalid("An If block supports one Pass route and one Fail route.");
      }
      outcomes.add(outcome);
      ifRoutes.set(source, outcomes);
    }
    if (!isPromptMessage(node)) continue;
    if (messageRoutes.has(source))
      throw invalid("A Prompt message can have only one outgoing route.");
    messageRoutes.add(source);
  }
  if (requirePrompt && flow.skills.some((skill) => usesSkillOutcome(skill) && (ifRoutes.get(skill.id)?.size ?? 0) < 2))
    throw invalid("Connect at least two outcome routes to each If block that uses skill outcomes.");
}
async function codexStep(dir, thread, skill, prompt, signal, { useTools = false, schemaInPrompt = false, outputSchema } = {}) {
  const local = skill.provider === "codex-local";
  const model = local ? skill.codexLocalModel : skill.model;
  const scratch = await mkdtemp(path.join(tmpdir(), "skill-arcade-"));
  const output = path.join(scratch, "reply.json");
  try {
    let turnSchema = schemaPath;
    if (outputSchema && !schemaInPrompt) {
      turnSchema = path.join(scratch, "schema.json");
      await writeFile(turnSchema, JSON.stringify(outputSchema));
    }
    const args = [
      "exec",
      ...(local ? ["--oss", "--local-provider", skill.codexLocalProvider, ...localCodexFlags] : []),
      "--sandbox",
      useTools ? "workspace-write" : "read-only",
      ...(thread ? ["resume"] : []),
      "--json",
      "--skip-git-repo-check",
      "-c",
      'approval_policy="never"',
      "-c",
      `features.shell_tool=${useTools}`,
      ...(useTools ? [
        "-c", "sandbox_workspace_write.network_access=false",
        "-c", "sandbox_workspace_write.writable_roots=[]",
      ] : []),
      ...(schemaInPrompt ? [] : ["--output-schema", turnSchema]),
      "--output-last-message",
      output,
      ...(model ? ["-m", model] : []),
      ...(thread ? [thread] : []),
      "-",
    ];
    const child = spawn(process.env.CODEX_BIN || "codex", args, {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      signal,
    });
    let events = "",
      error = "",
      failure = "";
    await new Promise((resolve, reject) => {
      const timeoutMinutes = useTools ? 15 : 5;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMinutes * 60000);
      child.stdout.on("data", (chunk) => {
        events += chunk;
        let i;
        while ((i = events.indexOf("\n")) >= 0) {
          const line = events.slice(0, i);
          events = events.slice(i + 1);
          try {
            const event = JSON.parse(line);
            if (event.type === "thread.started") thread = event.thread_id;
            if (event.type === "turn.failed") failure = event.error?.message ?? "";
          } catch {}
        }
      });
      child.stderr.on("data", (d) => (error = (error + d).slice(-4000)));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else if (timedOut) reject(Error(`Codex exceeded the ${timeoutMinutes}-minute limit for this step.`));
        else {
          const context = local && failure.match(/request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i);
          reject(
            Error(
              context
                ? `Codex sent ${context[1]} tokens, but the local model has a ${context[2]}-token context window.`
                : local
                ? `Codex could not complete the step with ${codexLocalProviders[skill.codexLocalProvider]} model “${model}”. Check that the server is running and the model is installed.`
                : /not logged in|run [`']?codex login|\b401\b|invalid access token/i.test(error)
                ? "Codex needs a fresh sign-in. Run codex login."
                : "Codex could not complete this skill. Check the CLI connection and model settings.",
            ),
          );
        }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(prompt);
    });
    if (!thread) throw Error("Codex did not return a session ID.");
    const content = await readFile(output, "utf8");
    return { thread, reply: schemaInPrompt ? parseLocalReply(content) : JSON.parse(content) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
async function artifactContext(dir, steps) {
  const latest = new Map();
  for (const step of steps) {
    for (const file of step.files) latest.set(file, step);
  }
  return Promise.all([...latest].map(async ([file, step]) => {
    const folder = "step-" + String(step.number).padStart(5, "0");
    const content = step.textFiles.includes(file)
      ? await readFile(path.join(dir, folder, "files", file), "utf8")
      : undefined;
    return { path: file, content };
  }));
}

function downstreamOutcomes(routes, nodes, edges) {
  const outcomes = new Set();
  for (const { id } of routes) {
    let target = id;
    const seen = new Set();
    while (isPromptMessage(nodes.get(target)) && !seen.has(target)) {
      seen.add(target);
      target = edges.find(([from]) => from === target)?.[1];
    }
    if (usesSkillOutcome(nodes.get(target))) {
      for (const [from, , outcome] of edges) {
        if (from === target) outcomes.add(outcome);
      }
    }
  }
  return [...outcomes];
}

async function step(dir, expected, signal, review) {
  const { flow, history } = await readRun(dir);
  if (expected !== history.length)
    throw invalid("The run has already advanced.", 409);
  const last = history.at(-1);
  const cursor = last ? last.next : flow.entry;
  if (!cursor) throw invalid("The run is finished.", 409);
  const nodes = new Map(flow.skills.map((node) => [node.id, node]));
  const skill = nodes.get(cursor);
  let thread = last?.thread ?? null;
  const workspace = path.join(dir, "workspace");
  const number = history.length + 1;
  const routes = flow.edges
    .filter(([from]) => from === cursor)
    .map(([, id, when]) => ({ id, name: nodes.get(id).name, when }));
  function finish(reply, next, decision = {}) {
    signal.throwIfAborted();
    const limited = Boolean(next && number >= flow.max);
    return saveStep(dir, {
      number,
      skill: cursor,
      name: skill.name,
      message: reply.message,
      next: limited ? null : next,
      limited,
      thread,
      ...decision,
    }, reply);
  }
  if (isHumanReview(skill)) {
    const options = routes.map(({ id, name, when }) => ({ id, label: when.trim() || name.trim() }));
    const responseMode = skill.responseMode ?? "optional";
    if (review === undefined) {
      const source = last ? {
        name: last.name, message: last.message, files: last.files,
        ...(last.outcome && { outcome: last.outcome }),
      } : { name: "Initial prompt", message: flow.goal, files: [] };
      return { awaitingReview: { name: skill.name, prompt: skill.prompt, responseMode, source, options } };
    }
    if (!review || typeof review !== "object" || Array.isArray(review))
      throw invalid("Supply a decision for the pending human review.");
    const response = review.response ?? "";
    if (typeof response !== "string" || response.length > reviewResponseLimit)
      throw invalid(`Review responses can contain up to ${reviewResponseLimit} characters.`);
    if (responseMode === "required" && !response.trim()) throw invalid("Enter a written review response.");
    if (responseMode === "none" && response) throw invalid("This human review only accepts a route decision.");
    const destination = review.route ?? (options.length === 1 ? options[0].id : null);
    const chosen = options.find(({ id }) => id === destination);
    if ((options.length > 0 && !chosen) || (options.length === 0 && destination !== null))
      throw invalid("Choose an available human review option.");
    const route = routes.find(({ id }) => id === destination);
    const message = [
      chosen ? `Decision · ${chosen.label} → ${route.name}` : "Review completed",
      ...(response ? ["Written response\n" + response] : []),
    ].join("\n\n");
    return finish({ message, files: [] }, destination, { humanReview: { route: destination, response } });
  }
  if (review !== undefined) throw invalid("The current step is not waiting for human review.");
  if (isPromptMessage(skill)) {
    if (routes.length !== 1)
      throw invalid(`Connect “${skill.name}” to its next block.`);
    const incoming = last?.message ?? flow.goal;
    const message = skill.prompt ? incoming + "\n\n" + skill.prompt : incoming;
    return finish({ message, files: [] }, routes[0].id);
  }
  if (usesSkillOutcome(skill)) {
    const producer = history.findLast((step) => !isPromptMessage(nodes.get(step.skill)));
    if (!producer || isControlBlock(nodes.get(producer.skill)) || !producer.outcome)
      throw invalid(`“${skill.name}” has no structured outcome from its preceding skill.`, 409);
    const route = routes.find(({ when }) => when === producer.outcome);
    if (!route)
      throw invalid(`“${skill.name}” has no route for outcome “${producer.outcome}” from “${producer.name}”.`, 409);
    const outcomeDecision = `${producer.name} (step ${producer.number}) reported ${producer.outcome} → ${route.name}`;
    const message = [
      "Condition · skill outcome",
      `Source · ${producer.name} · step ${producer.number}`,
      `Observed · ${producer.outcome}`,
      `Reason · ${producer.message}`,
      `${route.when} → ${route.name}`,
    ].join("\n");
    return finish({ message, files: [] }, route.id, { outcomeDecision });
  }
  if (isIfBlock(skill)) {
    if (routes.length !== 2) throw invalid(`Connect both Pass and Fail routes for “${skill.name}”.`, 409);
    const outcome = await readTestOutcome(workspace, skill.auditFolder, signal);
    const route = routes.find((route) => route.when === outcome.route);
    const lines = [
      "Condition · verified local test outcome",
      `Evidence · ${skill.auditFolder}/state.json · round ${outcome.round}`,
      `Observed · ${outcome.state}`,
      ...outcome.checks.map(({ id, outcome, exit_code }) =>
        `${id} · ${outcome}${exit_code == null ? "" : ` (exit ${exit_code})`}`),
      ...(outcome.review ? [`Audit review · ${outcome.review}`] : []),
    ];
    const decision = { auditDecision: { round: outcome.round, outcome: outcome.route } };
    if (skill.retryLimit !== undefined) {
      const previous = history.filter((prior) => prior.skill === cursor && prior.auditDecision);
      const latest = previous.at(-1);
      if (latest && outcome.round <= latest.auditDecision.round)
        throw invalid(`Test must record a new audit round in ${skill.auditFolder} after a repair. Latest recorded round is ${outcome.round}.`, 409);
      if (outcome.route === "fail") {
        const used = previous.filter((prior) => prior.auditDecision.outcome === "fail" && prior.next).length;
        const stopReason = used >= skill.retryLimit ? "Retry limit reached" :
          outcome.state === "exhausted" ? "Audit round limit reached" : null;
        if (stopReason) {
          lines.push(`${stopReason} · ${used} of ${skill.retryLimit} repair attempts used. Workflow stopped after Fail.`);
          return finish({ message: lines.join("\n"), files: [] }, null, { ...decision, stopReason });
        }
        lines.push(`Repair attempt ${used + 1} of ${skill.retryLimit}`);
      }
    }
    lines.push(`${outcome.route === "pass" ? "Pass" : "Fail"} → ${route.name}`);
    return finish({ message: lines.join("\n"), files: [] }, route.id, decision);
  }
  let nativeSkill;
  const codexInput = (content) => ({
    provider: skill.provider,
    ...(skill.provider === "codex-local" && { codexLocalProvider: skill.codexLocalProvider, codexLocalModel: skill.codexLocalModel }),
    messages: [{ role: "user", content }],
  });
  if (isCodexProvider(skill.provider)) {
    await mkdir(workspace, { recursive: true });
    if (skill.skillPath) {
      nativeSkill = (await installedSkills(workspace, skill.provider === "codex-local")).find((s) => s.path === skill.skillPath);
      if (!nativeSkill) throw invalid(`Installed skill “${skill.name}” is no longer available.`);
    }
    if (!thread) {
      const initial = path.join(dir, "initial-thread.txt");
      try {
        thread = await readFile(initial, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        const opening = [
          flow.goal,
          "This is the initial prompt for a Skill-graph workflow. Keep it in context and acknowledge it briefly. Start the work when the next turn invokes the first skill. Return an empty files array and an empty nextSkill. Do not use tools.",
        ].join("\n\n");
        await writePrompt(dir, 0, codexInput(opening));
        ({ thread } = await codexStep(workspace, null, skill, opening, signal));
        await writeFile(initial, thread);
      }
    }
  }
  const local = skill.provider === "local";
  const fromMessage = (prior) => isPromptMessage(nodes.get(prior.skill));
  const fromControl = (prior) => isControlBlock(nodes.get(prior.skill));
  const handoff = last && fromMessage(last) ? last.message : null;
  const producer = handoff ? history.findLast((prior) => !fromMessage(prior)) : null;
  const outcomes = downstreamOutcomes(routes, nodes, flow.edges);
  const outputSchema = outcomes.length ? skillOutcomeSchema(outcomes) : undefined;
  const sections = [
    nativeSkill
      ? `Use [$${nativeSkill.name}](${nativeSkill.path}). Resolve supporting files relative to the skill folder.`
      : "Do not use tools.\n\nSkill instructions:\n" + skill.system,
    ...(skill.prompt ? ["Step directions: " + skill.prompt] : []),
    "Return the result in message and the full contents of new or changed deliverables in files, with relative paths.",
    routes.length > 1
      ? "Choose one allowed destination ID for nextSkill.\nAllowed routes: " + JSON.stringify(routes)
      : "Leave nextSkill empty.",
    ...(outputSchema ? ["Return an outcome for the If block using one of these exact values: " + JSON.stringify(outcomes) +
      ". Give the evidence for your choice in message."] : []),
  ];
  if (local) sections.push(
    ...(!handoff || producer ? ["Initial prompt: " + flow.goal] : []),
    "Workflow node: " + skill.name,
    "Creative approach (0 precise to 100 imaginative): " + skill.creativity,
  );
  // Carry over results from skills that ran outside the Codex thread.
  const unseen = local ? history : history.slice(history.findLastIndex((prior) =>
    !fromControl(prior) && isCodexProvider(nodes.get(prior.skill).provider),
  ) + 1);
  const priorResults = unseen.filter((prior) => !fromControl(prior) && prior !== producer);
  if (priorResults.length) {
    const results = JSON.stringify(priorResults.map((prior) => ({ skill: prior.name, result: prior.message })));
    sections.push((local ? "Prior steps: " : "Handoff from local model steps: ") + results);
  }
  for (const prior of unseen) {
    if (prior !== producer && isHumanReview(nodes.get(prior.skill))) sections.push("Human review:\n" + prior.message);
  }
  if (!nativeSkill && unseen.some((prior) => prior.files.length)) {
    sections.push((local ? "Latest session files: " : "Files from the local model handoff: ") +
      JSON.stringify(await artifactContext(dir, unseen)));
  }
  if (nativeSkill && history.some((prior) => prior.files.length)) {
    sections.push(`Previously returned files are available on disk under ${path.join(dir, "step-*", "files")}. Read them if needed, using the latest step for each path.`);
  }
  // Ollama's JSON grammar can prevent it from emitting tool calls.
  const schemaInPrompt = Boolean(nativeSkill && skill.provider === "codex-local" && skill.codexLocalProvider === "ollama");
  if (schemaInPrompt) sections.push(stepJsonInstructions(outputSchema));
  if (last?.outcomeDecision) sections.push("Skill outcome route decision:\n" + last.outcomeDecision);
  else if (last && isIfBlock(nodes.get(last.skill))) sections.push("Test route decision:\n" + last.message);
  if (handoff) sections.push("Incoming text with the appended prompt:\n" + handoff);
  const prompt = sections.join("\n\n");
  let reply;
  if (local)
    reply = await localReply(skill, prompt, signal, outputSchema, (messages) =>
      writePrompt(dir, number, { provider: "local", messages }),
    );
  else {
    const record = codexInput(prompt);
    if (nativeSkill) record.skillFile = { path: nativeSkill.path, content: await readFile(nativeSkill.path, "utf8") };
    const attempt = await writePrompt(dir, number, record);
    try {
      ({ reply, thread } = await codexStep(workspace, thread, skill, prompt, signal, {
        useTools: Boolean(nativeSkill),
        schemaInPrompt,
        outputSchema,
      }));
    } finally {
      if (nativeSkill) {
        const skills = await codexSkillMessages(workspace, thread, prompt, skill.provider === "codex-local").catch(() => []);
        if (skills.length) {
          record.invokedSkills = skills;
          if (skills.some((text) => text.includes("\n<path>" + nativeSkill.path + "</path>\n")))
            delete record.skillFile;
          await writePrompt(dir, number, record, attempt);
        }
      }
    }
  }
  signal.throwIfAborted();
  if (
    typeof reply?.message !== "string" ||
    !reply.message.trim() ||
    !Array.isArray(reply.files) ||
    (schemaInPrompt && typeof reply.nextSkill !== "string")
  )
    throw Error("The skill returned an incomplete result.");
  let next = null;
  if (routes.length === 1) next = routes[0].id;
  if (routes.length > 1) {
    if (!routes.some((r) => r.id === reply.nextSkill))
      throw Error("The skill did not select a valid outgoing route.");
    next = reply.nextSkill;
  }
  const outcome = outputSchema && validOutcomeLabel(reply.outcome) ? reply.outcome : undefined;
  return finish(reply, next, outcome ? { outcome } : {});
}
const server = http.createServer(async (req, res) => {
  const json = (code, data) => {
    res.writeHead(code, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(data));
  };
  try {
    const url = new URL(req.url, "http://localhost");
    const p = url.pathname;
    if (req.method === "GET" && p === "/api/skills") {
      const definitions = Object.create(null);
      for (const entry of await readdir(path.join(root, "skills"), {
        withFileTypes: true,
      })) {
        if (!entry.isDirectory()) continue;
        const slug = entry.name;
        let md;
        try {
          md = await readFile(
            path.join(root, "skills", slug, "SKILL.md"),
            "utf8",
          );
        } catch (error) {
          if (error.code === "ENOENT") continue;
          throw error;
        }
        definitions[slug] = md
          .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
          .trim();
      }
      return json(200, definitions);
    }
    if (req.method === "GET" && p === "/api/installed-skills")
      return json(200, await installedSkills(root));
    if (req.method === "GET" && p === "/api/installed-skills/source") {
      const skillPath = url.searchParams.get("path");
      if (!skillPath) throw invalid("Choose an installed skill to inspect.");
      const skill = (await installedSkills(root)).find(({ path }) => path === skillPath);
      if (!skill) throw invalid("This skill is no longer available in the installed skill library.", 404);
      return json(200, { text: await readFile(skill.path, "utf8") });
    }
    if (req.method === "GET" && p === "/api/workflows")
      return json(200, { workflows: await listWorkflows() });
    if (req.method === "GET" && p.startsWith("/api/workflows/"))
      return json(200, await readWorkflow(p.slice("/api/workflows/".length)));
    if (req.method === "GET" && p === "/api/sessions")
      return json(200, { sessions: await listSessions() });
    const promptRoute = p.match(/^\/api\/sessions\/([^/]+)\/prompts\/(\d{1,4})$/);
    if (req.method === "GET" && promptRoute) {
      const dir = await sessionDirectory(promptRoute[1]);
      return json(200, { prompts: await readPrompts(dir, Number(promptRoute[2])) });
    }
    if (
      req.method === "GET" &&
      p.startsWith("/api/sessions/") &&
      p.endsWith(".zip")
    )
      return await downloadSession(p.slice(14, -4), res);
    if (req.method === "GET" && p.startsWith("/api/sessions/")) {
      const { flow, history } = await readRun(await sessionDirectory(p.slice(14)));
      return json(200, { flow, history });
    }
    const updatingWorkflow = req.method === "PUT" && p.startsWith("/api/workflows/");
    if (updatingWorkflow || (req.method === "POST" && ["/api/sessions", "/api/step", "/api/workflows"].includes(p))) {
      if (
        !req.headers["content-type"]?.startsWith("application/json") ||
        (req.headers.origin &&
          ![req.headers.host, req.headers["x-forwarded-host"]].includes(
            new URL(req.headers.origin).host,
          ))
      )
        throw invalid("Use the flow studio to run skills.", 403);
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) throw invalid("Workflow too large.", 413);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (p === "/api/workflows" || updatingWorkflow) {
        const name = typeof body?.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 100) throw invalid("Enter a workflow name of 1–100 characters.");
        const flow = body.flow;
        validate(flow, false);
        const { skills, edges, entry, max, initialPrompt, providerDefaults } = flow;
        const definition = { skills, edges, entry, max, initialPrompt, providerDefaults };
        const id = updatingWorkflow ? p.slice("/api/workflows/".length) : undefined;
        if (updatingWorkflow && (!id || !Number.isInteger(body.revision) || body.revision < 1))
          throw invalid("Supply the saved workflow and its current revision.");
        return json(updatingWorkflow ? 200 : 201, await saveWorkflow(name, definition, id, body.revision));
      }
      if (p === "/api/sessions") {
        validate(body);
        const linked = body.skills.filter((skill) => skill.skillPath);
        if (linked.length) {
          const paths = new Set((await installedSkills(root, linked[0].provider === "codex-local")).map((skill) => skill.path));
          for (const skill of linked) {
            if (!paths.has(skill.skillPath))
              throw invalid(`Installed skill “${skill.name}” is unavailable with the selected Codex runtime.`);
            delete skill.system;
          }
        }
        return json(201, { id: await createSession(body) });
      }
      const dir = await sessionDirectory(body.session);
      if (busy.has(dir)) throw invalid("A skill is already running.", 409);
      const controller = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });
      busy.add(dir);
      try {
        return json(200, await step(dir, body.expectedStep, controller.signal, body.review));
      } finally {
        busy.delete(dir);
      }
    }
    if (req.method !== "GET") throw invalid("Unsupported method.", 405);
    const base = p.startsWith("/three/")
      ? path.join(root, "node_modules/three/build")
      : path.join(root, "public");
    const file = path.resolve(
      base,
      "." +
        (p.startsWith("/three/") ? p.slice(6) : p === "/" ? "/index.html" : p),
    );
    if (!file.startsWith(base + "/")) throw invalid("Unknown file.", 404);
    const data = await readFile(file);
    res.writeHead(200, {
      "Content-Type":
        { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[
          path.extname(file)
        ] || "application/octet-stream",
    });
    res.end(data);
  } catch (error) {
    if (!res.destroyed)
      json(error.status || (error.code === "ENOENT" ? 404 : 500), {
        error: error.message,
      });
  }
});
server.listen(
  Number(process.env.PORT || 3001),
  process.env.HOST || "127.0.0.1",
  () => console.log("Skill-graph listening on " + server.address().port),
);
