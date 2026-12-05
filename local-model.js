import { readFile } from "node:fs/promises";
import { apiBase } from "./public/provider-config.js";

const schemas = new Map();
for (const file of ["turn-schema.json", "board-check-schema.json"]) {
  schemas.set(
    file,
    JSON.parse(await readFile(new URL(file, import.meta.url), "utf8")),
  );
}

export async function localReply(agent, prompt, signal, schemaFile) {
  const base = apiBase(agent.localAddress);
  const schema = schemas.get(schemaFile);
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
  async function request(route, body) {
    try {
      return await fetch(new URL(route, base), {
        method: body ? "POST" : "GET",
        redirect: "error",
        signal: requestSignal,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      if (requestSignal.aborted) throw requestSignal.reason;
      throw Error(
        "Cannot reach the local model server at " +
          base +
          " from Agent Arcade.",
      );
    }
  }
  let model = agent.localModel?.trim();
  if (!model) {
    const response = await request("models");
    if (response.ok)
      model = (await response.json()).data?.find(
        (item) => typeof item.id === "string" && item.id,
      )?.id;
    if (!model)
      throw Error(
        "Enter a model ID in the provider settings, or load a model on the local server.",
      );
  }
  const body = {
    model,
    messages: [
      {
        role: "system",
        content:
          "Return exactly one JSON object matching this schema. Use empty arrays and an empty boardPost when appropriate.\n" +
          JSON.stringify(schema),
      },
      { role: "user", content: prompt },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: schemaFile === "turn-schema.json" ? "agent_turn" : "board_check",
        strict: true,
        schema,
      },
    },
  };
  let response = await request("chat/completions", body);
  if (!response.ok) {
    const details = (await response.text()).slice(0, 1000);
    if (
      [400, 422, 501].includes(response.status) &&
      /response.format|json.schema|structured.output|grammar/i.test(details)
    ) {
      delete body.response_format;
      response = await request("chat/completions", body);
    } else {
      throw Error(
        "Local model server returned HTTP " +
          response.status +
          " for " +
          model +
          ". " +
          details,
      );
    }
  }
  if (!response.ok)
    throw Error(
      "Local model server returned HTTP " +
        response.status +
        " for " +
        model +
        ".",
    );
  const content = (await response.json()).choices?.[0]?.message?.content;
  let reply;
  try {
    reply = JSON.parse(
      content
        .trim()
        .replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i, "$1"),
    );
  } catch {
    throw Error(
      "The local model did not return the JSON required for this turn.",
    );
  }
  if (
    typeof reply?.boardPost !== "string" ||
    !Array.isArray(reply.rememberNotices) ||
    !reply.rememberNotices.every(Number.isInteger) ||
    (schemaFile === "turn-schema.json" &&
      (typeof reply.message !== "string" ||
        !reply.message.trim() ||
        !Array.isArray(reply.files)))
  ) {
    throw Error("The local model response is missing required turn fields.");
  }
  return reply;
}
