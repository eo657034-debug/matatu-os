import { env } from "../../config/env.js";

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export type Turn =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; calls: ToolCall[] }
  | { role: "tool"; id: string; name: string; content: string };

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ProviderReply {
  text: string;
  calls: ToolCall[];
}

const REQUEST_TIMEOUT_MS = 25_000;
const OPENAI_BASE = "https://api.openai.com/v1";
const ANTHROPIC_BASE = "https://api.anthropic.com/v1";
const ANTHROPIC_VERSION = "2023-06-01";

export function assistantConfigured(): boolean {
  return env.AI_PROVIDER !== "none" && Boolean(env.AI_API_KEY && env.AI_MODEL);
}

async function postJson(url: string, body: unknown, headers: Record<string, string>): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!response.ok) {
      // Provider error bodies can echo the request; surface only the status.
      throw new Error(`Assistant provider request failed (HTTP ${response.status})`);
    }
    return await response.json();
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new Error("Assistant provider timed out");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function parseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function completeOpenAi(system: string, turns: Turn[], tools: ToolSpec[]): Promise<ProviderReply> {
  const messages: unknown[] = [{ role: "system", content: system }];
  for (const turn of turns) {
    if (turn.role === "user") messages.push({ role: "user", content: turn.text });
    else if (turn.role === "assistant") {
      messages.push({
        role: "assistant",
        content: turn.text || null,
        tool_calls: turn.calls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.input) }
        }))
      });
    } else {
      messages.push({ role: "tool", tool_call_id: turn.id, content: turn.content });
    }
  }

  const payload = await postJson(
    `${env.AI_BASE_URL?.replace(/\/$/, "") ?? OPENAI_BASE}/chat/completions`,
    {
      model: env.AI_MODEL,
      messages,
      tools: tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } })),
      tool_choice: "auto",
      temperature: 0.2
    },
    { Authorization: `Bearer ${env.AI_API_KEY}` }
  ) as {
    choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }>;
  };

  const message = payload.choices?.[0]?.message;
  const calls: ToolCall[] = (message?.tool_calls ?? [])
    .filter((call) => call.function?.name)
    .map((call, index) => ({
      id: call.id ?? `call_${index}`,
      name: call.function!.name!,
      input: parseArguments(call.function?.arguments ?? "{}")
    }));
  return { text: (message?.content ?? "").trim(), calls };
}

async function completeAnthropic(system: string, turns: Turn[], tools: ToolSpec[]): Promise<ProviderReply> {
  const messages: Array<{ role: "user" | "assistant"; content: unknown[] }> = [];
  for (const turn of turns) {
    if (turn.role === "user") {
      messages.push({ role: "user", content: [{ type: "text", text: turn.text }] });
    } else if (turn.role === "assistant") {
      const content: unknown[] = [];
      if (turn.text) content.push({ type: "text", text: turn.text });
      for (const call of turn.calls) content.push({ type: "tool_use", id: call.id, name: call.name, input: call.input });
      if (content.length) messages.push({ role: "assistant", content });
    } else {
      // Anthropic expects tool results in a user turn; several results for the
      // same round must share one message.
      const block = { type: "tool_result", tool_use_id: turn.id, content: turn.content };
      const last = messages[messages.length - 1];
      if (last && last.role === "user" && last.content.every((item) => (item as { type?: string }).type === "tool_result")) {
        last.content.push(block);
      } else {
        messages.push({ role: "user", content: [block] });
      }
    }
  }

  const payload = await postJson(
    `${env.AI_BASE_URL?.replace(/\/$/, "") ?? ANTHROPIC_BASE}/messages`,
    {
      model: env.AI_MODEL,
      max_tokens: 1200,
      temperature: 0.2,
      system,
      messages,
      tools: tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }))
    },
    { "x-api-key": env.AI_API_KEY!, "anthropic-version": ANTHROPIC_VERSION }
  ) as { content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }> };

  const text = (payload.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n").trim();
  const calls = (payload.content ?? [])
    .filter((block) => block.type === "tool_use" && block.name)
    .map((block, index) => ({ id: block.id ?? `call_${index}`, name: block.name!, input: block.input ?? {} }));
  return { text, calls };
}

/** One model round-trip. Never logs prompts, outputs, or the API key. */
export async function completeTurn(system: string, turns: Turn[], tools: ToolSpec[]): Promise<ProviderReply> {
  if (!assistantConfigured()) throw new Error("The assistant is not configured");
  return env.AI_PROVIDER === "anthropic"
    ? completeAnthropic(system, turns, tools)
    : completeOpenAi(system, turns, tools);
}
