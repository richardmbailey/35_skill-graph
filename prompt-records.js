import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { codexRequest } from "./skill-catalog.js";

export async function writePrompt(dir, number, record, id = Date.now() + "-" + randomUUID()) {
  const folder = path.join(dir, "prompts", String(number));
  await mkdir(folder, { recursive: true });
  const draft = path.join(folder, "." + id + ".tmp");
  try {
    await writeFile(draft, JSON.stringify(record, null, 2) + "\n");
    await rename(draft, path.join(folder, id + ".json"));
  } finally {
    await rm(draft, { force: true });
  }
  return id;
}

async function entries(folder) {
  try {
    return await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export async function promptFiles(dir, number) {
  const folder = path.join(dir, "prompts", String(number));
  return (await entries(folder))
    .filter((entry) => entry.isFile() && /^\d+-[a-f0-9-]{36}\.json$/.test(entry.name))
    .map((entry) => path.join(folder, entry.name))
    .sort();
}

export async function archivedPromptFiles(dir) {
  const steps = (await entries(path.join(dir, "prompts")))
    .filter((entry) => entry.isDirectory() && /^\d{1,4}$/.test(entry.name));
  return (await Promise.all(steps.map((entry) => promptFiles(dir, entry.name)))).flat();
}

export async function readPrompts(dir, number) {
  return Promise.all((await promptFiles(dir, number)).map(async (file) => JSON.parse(await readFile(file, "utf8"))));
}

export async function codexSkillMessages(cwd, threadId, prompt, local = false) {
  const result = await codexRequest(cwd, "thread/read", { threadId, includeTurns: false }, local);
  const transcript = result?.thread?.path;
  if (!transcript || !path.isAbsolute(transcript) || !transcript.endsWith(".jsonl")) return [];
  const input = createReadStream(transcript, "utf8");
  const lines = createInterface({ input, crlfDelay: Infinity });
  let currentTurn;
  let matchedTurn;
  let skills = [];
  for await (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const { payload } = record;
    if (record.type === "event_msg" && payload?.type === "task_started") currentTurn = payload.turn_id;
    if (record.type !== "response_item" || payload?.type !== "message" || payload.role !== "user") continue;
    const text = payload.content?.find((item) => item.type === "input_text")?.text;
    const turn = payload.internal_chat_message_metadata_passthrough?.turn_id ?? currentTurn;
    if (text === prompt && turn) {
      matchedTurn = turn;
      skills = [];
    } else if (matchedTurn && turn === matchedTurn && text?.startsWith("<skill>\n") && text.endsWith("</skill>")) {
      skills.push(text);
    }
  }
  return skills;
}
