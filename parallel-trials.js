import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { writeConnections } from "./run-connections.js";
import { validArtifactPath } from "./public/output-requirements.js";
import { saveStep } from "./sessions.js";

const boardName = "board-note.md";
const reportName = "report.md";
const logName = "commands.json";
const runnerFiles = [boardName, reportName, logName];
const stepFolder = "step-00001";
const noteLimit = 24 * 1024;
const messageLimit = 32 * 1024;
const evidenceLimit = 4 * 1024 * 1024;
const fileCountLimit = 32;

class WorkerOutputError extends Error {}

function validateInputs({ dir, number, goal, plan, evidence, runWorker }) {
  if (typeof dir !== "string" || !path.isAbsolute(dir) || !Number.isSafeInteger(number) || number < 1 ||
      typeof goal !== "string" || !goal.trim() || typeof runWorker !== "function") {
    throw new Error("Research trials require an absolute run directory, a positive step number, a brief, and a worker runner.");
  }
  if (!Array.isArray(evidence) || evidence.some((file) =>
    typeof file !== "string" || !path.isAbsolute(file) || /[\r\n\0]/.test(file))) {
    throw new Error("Research trials require a list of absolute archived evidence paths.");
  }
  if (!Array.isArray(plan?.trials) || plan.trials.length < 1 || plan.trials.length > 3) {
    throw new Error("The research trial plan must contain between one and three trials.");
  }
  if (plan.shareFindings !== undefined && typeof plan.shareFindings !== "boolean")
    throw new Error("shareFindings must be a boolean.");
  const ids = new Set();
  const tasks = new Set();
  return Array.from(plan.trials, (trial) => {
    if (typeof trial?.id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trial.id) ||
        trial.id.length > 48 || ids.has(trial.id)) {
      throw new Error("Research trial IDs must be unique lowercase slugs of at most 48 characters.");
    }
    const task = typeof trial.task === "string" ? trial.task.trim() : "";
    const comparison = task.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
    if (!task || Buffer.byteLength(task) > 16 * 1024 || tasks.has(comparison)) {
      throw new Error("Research trials require distinct, nonempty tasks of at most 16 KiB each.");
    }
    ids.add(trial.id);
    tasks.add(comparison);
    const outputs = trial.requiredFiles;
    if (outputs !== undefined && (!Array.isArray(outputs) || outputs.length > fileCountLimit ||
        outputs.some(file => !validArtifactPath(file) || ["board-posts", ...runnerFiles].includes(file.split("/")[0]))))
      throw new Error("Trial requiredFiles must list relative evidence filenames.");
    const inputs = trial.inputFiles;
    if (inputs !== undefined && (!Array.isArray(inputs) || inputs.length > 64 ||
        inputs.some(file => !validArtifactPath(file)) || new Set(inputs).size !== inputs.length))
      throw new Error("Trial inputFiles must list distinct relative paths of returned evidence.");
    return { id: trial.id, task, ...(outputs !== undefined && { requiredFiles: outputs }),
      ...(inputs !== undefined && { inputFiles: inputs }) };
  });
}

async function allTrials(trials, operation) {
  const results = await Promise.allSettled(trials.map(operation));
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
  return results.map((result) => result.value);
}

async function updateStatus(trial, status) {
  const draft = `${trial.statusPath}.tmp`;
  await writeFile(draft, JSON.stringify({ id: trial.id, status }) + "\n");
  await rename(draft, trial.statusPath);
}

const boardPostPath = (trial, board) => path.join(trial.workspace, "board-post-" + board.id + ".md");
const archivedBoardPost = board => "board-posts/" + board.id + ".md";

async function prepareTrial(trial, signature) {
  const cached = await readFile(path.join(trial.directory, stepFolder, "step.json"), "utf8")
    .catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  if (cached !== null) {
    const record = JSON.parse(cached);
    if (record.signature !== signature || record.trial !== trial.id || record.status !== "completed" ||
        !Array.isArray(record.files) || record.files.includes(boardName) !== trial.shareFindings || !trial.boards.every(board => record.files.includes(archivedBoardPost(board))) || !record.files.includes(reportName)) {
      throw new Error(`Saved research trial ${trial.id} does not match this plan and evidence.`);
    }
    await updateStatus(trial, "completed");
    return record;
  }

  await mkdir(trial.directory, { recursive: true });
  await rm(trial.workspace, { recursive: true, force: true });
  await mkdir(trial.workspace);
  if (trial.shareFindings) await writeFile(trial.boardPath, "No findings recorded yet.\n", { flag: "wx" });
  for (const board of trial.boards) await writeFile(boardPostPath(trial, board), "", { flag: "wx" });
  await updateStatus(trial, "running");
  return null;
}

