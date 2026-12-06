import { readFile } from "node:fs/promises";
import { apiBase } from "./public/provider-config.js";

const stepSchema = JSON.parse(await readFile(new URL("step-schema.json", import.meta.url), "utf8"));

export function skillOutcomeSchema(outcomes) {
  return {
    ...stepSchema,
    required: [...stepSchema.required, "outcome"],
    properties: { ...stepSchema.properties, outcome: { type: "string", enum: outcomes } },
  };
}

export function guardedRouteSchema(schema = stepSchema) {
  return {
    ...schema,
    required: [...schema.required, "blocker"],
    properties: { ...schema.properties, blocker: { type: "string" } },
  };
}

export function stepJsonInstructions(schema = stepSchema) {
  return "Return exactly one JSON object matching this schema. Use an empty files array when no files change.\n" +
    JSON.stringify(schema);
}

export function parseLocalReply(content) {
  try {
    return JSON.parse(
      content
        .trim()
        .replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i, "$1"),
    );
  } catch {
    throw Error(
      "The local model did not return the JSON required for this turn.",
    );
  }
}

export async function localReply(agent, prompt, signal, schema = stepSchema, captureMessages) {
  const base = apiBase(agent.localAddress);
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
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
          " from Skill-graph.",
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
        content: stepJsonInstructions(schema),
      },
      { role: "user", content: prompt },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "skill_step",
        strict: true,
        schema,
      },
    },
  };
  await captureMessages(body.messages, model);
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
  return parseLocalReply(content);
}
