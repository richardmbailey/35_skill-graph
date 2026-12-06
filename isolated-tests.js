import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const isolatedManifest = ".skill-graph-test.json";
const byteLimit = 8 * 1024 * 1024;

function portablePath(file) {
  return typeof file === "string" && file.length <= 240 && file.split("/").every((part) =>
    /^[a-zA-Z0-9._-]+$/.test(part) && ![".", "..", "node_modules"].includes(part));
}

export function prepareIsolatedTests(artifacts) {
  const manifest = artifacts.find(({ path }) => path === isolatedManifest);
  if (!manifest) return null;
  if (manifest.encoding !== "utf8" || typeof manifest.content !== "string" || manifest.content.length > 4096)
    throw Error("The isolated test manifest must be a UTF-8 JSON file of up to 4096 characters.");
  let plan;
  try { plan = JSON.parse(manifest.content); }
  catch { throw Error("The isolated test manifest contains invalid JSON."); }
  if (!plan || !Array.isArray(plan.files) || !plan.files.length || plan.files.length > 32 ||
      !plan.files.every(portablePath) || new Set(plan.files).size !== plan.files.length ||
      !plan.files.includes(plan.entry) || !/\.(cjs|mjs|js)$/.test(plan.entry))
    throw Error("The manifest must list up to 32 unique relative artifact paths and include a JavaScript test entry.");

  const digests = [];
  let size = 0;
  const files = plan.files.map((file) => {
    const matches = artifacts.filter(({ path }) => path === file);
    const artifact = matches[0];
    if (matches.length !== 1 || typeof artifact.content !== "string" || !["utf8", "base64"].includes(artifact.encoding))
      throw Error(`Return ${file} exactly once in the skill's files before running isolated tests.`);
    size += Buffer.byteLength(artifact.content);
    if (size > byteLimit) throw Error("The encoded isolated test bundle exceeds 8 MiB.");
    const bytes = Buffer.from(artifact.content, artifact.encoding);
    const content = bytes.toString("base64");
    if (artifact.encoding === "base64" && content !== artifact.content)
      throw Error(`The isolated test artifact ${file} contains invalid base64.`);
    digests.push({ path: file, sha256: createHash("sha256").update(bytes).digest("hex") });
    return { path: file, content };
  });
  for (const file of plan.files) {
    if (plan.files.some((other) => other.startsWith(file + "/")))
      throw Error(`The isolated test bundle uses ${file} as both a file and directory.`);
  }
  return { entry: plan.entry, files, digests };
}

function invokeDocker(binary, args, { input, timeout, signal }) {
  return new Promise((resolve) => {
    const child = execFile(binary, args, { env: { PATH: process.env.PATH }, signal, timeout, killSignal: "SIGKILL", maxBuffer: 256 * 1024 },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export async function runIsolatedTests(artifacts, signal) {
  signal.throwIfAborted();
  let bundle;
  try { bundle = prepareIsolatedTests(artifacts); }
  catch (error) { return { status: "blocked", message: error.message }; }
  if (!bundle) return { status: "not_requested", message: `The skill returned no ${isolatedManifest} file.` };

  const image = process.env.SKILL_GRAPH_ISOLATED_TEST_IMAGE ?? "";
  if (!/^sha256:[a-f0-9]{64}$/.test(image))
    return { status: "blocked", message: "Configure SKILL_GRAPH_ISOLATED_TEST_IMAGE with the installed test image ID." };

  const binary = process.env.SKILL_GRAPH_DOCKER_BIN || "docker";
  const socket = process.env.SKILL_GRAPH_DOCKER_SOCKET || "/var/run/docker.sock";
  if (!path.isAbsolute(socket)) return { status: "blocked", message: "The Docker socket must be an absolute local path." };
  const name = "skill-graph-test-" + randomUUID();
  const { files, entry, digests } = bundle;
  const config = await mkdtemp(path.join(tmpdir(), "skill-graph-docker-"));
  const daemon = ["--config", config, "--host", "unix://" + socket];
  let result;
  try {
    result = await invokeDocker(binary, [
      ...daemon, "run", "--rm", "-i", "--init", "--pull=never", "--name", name,
      "--network=none", "--read-only", "--user=pwuser", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--log-driver=none", "--memory=1g", "--cpus=1.5",
      "--pids-limit=192", "--shm-size=256m", "--tmpfs=/tmp:rw,nosuid,nodev,size=256m,mode=1777",
      "--env=HOME=/tmp", image,
    ], { input: JSON.stringify({ entry, files }), timeout: 120_000, signal });
    if (result.error?.killed || signal.aborted)
      await invokeDocker(binary, [...daemon, "rm", "--force", name], { timeout: 5_000 });
  } finally {
    await rm(config, { recursive: true, force: true });
  }
  signal.throwIfAborted();

  const exitCode = result.error ? (Number.isInteger(result.error.code) ? result.error.code : null) : 0;
  const identity = { entry, image, files: digests, exitCode };
  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").slice(-16_000);
  if (exitCode === 0) return { ...identity, status: "passed", message: `node --test ${entry} exited 0.`, output };
  if (exitCode === null || [125, 126, 127, 137].includes(exitCode))
    return { ...identity, status: "blocked", message: "The isolated test container could not complete. Check Docker, image availability, and resource limits.", output };
  return { ...identity, status: "failed", message: `node --test ${entry} exited ${exitCode}.`, output };
}
