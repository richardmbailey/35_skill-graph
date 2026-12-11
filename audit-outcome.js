import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// The server verifies evidence with app-owned code. Importing a skill can only
// change the commands an agent runs inside its workspace sandbox.
const shippedCoordinator = fileURLToPath(new URL("./runtime/audit-coordinator.py", import.meta.url));

export function validAuditFolder(folder) {
  return typeof folder === "string" && folder.length <= 240 &&
    folder.split("/").every((part) => /^[a-zA-Z0-9._-]+$/.test(part) && part !== "." && part !== "..");
}

const pause = (message) => Object.assign(Error(message), { status: 409 });

export async function readTestOutcome(workspace, folder, signal) {
  if (!validAuditFolder(folder)) throw pause("Set an audit state folder relative to the run workspace.");
  const workspacePath = path.join(await realpath(path.dirname(workspace)), path.basename(workspace));
  const directory = path.join(workspacePath, folder);
  try {
    const stateFile = path.join(directory, "state.json");
    if (await realpath(stateFile) !== stateFile)
      throw pause("The audit state must be a regular path inside this run workspace.");
    if (!(await stat(stateFile)).isFile())
      throw pause("The audit state is not a regular file.");
    const origin = JSON.parse(await readFile(stateFile, "utf8"));
    if (origin.project !== workspacePath)
      throw pause("The audit state belongs to a different workspace.");
  } catch (error) {
    if (error.status) throw error;
    throw pause(`Could not read audit evidence from ${folder}/state.json.`);
  }

  const coordinator = process.env.SKILL_GRAPH_AUDIT_SCRIPT || shippedCoordinator;
  const args = ["-I", coordinator, "status", "--state-dir", directory, "--require-verified"];
  if (coordinator === shippedCoordinator) args.push("--summary");
  let stdout, exitCode;
  try {
    ({ stdout } = await run("python3", args,
      { cwd: workspacePath, signal, timeout: 15000 }));
    exitCode = 0;
  } catch (error) {
    signal.throwIfAborted();
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      throw pause("The audit coordinator output exceeded the size limit. Check that it supports compact summaries.");
    if (error.killed) throw pause("The audit coordinator timed out after 15 seconds.");
    if (error.code === 2 && error.stderr?.startsWith("audit-status:"))
      throw pause("The audit coordinator could not validate the recorded evidence. " + error.stderr.trim().slice(0, 500));
    if (error.code !== 1)
      throw pause("The audit coordinator could not run. Check Python 3 and the coordinator file (" + (error.code ?? error.signal) + ").");
    ({ stdout } = error);
    exitCode = 1;
  }
  try {
    const state = JSON.parse(stdout);
    if (state.project !== workspacePath) throw Error("Wrong workspace");
    const round = state.rounds.at(-1);
    const pass = state.status === "verified_local" && exitCode === 0;
    const fail = exitCode === 1 && ["needs_repair", "exhausted"].includes(state.status) &&
        round?.finished && (round.review?.decision === "revise" ||
          round.checks.some((check) => check.outcome === "failed" && Number.isInteger(check.exit_code) && check.exit_code !== 0));
    if (pass || fail) return {
      route: pass ? "pass" : "fail",
      state: state.status,
      round: round.number,
      checks: round.checks,
      review: round.review?.decision,
    };
    throw pause(`Audit status ${state.status} has no verified pass or recorded test failure to route on.`);
  } catch (error) {
    if (error.status) throw error;
    throw pause("The audit coordinator returned unreadable evidence.");
  }
}
