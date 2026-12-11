import { writeFileSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { acquireDirectoryLock } from "./skill-library.js";
import { readRun, recordRunFailure } from "./sessions.js";

const busyMessage = "A step is already running or stopping. Try again after it exits.";
const lockFolder = dir => path.join(dir, ".step-locks");

// The server can disappear before its detached workers. Register each process
// group before writing its prompt, separately from the server's own ticket.
export function registerWorker(dir, pid) {
  if (!dir || !pid) return;
  const file = path.join(lockFolder(dir), "worker-" + pid);
  writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  return () => rm(file, { force: true });
}

async function checkInterruptedWorkers(dir, directory) {
  const workers = (await readdir(directory)).filter(name => /^worker-[1-9]\d*$/.test(name));
  if (!workers.length) return;
  for (const worker of workers) {
    const pid = Number(worker.slice("worker-".length));
    try {
      process.kill(process.platform === "win32" ? pid : -pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") continue;
      if (error.code !== "EPERM") throw error;
    }
    throw Object.assign(Error(busyMessage), { status: 409 });
  }
  const { history } = await readRun(dir, { checkReplay: false });
  await recordRunFailure(dir, history.length + 1,
    "The previous server stopped during this step. Check the workspace for partial changes.", "interrupted");
  await Promise.all(workers.map(worker => rm(path.join(directory, worker), { force:true })));
}

export async function withSessionLock(dir, res, operation) {
  const controller = new AbortController();
  const stop = () => { if (!res.writableEnded) controller.abort(); };
  res.once("close", stop);
  if (res.destroyed) stop();
  const directory = lockFolder(dir);
  let release;
  try {
    await mkdir(directory, { recursive:true });
    release = await acquireDirectoryLock(directory, { busyMessage });
    await checkInterruptedWorkers(dir, directory);
    controller.signal.throwIfAborted();
    return await operation(controller.signal);
  } finally {
    res.removeListener("close", stop);
    await release?.();
  }
}