function workerPrompt(trial, goal, evidence, connection) {
  const contract = [
    `Workflow connections and outputs for trial ${connection.id}`,
    "Assigned by and returns evidence to: " + connection.coordinator,
    "Peer agents reachable through a board: " + (connection.peers.join(", ") || "none"),
    "Board connections: " + (connection.boards.join("; ") || "none. Do not post."),
    "Declared evidence files: " + (connection.requiredFiles.join(", ") || "none declared; return the evidence for the assignment"),
    'Required reply: ' + connection.requiredFields.join(", ") + '. Return complete trial evidence in files and leave nextSkill empty. The runner creates report.md and commands.json.',
  ].join("\n");
  if (trial.boards.length) return [
    contract,
    "Conduct your assigned research trial in a fresh conversation. Use the brief, assigned task and supplied evidence. Leave other conversations and memory outside this trial.",
    `Initial research brief\n${goal}`, `Assigned trial ${trial.id}\n${trial.task}`,
    "Read-only investigation evidence:\n" + evidence.join("\n"),
    ...connection.notes.map((note, index) => [
      "Message board: " + note.name, trial.boards[index].context,
      "Your live note: " + note.writable,
      "Other participating worker notes (read-only):",
      ...note.readable.map(peer => peer.id + ": " + peer.path),
    ].join("\n")),
    "Append concise dated findings to the appropriate live note while working. Include evidence and credit peer input. Your notes are archived automatically. Return your own reproducible evidence as files, with a concise message and empty nextSkill.",
  ].join("\n\n");
  if (!trial.shareFindings) return [
    contract,
    "Conduct your assigned research trial in a fresh conversation. Work independently for every stage. Use only the brief, your assignment and its named inputs. Work only in your workspace. No board is provided. Do not read other trials, archives, conversations or memory.",
    `Initial research brief\n${goal}`, `Assigned trial ${trial.id}\n${trial.task}`,
    ...(trial.explicitBoards && evidence.length ? ["Read-only investigation inputs:\n" + evidence.join("\n")] : []),
    "Return your reproducible evidence as workspace-relative files with complete content, a concise message and an empty nextSkill. The runner generates report.md and commands.json.",
  ].join("\n\n");
  const board = connection.legacyNotes.map(peer => `${peer.id}\n  Note: ${peer.path}\n  Status: ${peer.status}`).join("\n");
  return [
    contract,
    "You are conducting one research trial in a fresh conversation. Use the brief, assigned task, supplied evidence and board for this investigation. Leave personal memory and other conversations outside the trial.",
    `Initial research brief\n${goal}`,
    `Assigned trial ${trial.id}\n${trial.task}`,
    `Read-only archived inputs\n${evidence.length ? evidence.join("\n") : "No archived inputs were supplied."}`,
    `Shared trial board\n${board}`,
    `Write only in your workspace ${trial.workspace}. Update your own note at ${trial.boardPath} while working. Add brief dated entries when sharing a finding or acting on one. Preserve earlier entries and replace the file atomically so peers can read a complete note. Read peer notes and status files as needed during your work. Wait for peers only when your task requires an exchange, then continue with the available evidence if it does not arrive promptly. Treat notes as provisional evidence. Credit the trial and version or observation you used, and identify any shared input, change in plan, or independently verified observation.`,
    `Return a concise message covering the question, work performed, evidence, failures, and limits. Include all artifacts needed to reproduce your key findings in files, using workspace-relative filenames and complete content. The runner archives your workspace board note and generates report.md and commands.json. Keep those filenames out of files. At most ${fileCountLimit} returned files, ${evidenceLimit} encoded bytes of returned content, and ${noteLimit} bytes in the board note are allowed. Be explicit about any evidence you could not produce or return. Set nextSkill to an empty string.`,
  ].join("\n\n");
}

function validateReply(result, artifactPrefix) {
  const { thread, reply } = result ?? {};
  if (typeof thread !== "string" || !thread.trim() || thread.length > 256 ||
      typeof reply?.message !== "string" || !reply.message.trim() || Buffer.byteLength(reply.message) > messageLimit ||
      typeof reply.nextSkill !== "string" || !Array.isArray(reply.files) || reply.files.length > fileCountLimit) {
    throw new WorkerOutputError("The trial did not return a valid bounded structured reply.");
  }
  let bytes = 0;
  for (const file of reply.files) {
    if (typeof file?.path !== "string" || typeof file.content !== "string" ||
        !["utf8", "base64"].includes(file.encoding) || file.path.length + artifactPrefix.length > 400 ||
        file.path === "board-posts" || file.path.startsWith("board-posts/") || runnerFiles.some((name) => file.path === name || file.path.startsWith(`${name}/`))) {
      throw new WorkerOutputError("The trial returned a reserved, oversized, or invalid evidence entry.");
    }
    bytes += Buffer.byteLength(file.content);
  }
  if (bytes > evidenceLimit) throw new WorkerOutputError("The trial exceeded the evidence size limit.");
  return { thread, reply };
}

