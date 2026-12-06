const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

try {
  const { entry, files } = JSON.parse(fs.readFileSync(0, "utf8"));
  const workspace = fs.mkdtempSync("/tmp/skill-graph-");
  for (const file of files) {
    const destination = path.join(workspace, file.path);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, Buffer.from(file.content, "base64"), { flag: "wx" });
  }
  fs.symlinkSync("/opt/skill-graph/node_modules", path.join(workspace, "node_modules"), "dir");

  const test = spawnSync(process.execPath, ["--test", path.join(workspace, entry)], {
    cwd: workspace,
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 90_000,
    killSignal: "SIGKILL",
  });
  if (test.error) throw test.error;
  if (test.signal) throw Error(`Test process ended with ${test.signal}.`);
  process.exitCode = test.status ?? 125;
} catch (error) {
  console.error(`Isolated runtime: ${error.message}`);
  process.exitCode = 125;
}
