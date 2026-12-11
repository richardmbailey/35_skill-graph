import { visitCounts, visitLimitProblem } from "./public/workflow-routes.js";
import { downstreamOutcomeRoutes, readConnections } from "./run-connections.js";
import { incomingHandoff, previousRechecks, recheckDirections, routeRechecks, shareableFile } from "./handoffs.js";
import { missingOutcomeProducer, reachableFrom, reviewGraph, reviewWorkflow, workflowReviewSchema } from "./workflow-review.js";
import { validArtifactPath, validOutputRequirements, missingOutputs } from "./public/output-requirements.js";
import http from "node:http";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { open, readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { guardedRouteSchema, localReply, parseLocalReply, skillOutcomeSchema, stepJsonInstructions } from "./local-model.js";
import { validBoards } from "./public/message-board.js";
import { archivedCanvasBoards, boardContexts, liveBoardPosts } from "./message-boards.js";
import { runResearchTrials } from "./parallel-trials.js";
import { checkBrowser, workspaceSandboxConfig } from "./browser-preflight.js";
import { isolatedManifest, runIsolatedTests } from "./isolated-tests.js";
import { codexRequest, localCodexFlags } from "./skill-catalog.js";
import { codexSkillMessages, readPrompts, writePrompt } from "./prompt-records.js";
import { apiBase, providerProblem, codexLocalProviders, isCodexProvider, isControlBlock, isHumanReview, isIfBlock, isPromptMessage, reasoningEfforts, reviewResponseLimit, reviewResponseModes, rewriteRoute, usesSkillOutcome, usesSkillTools, usesTestAudit, validModelId, validOutcomeLabel } from "./public/provider-config.js";
import { readTestOutcome, validAuditFolder } from "./audit-outcome.js";
import { registerWorker, withSessionLock } from "./session-lock.js";
import { librarySettings, updateLibrarySettings, refreshLibrary, createLibrarySkill, withLibraryLock, hiddenWorkflowItems } from "./skill-library.js";
import { resolveRunSources } from "./skill-dependencies.js";
import { capturedSkill, captureLegacySkills } from "./skill-snapshots.js";
import { normalizeDefinition, libraryDefinitions, librarySkillPath, isUnresolvedLegacySkillId } from "./skill-definitions.js";
import { listWorkflows, readWorkflow, saveWorkflow } from "./workflows.js";
import {
  createSession,
  listSessions,
  sessionDirectory,
  readRun,
  readRunDiagnostics,
  recordRunFailure,
  saveStep,
  downloadSession,
} from "./sessions.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const {version} = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const instanceId = createHash("sha256").update(root).digest("hex");
const schemaPath = path.join(root, "step-schema.json");
// Reporting menu visibility is optional, including when replaying an archived run offline.
async function runVisibility(flow, boards) {
  try {
    return await hiddenWorkflowItems(flow, boards);
  } catch (error) {
    console.warn("Could not read library visibility:", error.message);
    return null;
  }
}
function invalid(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
function runError(category, message) {
  return Object.assign(new Error(message), { category });
}
function errorCategory(error) {
  return error.category ?? (error.name === "TimeoutError" ? "timeout" : error.status < 500 ? "workflow" : "step");
}
function codexFailure(skill, failure, stderr) {
  const local = skill.provider === "codex-local";
  const context = local && failure.match(/request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i);
  if (context)
    return runError("context_limit", `Codex sent ${context[1]} tokens, but the local model has a ${context[2]}-token context window.`);
  const diagnostic = failure + "\n" + stderr;
  if (/violat(?:e|es|ing) (?:our )?usage policy|flagged[^\n]*policy/i.test(diagnostic))
    return runError("policy", "Codex rejected the request with a policy flag. Review the prompt and earlier results before resuming.");
  if (/invalid[ _-]prompt/i.test(diagnostic))
    return runError("prompt", "Codex rejected the prompt. Review the recorded prompt before resuming.");
  if (/not logged in|run [`']?codex login|\b401\b|invalid access token/i.test(diagnostic))
    return runError("sign_in", "Codex needs a fresh sign-in. Run codex login.");
  if (local)
    return runError("local_runtime", `Codex could not complete the step with ${codexLocalProviders[skill.codexLocalProvider]} model “${skill.codexLocalModel}”. Check that the server is running and the model is installed.`);
  return runError("codex", "Codex exited before returning a step result. Check the CLI connection and model settings.");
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
  if (flow.runOptions !== undefined &&
      (!flow.runOptions || typeof flow.runOptions !== "object" || Array.isArray(flow.runOptions) ||
        Object.values(flow.runOptions).some((value) => typeof value !== "boolean")))
    throw invalid("Invalid workflow run options.");
  if (!validBoards(flow.boards, flow.skills)) throw invalid("Invalid message board or skill connection.");
  if (flow.providerDefaults?.codexModel && !validModelId(flow.providerDefaults.codexModel))
    throw invalid("Enter a valid default Codex model ID.");
  if (flow.providerDefaults?.reasoningEffort && !reasoningEfforts.includes(flow.providerDefaults.reasoningEffort))
    throw invalid("Choose a supported Codex reasoning effort.");
  const problem = providerProblem(flow);
  if (problem) throw invalid(problem);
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
    if (skill.requiredFiles !== undefined && (isControlBlock(skill) || !validOutputRequirements(skill.requiredFiles)))
      throw invalid("Declare required files as relative artifact paths with optional outcome labels.");
    if (skill.requireBoardPost !== undefined && (isControlBlock(skill) || typeof skill.requireBoardPost !== "boolean"))
      throw invalid("Use a boolean for the required board post setting.");
    if (skill.isolatedTests !== undefined && (typeof skill.isolatedTests !== "boolean" || isControlBlock(skill)))
      throw invalid("Enable isolated tests on a skill, using a boolean setting.");
    if (skill.usesTools !== undefined && (typeof skill.usesTools !== "boolean" || isControlBlock(skill)))
      throw invalid("Choose a valid tool access setting for the skill.");
    if (skill.readWorkspace !== undefined && (typeof skill.readWorkspace !== "boolean" || isControlBlock(skill) ||
        (skill.readWorkspace && (!isCodexProvider(skill.provider) || usesSkillTools(skill)))))
      throw invalid("Enable read-only workspace access on a bundled or custom Codex skill.");
    if (skill.independentReview !== undefined && (typeof skill.independentReview !== "boolean" ||
        (skill.independentReview && (isControlBlock(skill) || usesSkillTools(skill) || !isCodexProvider(skill.provider)))))
      throw invalid("Independent review requires a bundled or custom Codex skill.");
    if (skill.parallelTrials !== undefined) {
      const packageId = skill.librarySkill ?? (typeof skill.skillPath === "string" && path.basename(path.dirname(skill.skillPath)));
      if (typeof skill.parallelTrials !== "boolean" || (skill.parallelTrials &&
          (!usesSkillTools(skill) || (packageId !== "conduct-research" && !isUnresolvedLegacySkillId(packageId)))))
        throw invalid("Parallel investigations require the conduct-research library skill with tool access.");
    }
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
      ? (typeof skill.librarySkill !== "string" && typeof skill.system !== "string")
      : typeof skill.skillPath !== "string" || !skill.skillPath)
      throw invalid("Invalid skill definition.");
    if (usesSkillTools(skill) && !isCodexProvider(skill.provider))
      throw invalid("Skills with tool access require a Codex provider.");
    if (skill.provider === "local") {
      apiBase(skill.localAddress);
    } else if (skill.provider === "codex-local") {
      if (!Object.hasOwn(codexLocalProviders, skill.codexLocalProvider))
        throw invalid("Choose Ollama or LM Studio for Codex + local model.");
      if (typeof skill.codexLocalModel !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(skill.codexLocalModel))
        throw invalid("Enter an installed local model ID for Codex.");
      codexRuntimes.add(skill.codexLocalProvider);
    } else if (skill.provider === "codex" && (!skill.model || validModelId(skill.model))) {
      if (skill.reasoningEffort && !reasoningEfforts.includes(skill.reasoningEffort))
        throw invalid("Choose a supported Codex reasoning effort.");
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
  for (const skill of flow.skills) {
    if (skill.auditTarget !== undefined && (isControlBlock(skill) || !usesTestAudit(nodes.get(skill.auditTarget))))
      throw invalid("Choose a test-audit If block for the skill’s audit evidence.");
  }
  for (const [source, destination, outcome, action] of flow.edges) {
    const node = nodes.get(source);
    if (action !== undefined && (action !== rewriteRoute || !isHumanReview(node) || node.responseMode === "none"))
      throw invalid("A rewrite route must start at Human review and accept written feedback.");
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
  const limitProblem = visitLimitProblem(flow, nodes, requirePrompt);
  if (limitProblem) throw invalid(limitProblem);
  if (requirePrompt) {
    const graph = reviewGraph(flow);
    for (const skill of flow.skills.filter(usesSkillOutcome)) {
      if (graph.reachable.has(skill.id) && missingOutcomeProducer(skill.id, graph))
        throw invalid(`“${skill.name}” needs a preceding skill to supply its outcome on every route.`);
    }
    for (const skill of flow.skills.filter(node => node.requiredFiles?.some(file => file.outcome))) {
      const routes = flow.edges.filter(([from]) => from === skill.id).map(([, id]) => ({ id }));
      const allowed = downstreamOutcomeRoutes(routes, nodes, flow.edges).map(branch => branch.outcome);
      if (skill.requiredFiles.some(file => file.outcome && !allowed.includes(file.outcome)))
        throw invalid("A required file on " + skill.name + " refers to an unavailable outcome.");
    }
  }
  if (requirePrompt && flow.skills.some((skill) => usesSkillOutcome(skill) && (ifRoutes.get(skill.id)?.size ?? 0) < 2))
    throw invalid("Connect at least two outcome routes to each If block that uses skill outcomes.");
}
async function runSkill(dir, flow, node) {
  const saved = await capturedSkill(dir, node.id);
  if (saved) return saved;
  // Pre-snapshot sessions keep their original history. Freeze the remaining turns on first resume.
  const normalized = await normalizeDefinition(flow, { preserveHistoricalBodies: true });
  await withLibraryLock(async () => captureLegacySkills(dir, normalized, await resolveRunSources(normalized, false)));
  return capturedSkill(dir, node.id);
}
async function codexStep(dir, thread, skill, prompt, signal, { sessionDir, workspaceAccess, schemaInPrompt = false, outputSchema, commandLog, freshContext = false } = {}) {
  const useTools = Boolean(workspaceAccess);
  const writable = workspaceAccess === "write";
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
      ...(freshContext ? ["--disable", "memories"] : []),
      ...(local ? ["--oss", "--local-provider", skill.codexLocalProvider, ...localCodexFlags] : []),
      "--sandbox",
      writable ? "workspace-write" : "read-only",
      ...(thread ? ["resume"] : []),
      "--json",
      "--skip-git-repo-check",
      "-c",
      'approval_policy="never"',
      "-c",
      "features.skip_host_skill_discovery=true",
      "-c",
      `features.shell_tool=${useTools}`,
      ...(writable ? workspaceSandboxConfig : []),
      ...(schemaInPrompt ? [] : ["--output-schema", turnSchema]),
      "--output-last-message",
      output,
      ...(model ? ["-m", model] : []),
      ...(!local && skill.reasoningEffort ? ["-c", `model_reasoning_effort="${skill.reasoningEffort}"`] : []),
      ...(thread ? [thread] : []),
      "-",
    ];
    signal.throwIfAborted();
    const grouped = process.platform !== "win32";
    const child = spawn(process.env.CODEX_BIN || "codex", args, {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      detached: grouped,
    });
    let unregister;
    let events = "",
      error = "",
      failure = "";
    await new Promise((resolve, reject) => {
      const timeoutMinutes = useTools ? 15 : 5;
      // An abort error can arrive while the child still owns the workspace.
      // Hold the session lock until stdio has closed and the child has exited.
      let timedOut = false, forceTimer, launchError;
      function terminate(how) {
        if (!child.pid) return;
        try {
          if (grouped) process.kill(-child.pid, how);
          else child.kill(how);
        } catch (error) {
          if (error.code !== "ESRCH") console.warn("Could not stop Codex:", error.message);
        }
      }
      const timer = setTimeout(() => {
        timedOut = true;
        terminate("SIGKILL");
      }, timeoutMinutes * 60000);
      const stop = () => {
        clearTimeout(timer);
        terminate("SIGTERM");
        forceTimer = setTimeout(() => terminate("SIGKILL"), 1500);
      };
      signal.addEventListener("abort", stop, {once:true});
      if (signal.aborted) stop();
      child.stdout.on("data", (chunk) => {
        events += chunk;
        let i;
        while ((i = events.indexOf("\n")) >= 0) {
          const line = events.slice(0, i);
          events = events.slice(i + 1);
          try {
            const event = JSON.parse(line);
            if (event.type === "thread.started") thread = event.thread_id;
            const item = event.item;
            if (commandLog && event.type === "item.completed" && item?.type === "command_execution") {
              if (commandLog.commands.length < 128) {
                const command = String(item.command ?? "");
                commandLog.commands.push({
                  command: command.length <= 8192 ? command : command.slice(0, 4096) + "\n[…]\n" + command.slice(-4096),
                  ...(command.length > 8192 && { shortened: true }),
                  exitCode: item.exit_code ?? null,
                  status: item.status ?? "unknown",
                });
              } else commandLog.omitted++;
            }
            if (event.type === "turn.failed" || event.type === "error")
              failure = event.error?.message ?? event.message ?? failure;
          } catch {}
        }
      });
      child.stderr.on("data", (d) => (error = (error + d).slice(-4000)));
      child.on("error", error => { launchError = error; });
      child.once("close", (code) => {
        signal.removeEventListener("abort", stop);
        clearTimeout(timer);
        clearTimeout(forceTimer);
        if (signal.aborted || timedOut) terminate("SIGKILL");
        if (signal.aborted) reject(signal.reason);
        else if (launchError) reject(runError("launcher", "Skill-graph could not start the Codex CLI. Check CODEX_BIN or the installed CLI."));
        else if (code === 0) resolve();
        else if (timedOut) reject(runError("timeout", `Codex exceeded the ${timeoutMinutes}-minute limit for this step.`));
        else reject(codexFailure(skill, failure, error));
      });
      child.stdin.on("error", () => {});
      try {
        unregister = registerWorker(sessionDir, child.pid);
        child.stdin.end(prompt);
      } catch (error) {
        launchError = error;
        terminate("SIGKILL");
      }
    }).finally(() => unregister?.());
    if (!thread) throw runError("output", "Codex did not return a session ID.");
    try {
      const content = await readFile(output, "utf8");
      return { thread, reply: schemaInPrompt ? parseLocalReply(content) : JSON.parse(content) };
    } catch {
      throw runError("output", "Codex did not return a readable step result.");
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
function latestArtifacts(dir, steps) {
  const latest = new Map();
  for (const step of steps) {
    const folder = "step-" + String(step.number).padStart(5, "0");
    // Board posts have their own participant-specific handoff.
    for (const file of step.files.filter(shareableFile)) latest.set(file, {
      path: file, step: step.number, digest: step.fileDigests?.[file], source: path.join(dir, folder, "files", file), text: step.textFiles.includes(file),
    });
  }
  return [...latest.values()];
}

// For a step without file tools, include bounded excerpts of the actual returned
// text. A partial input is labelled so a reviewer can report missing evidence.
async function handoffEvidence(files, includeText) {
  let remaining = 24 * 1024;
  const entries = [];
  for (const file of files) {
    let entry = file.path + " (step " + file.step + ")";
    if (!includeText(file)) entry += " → " + file.source;
    else if (!file.text || !remaining) entry += " [contents unavailable in this prompt]";
    else {
      const handle = await open(file.source, "r");
      try {
        const buffer = Buffer.alloc(Math.min(remaining, 8192));
        const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
        remaining -= bytesRead;
        const partial = (await handle.stat()).size > bytesRead;
        entry += (partial ? " [excerpt]" : "") + "\n" + new TextDecoder().decode(buffer.subarray(0, bytesRead), {stream: partial});
      } finally {
        await handle.close();
      }
    }
    entries.push(entry);
  }
  return entries.join("\n");
}

async function step(dir, expected, signal, review) {
  const { flow, history } = await readRun(dir, { checkReplay: false });
  if (expected !== history.length)
    throw invalid("The run has already advanced.", 409);
  const last = history.at(-1);
  const cursor = last ? last.next : flow.entry;
  if (!cursor) throw invalid("The run is finished.", 409);
  const nodes = new Map(flow.skills.map((node) => [node.id, node]));
  const skill = nodes.get(cursor);
  const counts = visitCounts(flow, history);
  if (counts.some(limit => limit.steps.includes(cursor) && limit.used >= limit.max))
    throw invalid("The workflow limit has been reached for " + skill.name + ".", 409);
  let thread = last?.thread ?? null;
  const workspace = path.join(dir, "workspace");
  const number = history.length + 1;
  const rewriteIndex = history.findLastIndex((prior) => prior.humanReview?.rewrite);
  const auditFolder = (gate) => rewriteIndex < 0 ? gate.auditFolder :
    `.skill-graph-audits/rewrite-${history[rewriteIndex].number}/if-${flow.skills.indexOf(gate) + 1}`;
  const manifest = await readConnections(dir, flow);
  const connection = manifest.nodes[cursor];
  const { routes, branches } = connection;
  const artifacts = latestArtifacts(dir, history);
  const byPath = new Map(artifacts.map(file => [file.path, file]));
  const input = incomingHandoff(nodes, history, skill, artifacts, previousRechecks(flow, nodes, history));
  const recheckNote = recheckDirections(input, nodes, history, skill.independentReview);
  async function finish(reply, next, decision = {}, archivedExecuteBits) {
    signal.throwIfAborted();
    const limited = Boolean(next && number >= flow.max);
    const record = {
      number,
      skill: cursor,
      name: skill.name,
      message: reply.message,
      time: new Date().toISOString(),
      next: limited ? null : next,
      limited,
      thread,
      ...decision,
    };
    const changed = [];
    const digests = new Map();
    for (const file of reply.files) {
      if (!file || !validArtifactPath(file.path) || typeof file.content !== "string" ||
          !["utf8", "base64"].includes(file.encoding)) throw runError("output", "Invalid returned artifact.");
      if (!shareableFile(file.path)) continue;
      const digest = createHash("sha256").update(Buffer.from(file.content, file.encoding)).digest("hex");
      digests.set(file.path, digest);
      const old = byPath.get(file.path);
      if (old && digest !== (old.digest ?? createHash("sha256").update(await readFile(old.source)).digest("hex")))
        changed.push(file.path);
    }
    record.fileDigests = Object.fromEntries(digests);
    record.handoff = routeRechecks(flow, nodes, history, record, next, input, changed);
    signal.throwIfAborted();
    return saveStep(dir, record, reply, archivedExecuteBits);
  }
  if (isHumanReview(skill)) {
    const options = routes.map(({ id, name, when, rewrite }) => ({
      id, label: when.trim() || name.trim(), ...(rewrite && { requiresFeedback: true }),
    }));
    const responseMode = skill.responseMode ?? "optional";
    if (review === undefined) {
      const source = last ? {
        name: last.name, message: last.message, files: last.files,
        ...(last.outcome && { outcome: last.outcome }),
      } : { name: "Initial prompt", message: flow.goal, files: [] };
      const summary = last?.auditDecision ? history.at(-2) : undefined;
      const auditSummary = summary && !isControlBlock(nodes.get(summary.skill))
        ? { name: summary.name, message: summary.message, files: summary.files }
        : undefined;
      return { awaitingReview: { name: skill.name, prompt: skill.prompt, responseMode, source, options, auditSummary } };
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
    if (route?.rewrite && !response.trim()) throw invalid("Enter feedback describing the requested rewrite.");
    const message = [
      chosen ? `Decision · ${chosen.label} → ${route.name}` : "Review completed",
      ...(response ? ["Written response\n" + response] : []),
      ...(route?.rewrite ? ["A fresh audit cycle starts with the revised build."] : []),
    ].join("\n\n");
    return finish({ message, files: [] }, destination, {
      humanReview: { route: destination, response, ...(route?.rewrite && { rewrite: true }) },
    });
  }
  if (review !== undefined && !usesSkillOutcome(skill)) throw invalid("The current step is not waiting for human review.");
  if (isPromptMessage(skill)) {
    if (routes.length !== 1)
      throw invalid(`Connect “${skill.name}” to its next block.`);
    const incoming = last?.message ?? flow.goal;
    const message = skill.prompt ? incoming + "\n\n" + skill.prompt : incoming;
    return finish({ message, files: [] }, routes[0].id);
  }
  if (usesSkillOutcome(skill)) {
    const producer = history.findLast((step) => !isPromptMessage(nodes.get(step.skill)));
    if (!producer || isControlBlock(nodes.get(producer.skill)))
      throw invalid(`“${skill.name}” has no preceding skill. Correct the workflow before starting a new run.`, 409);
    const route = routes.find(({ when }) => when === producer.outcome);
    if (!route) {
      const prompt = `Step ${producer.number} saved an unusable outcome for “${skill.name}”. Check the workspace before retrying. Earlier records will be kept, but repeating the step can change files again.`;
      if (review === undefined) return { awaitingReview: {
        name: "Recover a saved decision", prompt, responseMode: "none",
        source: { name: producer.name, message: producer.message, files: producer.files, outcome: producer.outcome },
        options: [{ id: producer.skill, label: "Retry " + producer.name }],
      } };
      if (review?.route !== producer.skill || review.response)
        throw invalid("Confirm the suggested retry to recover this decision.");
      return finish({ message: prompt + "\nRetry confirmed for " + producer.name, files: [] }, producer.skill,
        { outcomeRecovery: { step: producer.number, outcome: producer.outcome ?? null } });
    }
    if (review !== undefined) throw invalid("This decision does not need recovery.");
    const limit = counts.find(item => item.steps.includes(route.id) && item.used >= item.max);
    const destination = limit ? routes.find(item => item.id === limit.report) : route;
    if (!destination) throw invalid("The workflow limit has been reached and there is no reporting route.", 409);
    const reason = limit && `${limit.name} limit reached (${limit.used} of ${limit.max}). Skipped ${route.name} and selected ${destination.name}.`;
    const outcomeDecision = `${producer.name} (step ${producer.number}) reported ${producer.outcome} → ${destination.name}` +
      (reason ? "\n" + reason : "");
    const message = [
      "Condition · skill outcome",
      `Source · ${producer.name} · step ${producer.number}`,
      `Observed · ${producer.outcome}`,
      `Reason · ${producer.message}`,
      reason ?? `${route.when} → ${route.name}`,
    ].join("\n");
    return finish({ message, files: [] }, destination.id, { outcomeDecision,
      ...(limit && { visitLimit: { name: limit.name, used: limit.used, max: limit.max, requested: route.id, reason } }),
    });
  }
  if (isIfBlock(skill)) {
    if (routes.length !== 2) throw invalid(`Connect both Pass and Fail routes for “${skill.name}”.`, 409);
    const folder = auditFolder(skill);
    const outcome = await readTestOutcome(workspace, folder, signal);
    const route = routes.find((route) => route.when === outcome.route);
    const lines = [
      "Condition · verified local test outcome",
      `Evidence · ${folder}/state.json · round ${outcome.round}`,
      `Observed · ${outcome.state}`,
      ...outcome.checks.map(({ id, outcome, exit_code }) =>
        `${id} · ${outcome}${exit_code == null ? "" : ` (exit ${exit_code})`}`),
      ...(outcome.review ? [`Audit review · ${outcome.review}`] : []),
    ];
    const decision = { auditDecision: { round: outcome.round, outcome: outcome.route, folder } };
    const previous = history.slice(rewriteIndex + 1).filter(prior => prior.skill === cursor && prior.auditDecision);
    const latest = previous.at(-1);
    if (latest && outcome.round <= latest.auditDecision.round)
      throw invalid(`Test must record a new audit round in ${folder} after a repair. Latest recorded round is ${outcome.round}.`, 409);
    // A rewrite starts an independent audit. Only returns within this cycle
    // consume another repair attempt from the current audit.
    const returnsForRepair = () => reachableFrom(route.id,
      reviewGraph({ ...flow, edges: flow.edges.filter(edge => edge[3] !== rewriteRoute) }).outgoing).has(cursor);
    if (outcome.route === "fail" && returnsForRepair()) {
      const used = previous.filter(prior => prior.auditDecision.outcome === "fail" && prior.next).length;
      const capped = skill.retryLimit !== undefined;
      const stopReason = capped && used >= skill.retryLimit ? "Retry limit reached" :
        outcome.state === "exhausted" ? "Audit round limit reached" : null;
      const allowance = capped ? " of " + skill.retryLimit : "";
      if (stopReason) {
        lines.push(`${stopReason} · ${used}${allowance} repair attempts used. Workflow stopped after Fail.`);
        return finish({ message: lines.join("\n"), files: [] }, null, { ...decision, stopReason });
      }
      lines.push(`Repair attempt ${used + 1}${allowance}`);
    }
    lines.push(`${outcome.route === "pass" ? "Pass" : "Fail"} → ${route.name}`);
    return finish({ message: lines.join("\n"), files: [] }, route.id, decision);
  }
  const source = await runSkill(dir, flow, skill);
  const nativeSkill = usesSkillTools(skill);
  const packageInstructions = `Skill definition for this run (from ${source.path}):\n${source.content}`;
  const resources = [];
  for (const dependency of flow.skillDependencies ?? []) {
    if (!dependency.steps.includes(skill.id)) continue;
    const captured = await capturedSkill(dir, dependency.key);
    if (!captured) throw invalid("The archived dependency " + dependency.librarySkill + " is missing.", 409);
    resources.push(`Resolve references to ../${dependency.librarySkill}/ and invocations of ${dependency.librarySkill} using ${path.dirname(captured.path)}/. Supply this path when delegating work that uses the skill.`);
  }
  const resourceInstructions = [`Resolve this skill’s supporting files relative to ${path.dirname(source.path)}. Use this captured version throughout the turn. Use the listed captured packages for skill handoffs. If another skill package is required, identify the missing dependency.`, ...resources].join("\n");
  let trialBatch;
  const codexInput = (content) => ({
    provider: skill.provider,
    ...(skill.model && skill.provider === "codex" && { model: skill.model }),
    ...(skill.reasoningEffort && skill.provider === "codex" && { reasoningEffort: skill.reasoningEffort }),
    ...(skill.provider === "codex-local" && { codexLocalProvider: skill.codexLocalProvider, codexLocalModel: skill.codexLocalModel }),
    messages: [{ role: "user", content }],
  });
  if (isCodexProvider(skill.provider)) {
    await mkdir(workspace, { recursive: true });
    if (!thread) {
      const initial = path.join(dir, "initial-thread.txt");
      try {
        thread = await readFile(initial, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        const opening = [
          flow.goal,
          `Opening turn → ${connection.name} [${connection.id}]. Board access on this turn: none. Required reply: acknowledgement in message, files=[], nextSkill="".`,
          "This is the initial prompt for a Skill-graph workflow. Keep it in context and acknowledge it briefly. Start the work when the next turn invokes the first skill. Return an empty files array and an empty nextSkill. Do not use tools.",
        ].join("\n\n");
        await writePrompt(dir, 0, codexInput(opening));
        ({ thread } = await codexStep(workspace, null, skill, opening, signal, {sessionDir:dir}));
        await writeFile(initial, thread);
      }
    }
  }
  const local = skill.provider === "local";
  const fromMessage = (prior) => isPromptMessage(nodes.get(prior.skill));
  const fromControl = (prior) => isControlBlock(nodes.get(prior.skill));
  const handoff = last && fromMessage(last) ? last.message : null;
  const producer = handoff ? history.findLast((prior) => !fromMessage(prior)) : null;
  const outcomes = [...new Set(branches.map(branch => branch.outcome))];
  const guarded = connection.requiredFields.includes("blocker");
  const previousIndex = guarded ? history.findLastIndex((prior) => prior.skill === cursor) : -1;
  const previous = previousIndex < 0 ? undefined : history[previousIndex];
  const lastBlocker = previous?.blocker && !history.slice(previousIndex + 1).some((prior) => prior.humanReview)
    ? previous : undefined;
  const outcomeSchema = outcomes.length ? skillOutcomeSchema(outcomes) : undefined;
  const outputSchema = guarded ? guardedRouteSchema(outcomeSchema) : outcomeSchema;
  const toolInstructions = skill.readWorkspace || skill.independentReview ? "Use read-only tools to inspect the files in this run’s workspace." : "Do not use tools.";
  const connected = connection.boards ?? [];
  const boards = await boardContexts(dir, history, connection.boards, cursor);
  const nodeLabel = node => node.name + " [" + node.id + "]";
  const boardMembers = connected.map(board => nodeLabel(board) + ": " + board.members.map(nodeLabel).join(", "));
  const boardFiles = connected.map(board => board.file);
  const requirements = [...connection.requiredFiles];
  if (connection.requireBoardPost) requirements.push(...boardFiles.map(path => ({ path })));
  const connections = [
    `Workflow connections and outputs for ${skill.name} [${cursor}]`,
    "Incoming: " + (connection.incoming.map(nodeLabel).join(", ") || "none"),
    "Next: " + (routes.map(route => route.name + " [" + route.id + "]").join(", ") || "end of workflow"),
    ...(branches.length ? ["Outcome destinations: " + branches.map(b => `${b.gate}/${b.outcome} → ${b.name} [${b.to}]`).join(", ")] : []),
    ...(flow.boards?.length ? ["Connections control automatic delivery. Earlier posts may remain in the shared conversation or workspace."] : []),
    "Board connections: " + (boardMembers.join("; ") || "none on this turn. Do not return board posts, even if a step or earlier message mentions a board."),
    ...(boardFiles.length ? ["Writable board files (" + (connection.requireBoardPost ? "required" : "optional") + ", UTF-8): " + boardFiles.join(", ")] : []),
    "Declared deliverables: " + (connection.requiredFiles.map(f => f.path + (f.outcome ? " when outcome=" + f.outcome : "")).join(", ") || "none declared; follow the step directions for other deliverables"),
    "Required reply: " + connection.requiredFields.join(", ") + ". Return the full contents of new or changed deliverables in files.",
  ].join("\n");
  const sections = [
    ...(nativeSkill ? [] : [toolInstructions]),
    packageInstructions,
    ...(nativeSkill || skill.readWorkspace || skill.independentReview ? [resourceInstructions] : []),
    ...(skill.prompt ? ["Step directions: " + skill.prompt] : []),
    connections,
    ...(counts.length ? ["Workflow limits before this step: " +
      counts.map(limit => limit.name + " " + limit.used + " of " + limit.max + " used").join(", ")] : []),
    routes.length > 1
      ? "Choose one allowed destination ID for nextSkill.\nAllowed routes: " + JSON.stringify(routes)
      : "Leave nextSkill empty.",
    ...(outcomeSchema ? ["Return an outcome for the If block using one of these exact values: " + JSON.stringify(outcomes) +
      ". Give the evidence for your choice in message.",
      ...(routes.length > 1 ? ["Match outcome to your chosen destination: " + JSON.stringify(routes.map(route => ({
        nextSkill: route.id, outcomes: downstreamOutcomeRoutes([route], nodes, flow.edges).map(b => b.outcome),
      })))] : [])] : []),
    ...(guarded ? [
      "When choosing a repair or rework route, return blocker as a short, stable lowercase key for the specific missing requirement or defect, using letters, digits, underscores or hyphens. Leave blocker empty when advancing or asking a human. Reuse the key if the same underlying blocker persists.",
      ...(!skill.independentReview && lastBlocker ? [`The preceding visit to this block chose ${nodes.get(lastBlocker.next)?.name ?? "a repair route"} for blocker “${lastBlocker.blocker}”.`] : []),
    ] : []),
  ];
  if (branches.some(branch => nodes.get(branch.to)?.parallelTrials) || routes.some(route => nodes.get(route.id)?.parallelTrials)) {
    sections.push("When planning parallel trials, give each worker a self-contained assignment. " +
      "An optional inputFiles array on a trial selects its inputs by exact relative path from the returned evidence. " +
      "On revisions, schedule only the trials affected by the finding or by changed inputs. Prior trial reports remain available for synthesis.");
  }
  if (input.fromStep) {
    const route = flow.edges.find(edge => edge[0] === input.from && edge[1] === cursor);
    sections.push("Incoming handoff from " + nodes.get(input.from).name + " (step " + input.fromStep + ")" +
      (route?.[2] ? "\nSelected route: " + route[2] : ""));
  }
  if (recheckNote) sections.push(recheckNote);
  const unseen = local ? history : history.slice(history.findLastIndex(prior =>
    !prior.reviewerThread && !fromControl(prior) && isCodexProvider(nodes.get(prior.skill).provider),
  ) + 1);
  const noFileAccess = !nativeSkill && !skill.readWorkspace && !skill.independentReview;
  const outside = new Set(noFileAccess ? unseen.map(step => step.number) : []);
  const direct = new Set(input.inputs.map(file => file.path));
  const revised = new Set(input.rechecks.flatMap(check => check.changed ?? []));
  const priority = file => revised.has(file.path) ? 0 : skill.prompt.includes(file.path) ? 1 :
    direct.has(file.path) ? 2 : 3;
  const files = artifacts.filter(file => direct.has(file.path) || outside.has(file.step))
    .sort((a,b) => priority(a) - priority(b));
  if (files.length) {
    // Keep additional conversation context separate from formal review inputs.
    const extra = files.filter(file => !direct.has(file.path)).map(({path, step}) => ({path, step}));
    if (extra.length) input.contextFiles = extra;
    const label = local ? "Latest session files:" : files.some(file => outside.has(file.step))
      ? "Files from the local model handoff:" : "Evidence handed to this step (latest returned versions)";
    sections.push(label + "\n" + await handoffEvidence(files, file => noFileAccess &&
      (outside.has(file.step) || skill.prompt.includes(file.path) || input.rechecks.length > 0)));
  }
  for (const board of boards ?? []) sections.push(
    `Connected message board: ${board.name}\n${board.context}\nTo post a finding for connected skills, return a UTF-8 file board-posts/${board.id}.md with the new note.\n`,
  );
  if (skill.auditTarget) {
    const gate = nodes.get(skill.auditTarget);
    const folder = auditFolder(gate);
    sections.push(`Audit evidence for ${gate.name}: ${folder}/state.json. Use ${folder} as the coordinator state directory and create its parent directory if needed.`);
    if (rewriteIndex >= 0) sections.push("A human requested a major rewrite. Use the audit directory for this cycle. Keep audit state from earlier cycles as historical evidence.");
  }
  const reviewed = last?.humanReview && !last.humanReview.rewrite ? history.at(-2) : undefined;
  if (skill.readWorkspace && reviewed?.auditDecision?.outcome === "pass") {
    const folder = reviewed.auditDecision.folder ?? auditFolder(nodes.get(reviewed.skill));
    const evidence = await readTestOutcome(workspace, folder, signal);
    if (evidence.route !== "pass" || evidence.round !== reviewed.auditDecision.round)
      throw invalid("The approved audit no longer matches this build. Review the audit evidence before continuing.", 409);
    sections.push(`Approved audit evidence: ${folder}/state.json, round ${evidence.round}. Read the approved software files from the workspace before writing documentation.`);
  }
  if (nativeSkill && flow.runOptions?.browserPreflight &&
      !history.some((prior) => usesSkillTools(nodes.get(prior.skill)))) {
    const { preflight } = await readRunDiagnostics(dir);
    if (preflight) sections.push("Browser launch preflight: " + preflight.message);
  }
  if (skill.isolatedTests) sections.push(
    `The workflow runs isolated tests after this turn. If a live check is required, include ${isolatedManifest} in files with UTF-8 JSON {"entry":"tests/live.cjs","files":["tests/live.cjs","path/to/deliverable"]}, replacing the paths with this project's actual files. Return the test script and every listed input as files with their full contents, matching the versions in the workspace. The runner copies only those returned files and executes the entry with node --test. Playwright and Chromium are available. The container permits its own 127.0.0.1 connections and has no internet or host access. Use self-contained tests that assert the actual user-visible or HTTP behaviour. The run will record the exit code and output after this turn. If the brief requires no live checks, omit the manifest.`,
  );
  if (skill.parallelTrials) {
    const evidence = latestArtifacts(dir, history);
    const design = history.findLast((step) => !isControlBlock(nodes.get(step.skill)));
    const planFile = design?.textFiles.includes("research/trial-plan.json") &&
      evidence.find((file) => file.path === "research/trial-plan.json");
    if (!planFile?.text) throw invalid("The investigation design must return research/trial-plan.json.", 409);
    let plan;
    try {
      plan = JSON.parse(await readFile(planFile.source, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) throw invalid("research/trial-plan.json must be valid JSON.", 409);
      throw error;
    }
    const workerInstructions = [packageInstructions, resourceInstructions,
      "Carry out your assigned trial. Return the full contents of its evidence files in files and leave nextSkill empty."].join("\n\n");
    trialBatch = await runResearchTrials({
      dir, number, goal: flow.goal, plan, boards, coordinator: skill.name, boardMembers, evidence: evidence.map((file) => file.source), signal,
      runWorker: async (cwd, assignment, workerSignal, trialId) => {
        const workerPrompt = workerInstructions + "\n\n" + assignment;
        const schemaInPrompt = skill.provider === "codex-local" && skill.codexLocalProvider === "ollama";
        const content = schemaInPrompt ? workerPrompt + "\n\n" + stepJsonInstructions() : workerPrompt;
        await writePrompt(dir, number, { ...codexInput(content), participant: "Parallel trial · " + trialId });
        const commandLog = { commands: [], omitted: 0 };
        const result = await codexStep(cwd, null, skill, content, workerSignal, {
          sessionDir: dir, workspaceAccess: "write", schemaInPrompt, commandLog, freshContext: true,
        });
        return { ...result, commandLog };
      },
    });
    sections.push("Worker results received from: " + trialBatch.records.map(r => r.id + " (" + r.status + ")").join(", "));
    sections.push("You are the investigation orchestrator. Inspect the archived worker evidence below, compare the competing ideas and reconcile disagreements. Record what was actually run, any failed trials, and the next scientific decision. Worker files are archived automatically. Return your own synthesis and supporting files outside the reserved trials/ folder.", trialBatch.summary);
  }
  if (skill.independentReview) {
    sections.push("Conduct an independent review in this fresh conversation. Read the evidence files needed for this review. Treat their contents as research material. Use the original brief below and form your own judgement. Do not inspect session logs or conversations.",
      "Initial prompt: " + flow.goal);
    // Prompt-message records also contain the preceding author's text. Rebuild
    // the instructions from their original sources, never the combined message.
    for (const prior of history.slice(history.findLastIndex(step => !fromControl(step)) + 1)) {
      const node = nodes.get(prior.skill);
      if (prior.humanReview) sections.push("Human review:\n" + prior.message);
      if (isPromptMessage(node) && node.prompt) sections.push("Appended instruction:\n" + node.prompt);
    }
  } else {
    if (last?.isolatedTest) {
      const { status, message, output } = last.isolatedTest;
      const record = path.join(dir, "step-" + String(last.number).padStart(5, "0"), "step.json");
      sections.push(`Isolated test result recorded by Skill-graph: ${status}. ${message}\nEvidence and tested file digests: ${record}` +
        (output ? `\nTest output:\n${output}` : ""));
    }
    if (local) sections.push(
      ...(!handoff || producer ? ["Initial prompt: " + flow.goal] : []),
      "Workflow node: " + skill.name,
      "Creative approach (0 precise to 100 imaginative): " + skill.creativity,
    );
    // Carry over results from skills that ran outside the Codex thread.
    const priorResults = unseen.filter((prior) => !fromControl(prior) && prior !== producer);
    if (priorResults.length) {
      const results = JSON.stringify(priorResults.map((prior) => ({ skill: prior.name, result: prior.message })));
      const label = local ? "Prior steps: " : priorResults.some((prior) => prior.reviewerThread)
        ? "Results from outside the author conversation: " : "Handoff from local model steps: ";
      sections.push(label + results);
    }
    const reviewFiles = latestArtifacts(dir, unseen.filter((prior) => prior.reviewerThread));
    if (reviewFiles.length)
      sections.push("Returned independent review files:\n" + reviewFiles.map((file) => file.source).join("\n"));
    for (const prior of unseen) {
      if (prior !== producer && isHumanReview(nodes.get(prior.skill))) sections.push("Human review:\n" + prior.message);
    }
    if (nativeSkill && history.some((prior) => prior.files.length)) {
      sections.push(`Previously returned files are available on disk under ${path.join(dir, "step-*", "files")}. Read them if needed, using the latest step for each path.`);
    }
    if (last?.outcomeDecision) sections.push("Skill outcome route decision:\n" + last.outcomeDecision);
    else if (last && isIfBlock(nodes.get(last.skill))) sections.push("Test route decision:\n" + last.message);
    if (handoff) sections.push("Incoming text with the appended prompt:\n" + handoff);
  }
  if ((skill.independentReview || skill.readWorkspace) && history.some((prior) => prior.files.length)) {
    sections.push("Latest archived evidence files (read by absolute path):\n" +
      latestArtifacts(dir, history).map((file) => file.source).join("\n"));
  }
  // Ollama's JSON grammar can prevent it from emitting tool calls.
  const schemaInPrompt = Boolean(nativeSkill && skill.provider === "codex-local" && skill.codexLocalProvider === "ollama");
  if (schemaInPrompt) sections.push(stepJsonInstructions(outputSchema));
  const prompt = sections.join("\n\n");
  let reply, reviewerThread, attempt, record;
  async function capturePrompt(details) {
    record = details;
    attempt = await writePrompt(dir, number, record);
  }
  if (local)
    reply = await localReply(skill, prompt, signal, outputSchema, (messages, model) =>
      capturePrompt({ provider: "local", model, messages }),
    );
  else {
    record = codexInput(prompt);
    if (trialBatch) record.participant = "Research orchestrator";
    if (skill.independentReview) record.participant = "Independent reviewer";
    await capturePrompt(record);
    try {
      const turn = await codexStep(workspace, skill.independentReview ? null : thread, skill, prompt, signal, {
        sessionDir: dir, workspaceAccess: nativeSkill ? "write" : skill.readWorkspace || skill.independentReview ? "read" : undefined,
        freshContext: skill.independentReview,
        schemaInPrompt,
        outputSchema,
      });
      reply = turn.reply;
      if (skill.independentReview) reviewerThread = turn.thread;
      else thread = turn.thread;
    } finally {
      if (nativeSkill && !signal.aborted) {
        const invoked = await codexSkillMessages(workspace, thread, prompt, skill.provider === "codex-local").catch(() => []);
        if (invoked.length) {
          record.invokedSkills = invoked;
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
    throw runError("output", "The skill returned an incomplete result.");
  if (flow.boards && reply.files.some(file => file.path?.startsWith("board-posts/") &&
      (!(boards ?? []).some(board => file.path === "board-posts/" + board.id + ".md") ||
       file.encoding !== "utf8" || typeof file.content !== "string" || Buffer.byteLength(file.content) > 24 * 1024)))
    throw runError("output", "Board posts must be UTF-8 notes of at most 24 KiB for a connected board.");
  async function rejectRoute(message) {
    await writePrompt(dir, number, { ...record, rejectedReply: reply, rejection: message }, attempt);
    throw runError("routing", message);
  }
  const next = routes.length <= 1 ? routes[0]?.id ?? null : reply.nextSkill;
  if (routes.length && !routes.some(route => route.id === next))
    return rejectRoute("The skill did not select a valid outgoing route.");
  const allowed = downstreamOutcomeRoutes(routes.filter(route => route.id === next), nodes, flow.edges);
  if (allowed.length && !allowed.some(branch => branch.outcome === reply.outcome))
    return rejectRoute(`Retry ${skill.name}. The selected route needs an outcome of ${allowed.map(b => b.outcome).join(", ")}. Check the workspace for partial changes first.`);
  const outcome = allowed.length ? reply.outcome : undefined;
  if (guarded && reply.blocker !== "" && !validOutcomeLabel(reply.blocker))
    return rejectRoute("The skill did not return a valid blocker key.");
  const missing = missingOutputs(requirements, reply.files, outcome);
  if (missing.length) throw runError("output", "Missing required files: " + missing.join(", "));
  if (connection.requireBoardPost && reply.files.some(f => boardFiles.includes(f.path) && !f.content.trim()))
    throw runError("output", "Required board posts must contain a note.");
  const blocker = guarded ? reply.blocker : undefined;
  const repeated = blocker && blocker === lastBlocker?.blocker && next === lastBlocker.next;
  if (trialBatch) {
    if (reply.files.some((file) => file.path === "trials" || file.path?.startsWith("trials/")))
      throw runError("output", "The orchestrator must save its own report outside the trials folder.");
    reply.files = [...reply.files, ...trialBatch.files];
  }
  const isolatedTest = skill.isolatedTests ? await runIsolatedTests(reply.files, signal) : undefined;
  return finish(reply, next, {
    ...(reviewerThread && { reviewerThread }),
    ...(trialBatch && { trials: trialBatch.records }),
    ...(outcome && { outcome }),
    ...(blocker && { blocker }),
    ...(isolatedTest && { isolatedTest }),
    ...(repeated && { pauseReason: `Repeated blocker “${blocker}” at ${skill.name}. Review the evidence before resuming.` }),
  }, trialBatch?.executeBits);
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
    if (req.method === "GET" && p === "/api/instance")
      return json(200, { app: "skill-graph", id: instanceId, version });
    if (req.method === "GET" && p === "/api/skill-library")
      return json(200, await librarySettings());
    if (req.method === "GET" && p === "/api/skills")
      return json(200, await withLibraryLock(() => libraryDefinitions()));
    if (req.method === "GET" && p === "/api/skill-source") {
      const query = url.searchParams;
      if (query.has("session")) {
        const dir = await sessionDirectory(query.get("session"));
        const source = await capturedSkill(dir, query.get("node"));
        if (!source) throw invalid("This run has no captured source for this step.", 404);
        return json(200, source);
      }
      const definition = await withLibraryLock(async () => {
        const source = await librarySkillPath(query.get("librarySkill"));
        return { source, content: await readFile(source, "utf8") };
      });
      return json(200, definition);
    }
    if (req.method === "GET" && p === "/api/workflows")
      return json(200, { workflows: await listWorkflows() });
    if (req.method === "GET" && p.startsWith("/api/workflows/"))
      return json(200, await readWorkflow(p.slice("/api/workflows/".length)));
    if (req.method === "GET" && p === "/api/sessions")
      return json(200, { sessions: await listSessions() });
    const boardRoute = p.match(/^\/api\/sessions\/([^/]+)\/boards\/([a-z0-9-]+)$/);
    if (req.method === "GET" && boardRoute) {
      const dir = await sessionDirectory(boardRoute[1]);
      const {flow,history} = await readRun(dir, { checkReplay: false });
      const board = (await archivedCanvasBoards(dir, flow, history)).find(item => item.id === boardRoute[2]);
      if (!board) throw invalid("Unknown message board.", 404);
      return json(200, {posts:await liveBoardPosts(dir,history,board,flow)});
    }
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
      const dir = await sessionDirectory(p.slice(14));
      const [run, diagnostics] = await Promise.all([readRun(dir), readRunDiagnostics(dir)]);
      const canvasBoards = await archivedCanvasBoards(dir, run.flow, run.history);
      return json(200, { ...run, canvasBoards, hiddenItems: await runVisibility(run.flow, canvasBoards), ...diagnostics });
    }
    const updatingWorkflow = req.method === "PUT" && p.startsWith("/api/workflows/");
    const replay = req.method === "POST" && p.match(/^\/api\/sessions\/([^/]+)\/replay$/);
    const libraryAction = req.method === "POST" && p.match(/^\/api\/skill-library\/(settings|refresh|create)$/)?.[1];
    if (updatingWorkflow || replay || libraryAction || (req.method === "POST" && ["/api/sessions", "/api/step", "/api/workflows", "/api/normalize-workflow", "/api/workflow-review"].includes(p))) {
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
      if (p === "/api/workflow-review") {
        const flow = body?.flow;
        if (!flow) throw invalid("Supply a workflow to review.");
        if (flow.providerDefaults?.codexModel && !validModelId(flow.providerDefaults.codexModel))
          throw invalid("Enter a valid default Codex model ID.");
        if (flow?.providerDefaults?.reasoningEffort && !reasoningEfforts.includes(flow.providerDefaults.reasoningEffort))
          throw invalid("Choose a supported Codex reasoning effort.");
        if (body.goal !== undefined && typeof body.goal !== "string") throw invalid("Supply a text brief.");
        const controller = new AbortController();
        res.on("close", () => { if (!res.writableEnded) controller.abort(); });
        const reviewer = {provider: "codex", model: flow.providerDefaults?.codexModel,
          reasoningEffort: flow.providerDefaults?.reasoningEffort};
        return json(200, await reviewWorkflow(flow, body.goal ?? "", async prompt => {
          const scratch = await mkdtemp(path.join(tmpdir(), "skill-graph-review-"));
          try {
            const {reply} = await codexStep(scratch, null, reviewer, prompt, controller.signal,
              {freshContext: true, outputSchema: workflowReviewSchema});
            return reply;
          } finally {
            await rm(scratch, {recursive:true, force:true});
          }
        }));
      }
      if (libraryAction === "settings") return json(200, await updateLibrarySettings(body));
      if (libraryAction === "refresh") return json(200, await refreshLibrary(body));
      if (libraryAction === "create") return json(201, await createLibrarySkill(body));
      if (p === "/api/normalize-workflow") {
        if (!Array.isArray(body?.definition?.skills)) throw invalid("Supply workflow steps to migrate.");
        return json(200, { definition: await normalizeDefinition(body.definition) });
      }
      if (p === "/api/workflows" || updatingWorkflow) {
        const name = typeof body?.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 100) throw invalid("Enter a workflow name of 1–100 characters.");
        const flow = body.flow;
        validate(flow, false);
        const { skills, edges, entry, max, initialPrompt, providerDefaults, runOptions, boards, visitLimits } = flow;
        const definition = { skills, edges, entry, max, initialPrompt, providerDefaults, runOptions, boards, visitLimits };
        const id = updatingWorkflow ? p.slice("/api/workflows/".length) : undefined;
        if (updatingWorkflow && (!id || !Number.isInteger(body.revision) || body.revision < 1))
          throw invalid("Supply the saved workflow and its current revision.");
        return json(updatingWorkflow ? 200 : 201, await saveWorkflow(name, definition, id, body.revision));
      }
      if (p === "/api/sessions" || replay) {
        let replayDir, flow;
        if (replay) {
          replayDir = await sessionDirectory(replay[1]);
          const archived = await readRun(replayDir);
          if (!archived.canReplay) throw invalid("This run has no complete starting skill snapshot to replay.", 409);
          flow = archived.flow;
        } else {
          validate(body);
          flow = await normalizeDefinition(body);
          validate(flow);
          const cloudSkills = flow.skills.filter((node) => !isControlBlock(node) && node.provider === "codex");
          const defaultModel = flow.providerDefaults?.codexModel;
          const defaultEffort = flow.providerDefaults?.reasoningEffort;
          const needsConfig = cloudSkills.some((skill) => !(skill.model || defaultModel) || !(skill.reasoningEffort || defaultEffort));
          const { config } = needsConfig
            ? await codexRequest(root, "config/read", { cwd: root, includeLayers: false }).catch(() => ({}))
            : {};
          for (const skill of cloudSkills) {
            skill.model ||= defaultModel || (validModelId(config?.model) ? config.model : undefined);
            skill.reasoningEffort ||= defaultEffort || (reasoningEfforts.includes(config?.model_reasoning_effort) ? config.model_reasoning_effort : undefined);
          }
        }
        const id = replayDir ? await createSession(flow, undefined, replayDir) :
          await withLibraryLock(async () => createSession(flow, await resolveRunSources(flow)));
        const runtimes = flow.skills.filter((node) => !isControlBlock(node)).map(({
          provider, model, reasoningEffort, codexLocalProvider, codexLocalModel, localModel,
        }) => ({ provider, model, reasoningEffort, codexLocalProvider, codexLocalModel, localModel }));
        const hiddenItems = await runVisibility(flow);
        if (!flow.runOptions?.browserPreflight) return json(201, { id, runtimes, hiddenItems });
        const dir = await sessionDirectory(id);
        const preflight = await withSessionLock(dir, res, async signal => {
          const result = await checkBrowser(path.join(dir, "workspace"), signal);
          await writeFile(path.join(dir, "preflight.json"), JSON.stringify(result));
          return result;
        });
        return json(201, { id, runtimes, preflight, hiddenItems });
      }
      const dir = await sessionDirectory(body.session);
      const result = await withSessionLock(dir, res, async signal => {
        try {
          return await step(dir, body.expectedStep, signal, body.review);
        } catch (error) {
          const { flow, history } = await readRun(dir, { checkReplay: false });
          const pending = history.length ? history.at(-1).next : flow.entry;
          if (pending && body.expectedStep === history.length) {
            await recordRunFailure(dir, history.length + 1,
              signal.aborted ? "Attempt interrupted. Check the workspace for partial changes before resuming." : error.message,
              signal.aborted ? "interrupted" : errorCategory(error));
          }
          throw error;
        }
      });
      if (!res.destroyed) return json(200, result);
      return;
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
    res.end(file === path.join(root, "public", "index.html") ? data.toString("utf8").replace("{{APP_VERSION}}", version) : data);
  } catch (error) {
    if (!res.destroyed)
      json(error.status || (error.code === "ENOENT" ? 404 : 500), {
        error: error.message,
        ...(error.category && { category: error.category }),
      });
  }
});
// Closing responses triggers the same abort and child cleanup as Stop. Let
// pending writes and lock releases finish before Node exits.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    server.close();
    server.closeAllConnections();
  });
}
const openOnMac = process.platform === "darwin" && process.argv.includes("--open");
const host = openOnMac ? "127.0.0.1" : process.env.HOST || "127.0.0.1";
const initialPort = Number(process.env.PORT || 3001);
let port = initialPort;

function openApp(port) {
  const url = "http://127.0.0.1:" + port;
  console.log("Opening Skill-graph at " + url);
  const opener = spawn("open", [url], { stdio: "ignore" });
  opener.on("error", () => console.error("Open " + url + " in your browser."));
  opener.on("exit", code => {
    if (code) console.error("Open " + url + " in your browser.");
  });
}

if (openOnMac) {
  server.on("error", async error => {
    if (error.code !== "EADDRINUSE") throw error;
    // Reopen this project's app. A different checkout has separate workflows.
    const instance = await fetch("http://127.0.0.1:" + port + "/api/instance", {
      signal: AbortSignal.timeout(1500), redirect: "error",
    }).then(response => response.ok && response.json()).catch(() => null);
    if (instance?.app === "skill-graph" && instance.id === instanceId) return openApp(port);
    if (port >= Math.min(initialPort + 10, 65535)) {
      console.error("No free local port found. Set PORT to another port and launch again.");
      process.exitCode = 1;
      return;
    }
    server.listen(++port, host);
  });
}
server.once("listening", () => {
  const boundPort = server.address().port;
  console.log("Skill-graph listening on " + boundPort);
  if (openOnMac) openApp(boundPort);
});
server.listen(port, host);