export async function readBoardNote(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error) => {
      if (["ENOENT", "ELOOP"].includes(error.code)) throw new WorkerOutputError("The trial's board note is missing or symbolic.");
      throw error;
    });
  try {
    const entry = await handle.stat();
    if (!entry.isFile() || entry.size > noteLimit) throw new WorkerOutputError("The trial's board note is invalid or oversized.");
    const buffer = Buffer.alloc(noteLimit + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > noteLimit) throw new WorkerOutputError("The trial's board note is oversized.");
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used));
    } catch {
      throw new WorkerOutputError("The trial's board note is not UTF-8 text.");
    }
  } finally {
    await handle.close();
  }
}

const textArtifact = (name, content) => ({ path: name, content, encoding: "utf8" });

function isArchiveOutputError(error) {
  return ["EEXIST", "ENOTDIR", "ENAMETOOLONG"].includes(error.code) ||
    ["Codex returned an invalid artifact filename.", "Invalid artifact content.", "Incomplete binary artifact."].includes(error.message);
}

function fatalWorkerError(error) {
  return error?.name === "AbortError" ||
    ["launcher", "sign_in", "local_runtime", "policy", "prompt"].includes(error?.category) ||
    ["ENOSPC", "EDQUOT", "EIO", "EROFS", "EMFILE", "ENFILE"].includes(error?.code);
}

async function archiveFailure(trial, thread, error) {
  let note;
  try {
    if (trial.shareFindings) note = await readBoardNote(trial.boardPath);
  } catch (noteError) {
    if (!(noteError instanceof WorkerOutputError)) throw noteError;
    note = `No board note could be archived. ${noteError.message}\n`;
  }
  const diagnostic = String(error?.message ?? error ?? "Unknown worker failure");
  const message = diagnostic.length <= 2000 ? diagnostic : `${diagnostic.slice(0, 2000)}… [diagnostic shortened]`;
  const files = [textArtifact(reportName, `# Trial ${trial.id}\n\nThe trial failed. ${message}\n`)];
  if (trial.shareFindings) files.push(textArtifact(boardName, note));
  for (const board of trial.boards) {
    try {
      files.push(textArtifact(archivedBoardPost(board), await readBoardNote(boardPostPath(trial, board))));
    } catch (error) {
      if (!(error instanceof WorkerOutputError)) throw error;
    }
  }
  const directory = await mkdtemp(path.join(trial.directory, "failed-attempt-"));
  const record = await saveStep(directory, {
    number: 1, trial: trial.id, status: "failed", ...(thread && { thread }), message,
  }, {
    files,
  });
  await updateStatus(trial, "failed");
  return { directory, record };
}

async function executeTrial(trial, prompt, signature, signal, runWorker) {
  let result;
  try {
    signal.throwIfAborted();
    result = await runWorker(trial.workspace, prompt, signal, trial.id);
  } catch (error) {
    signal.throwIfAborted();
    if (fatalWorkerError(error)) throw error;
    return archiveFailure(trial, error?.thread, error);
  }
  signal.throwIfAborted();
  const knownThread = typeof result?.thread === "string" && result.thread.length <= 256 ? result.thread : undefined;
  let files;
  let reply;
  let thread;
  try {
    ({ thread, reply } = validateReply(result, `${trial.relative}/evidence/`));
    const missing = trial.requiredFiles?.filter(name => !reply.files.some(file => file.path === name));
    if (missing?.length) throw new WorkerOutputError("Missing required trial files: " + missing.join(", "));
    files = [textArtifact(reportName, `# Trial ${trial.id}\n\n${reply.message}\n`)];
    if (trial.shareFindings) files.push(textArtifact(boardName, await readBoardNote(trial.boardPath)));
    for (const board of trial.boards) files.push(textArtifact(archivedBoardPost(board), await readBoardNote(boardPostPath(trial, board))));
    files.push(...reply.files);
    if (result.commandLog) files.push(textArtifact(logName, JSON.stringify(result.commandLog, null, 2) + "\n"));
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof WorkerOutputError)) throw error;
    return archiveFailure(trial, knownThread, error);
  }
  signal.throwIfAborted();
  let record;
  try {
    record = await saveStep(trial.directory, {
      number: 1, trial: trial.id, status: "completed", signature, thread, message: reply.message,
    }, { files });
  } catch (error) {
    signal.throwIfAborted();
    if (!isArchiveOutputError(error)) throw error;
    return archiveFailure(trial, thread, error);
  }
  await updateStatus(trial, "completed");
  return { directory: trial.directory, record };
}

