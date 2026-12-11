// Optional browser regression test. Run with Playwright installed or provide PLAYWRIGHT_PATH.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || "playwright");
const dir = await mkdtemp(path.join(tmpdir(), "skill-browser-"));
let server, browser;
try {
  const files = (await readdir(".")).filter(name => name.endsWith(".js"));
  for (const file of [...files, "public", "package.json", "step-schema.json", "skills", "runtime"]) {
    await cp(file, path.join(dir, file), { recursive:true });
  }
  for (const [name, revision] of [["five-skill-software", 17], ["general-research", 12]]) {
    const dest = path.join(dir, "workflows", name);
    await mkdir(dest, { recursive:true });
    await cp("workflows/" + name + ".json", dest + ".json");
    await cp("workflows/" + name + "/" + revision + ".json", path.join(dest, revision + ".json"));
  }
  await symlink(path.resolve("node_modules"), path.join(dir, "node_modules"));
  const cli = path.join(dir, "unexpected-cli");
  await writeFile(cli, "#!/bin/sh\ntouch '" + path.join(dir, "called") + "'\nexit 1\n", { mode:0o700 });
  server = spawn(process.execPath, ["server.js"], {
    cwd:dir, stdio:["ignore","pipe","inherit"], env:{ ...process.env, HOST:"127.0.0.1", PORT:"0", CODEX_BIN:cli },
  });
  const lines = createInterface({input:server.stdout});
  const line = await Promise.race([once(lines,"line").then(([line]) => line),
    once(server,"exit").then(() => { throw Error("Test server stopped"); })]);
  const base = "http://127.0.0.1:" + line.match(/\d+$/)[0];
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  const page = await browser.newPage({viewport:{width:1540,height:1020}});
  page.setDefaultTimeout(7000);
  const errors = [], submissions = [], dialogs = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => {
    dialogs.push(dialog.message());
    return dialog.dismiss();
  });
  await page.route("**/*", route => route.request().url().startsWith(base+"/") ? route.continue() : route.abort());
  await page.route("**/api/sessions", route => {
    submissions.push(route.request().postDataJSON());
    return route.fulfill({status:409,json:{error:"Test stopped before dispatch."}});
  });
  const element = selector => page.locator(selector);
  const click = selector => element(selector).click();
  await page.goto(base);
  const { version } = JSON.parse(await readFile("package.json"));
  assert.ok((await element("footer").textContent()).includes("v" + version));
  await click("#workflowsTab");
  await click('#savedWorkflows button[data-id="general-research"]');
  await element("#canvasTitle").getByText("General Research").waitFor();
  await click("#openOptions");
  const budget = page.getByLabel(/Investigation batches/);
  assert.equal(await budget.inputValue(), "3");
  await budget.fill("1");
  await click("#optionsForm .apply");
  await click("#saveWorkflow");
  await element("#workflowMessage").getByText(/revision 13/i).waitFor();
  await click('#savedWorkflows button[data-id="five-skill-software"]');
  await element("#canvasTitle").getByText("Simple software workflow").waitFor();
  const first = element('.node[aria-label="rb-create-implementation-plan skill"]');
  const second = element('.node[aria-label="rb-implement-with-tests skill"]');
  await first.click();
  for (const method of ["mouse","keyboard"]) {
    const switchTo = node => method === "mouse" ? node.click() : node.press("Enter");
    const text = "New directions via " + method;
    await element("#prompt").fill(text);
    await switchTo(second);
    assert.equal(await element("#name").inputValue(), "rb-implement-with-tests");
    await switchTo(first);
    assert.equal(await element("#prompt").inputValue(), text);
    assert.match(await element("#workflowMessage").textContent(), /Unsaved changes/);
    const old = await element("#requiredFiles").inputValue();
    await element("#requiredFiles").fill("../invalid");
    await switchTo(second);
    assert.equal(await element("#requiredFiles").inputValue(), "../invalid");
    assert.equal(await element("#requiredFiles:focus").count(), 1);
    await element("#requiredFiles").fill(old);
    await click("#editGoal");
    await first.click();
    assert.equal(await element("#prompt").inputValue(), text);
  }
  await click("#openOptions");
  await element("input[name=globalProvider][value=local]").check();
  await click("#optionsForm .apply");
  await click("#editGoal");
  await element("#initialText").fill("Local fixture brief.");
  await click("#play");
  assert.match(await element("#logs").textContent(), /Local model cannot provide file access/);
  assert.deepEqual(submissions, []);
  const review = page.waitForResponse(base+"/api/workflow-review");
  await click("#openWorkflowReview");
  assert.match((await (await review).json()).notice, /local/i);
  await assert.rejects(readFile(path.join(dir,"called")), {code:"ENOENT"});
  const original = await page.request.get(base+"/api/workflows/five-skill-software").then(r=>r.json());
  const archived = {flow:{...original.flow, goal:"Earlier standard Codex run"},history:[]};
  await page.route("**/api/sessions/earlier", route => route.fulfill({json:archived}));
  await page.route("**/api/step", route => {
    submissions.push(route.request().postDataJSON());
    return route.fulfill({status:409,json:{error:"Unexpected step"}});
  });
  await page.goto(base+"/?resume=earlier");
  await click("#play");
  await element("#status").getByText("Resume cancelled").waitFor();
  assert.match(dialogs.at(-1), /standard Codex/);
  assert.deepEqual(submissions, []);
  const saved = await page.request.get(base+"/api/workflows/general-research").then(r=>r.json());
  assert.equal(saved.flow.visitLimits.find(l => l.steps.includes("conduct")).max, 1);
  assert.deepEqual(errors, []);
  console.log("Chromium passed editor, local provider, workflow review, release and saved allowance checks.");
} finally {
  await browser?.close();
  if (server && server.exitCode === null && server.signalCode === null) {
    const closed = once(server,"close");
    server.kill();
    await closed;
  }
  await rm(dir, { recursive:true, force:true });
}