export async function runResearchTrials({ dir, number, goal, plan, evidence, boards, coordinator = "research orchestrator", boardMembers = (boards ?? []).map(b => b.name), signal = new AbortController().signal, runWorker }) {
  const assignments = validateInputs({ dir, number, goal, plan, evidence, runWorker });
  signal.throwIfAborted();
  const runDirectory = await realpath(dir);
  await allTrials(Array.from(evidence), async (file) => {
    if (!(await lstat(file)).isFile()) throw new Error(`Trial evidence must be an archived regular file: ${file}`);
  });
  const shareFindings = boards === undefined && plan.shareFindings !== false;
  const signature = createHash("sha256").update(JSON.stringify({ goal, assignments, evidence, ...(!shareFindings && { shareFindings }), ...(boards && { boards }) })).digest("hex");
  const returned = new Map();
  for (const file of evidence) {
    const relative = path.relative(dir, file);
    const version = /^step-\d+\/files\/(.+)$/.exec(relative);
    if (version) returned.set(version[1], file);
  }
  const trials = assignments.map((assignment) => {
    const relative = `trials/step-${String(number).padStart(5, "0")}/${assignment.id}`;
    const directory = path.join(runDirectory, relative);
    const workspace = path.join(directory, "workspace");
    const inputs = assignment.inputFiles?.map(name => {
      const source = returned.get(name);
      if (!source) throw new Error("Trial " + assignment.id + " needs a returned file that is missing: " + name);
      return source;
    }) ?? evidence;
    return { ...assignment, inputs, boards: boards ?? [], explicitBoards: boards !== undefined, shareFindings, relative, directory, workspace, boardPath: path.join(workspace, boardName), statusPath: path.join(directory, "status.json") };
  });
  signal.throwIfAborted();
  const batchDirectory = path.dirname(trials[0].directory);
  await mkdir(batchDirectory, { recursive: true });
  const connectionFile = path.join(batchDirectory, "connections.json");
  const workers = trials.map(trial => ({
    id: trial.id, coordinator,
    inputs: trial.explicitBoards || trial.shareFindings ? trial.inputs : [],
    peers: shareFindings || trial.boards.length ? trials.filter(peer => peer !== trial).map(peer => peer.id) : [],
    boards: shareFindings ? ["shared trial notes"] : boardMembers,
    notes: trial.boards.map(board => ({
      name: board.name, id: board.id, writable: boardPostPath(trial, board),
      readable: trials.filter(peer => peer !== trial).map(peer => ({ id: peer.id, path: boardPostPath(peer, board) })),
    })),
    ...(shareFindings && { legacyNotes: trials.map(peer => ({ id: peer.id, path: peer.boardPath, status: peer.statusPath })) }),
    requiredFiles: trial.requiredFiles ?? [], requiredFields: ["message", "files", "nextSkill"],
  }));
  await writeConnections(connectionFile, { step: number, workers });
  const connections = JSON.parse(await readFile(connectionFile, "utf8"));
  const cached = await allTrials(trials, (trial) => prepareTrial(trial, signature));
  signal.throwIfAborted();
  const outcomes = await allTrials(trials, (trial, index) => cached[index]
    ? { directory: trial.directory, record: cached[index] }
    : executeTrial(trial, workerPrompt(trial, goal, connections.workers[index].inputs, connections.workers[index]), signature, signal, runWorker));
  signal.throwIfAborted();

  const files = [];
  const records = [];
  const executeBits = new Map();
  const sections = ["# Parallel research trials", "Read the archived trial reports and supporting evidence at the absolute paths below."];
  for (const [index, trial] of trials.entries()) {
    const { directory, record } = outcomes[index];
    records.push({ id: trial.id, status: record.status, ...(record.thread && { thread: record.thread }) });
    sections.push(`## ${trial.id} (${record.status})`);
    for (const name of record.files) {
      const source = path.join(directory, stepFolder, "files", name);
      const encoding = record.textFiles.includes(name) ? "utf8" : "base64";
      const relative = `${trial.relative}/${runnerFiles.includes(name) || name.startsWith("board-posts/") ? name : `evidence/${name}`}`;
      files.push({ path: relative, encoding, content: await readFile(source, encoding) });
      executeBits.set(relative, record.fileExecuteBits?.[name] & 0o111);
      sections.push(`- ${relative} → ${source}`);
    }
    if (record.status === "failed") sections.push(`Failure: ${record.message}`);
  }
  signal.throwIfAborted();
  return { summary: sections.join("\n"), records, files, executeBits };
}
