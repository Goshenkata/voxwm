/**
 * A small client for Ollama's /api/chat with structured output (`format` takes a JSON schema and
 * Ollama constrains generation to it, so replies always parse) and /api/embed.
 */
import { z } from "zod";

export interface ChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
  /** Base64 images, for vision models. */
  readonly images?: readonly string[];
}

export interface ChatRequest {
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  readonly format?: object;
  readonly think?: boolean | undefined;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly contextLength?: number | undefined;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
}

const Reply = z.object({ message: z.object({ content: z.string() }) });
const Embeddings = z.object({ embeddings: z.array(z.array(z.number())) });

export class OllamaClient {
  readonly #url: string;
  readonly #keepAlive: string;

  constructor(url: string, keepAlive: string) {
    this.#url = url;
    this.#keepAlive = keepAlive;
  }

  async chat(request: ChatRequest): Promise<string> {
    const timeout = AbortSignal.timeout(request.timeoutMs);
    const response = await fetch(new URL("/api/chat", this.#url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
      body: JSON.stringify({
        model: request.model,
        messages: request.messages,
        stream: false,
        keep_alive: this.#keepAlive,
        ...(request.format ? { format: request.format } : {}),
        ...(request.think === undefined ? {} : { think: request.think }),
        options: {
          temperature: request.temperature ?? 0,
          ...(request.maxTokens ? { num_predict: request.maxTokens } : {}),
          ...(request.contextLength ? { num_ctx: request.contextLength } : {}),
        },
      }),
    });
    if (!response.ok) {
      throw new Error(
        `Ollama returned ${response.status}: ${(await response.text()).slice(0, 300)}`,
      );
    }
    return Reply.parse(await response.json()).message.content;
  }

  /** Loads a model ahead of use. `contextLength` must match later requests, or Ollama reloads it. */
  async load(
    model: string,
    { contextLength, timeoutMs }: { contextLength?: number | undefined; timeoutMs: number },
  ): Promise<void> {
    await this.#memory(
      {
        model,
        keep_alive: this.#keepAlive,
        ...(contextLength ? { options: { num_ctx: contextLength } } : {}),
      },
      timeoutMs,
    );
  }

  /** Frees a model's memory once its running requests finish; does nothing if it isn't loaded. */
  async unload(model: string, { timeoutMs }: { timeoutMs: number }): Promise<void> {
    await this.#memory({ model, keep_alive: 0 }, timeoutMs);
  }

  /** /api/generate without a prompt only loads or unloads the model. */
  async #memory(body: object, timeoutMs: number): Promise<void> {
    const response = await fetch(new URL("/api/generate", this.#url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ ...body, stream: false }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Ollama returned ${response.status}: ${text.slice(0, 300)}`);
  }

  /** One embedding vector per input, from /api/embed. */
  async embed(
    model: string,
    input: readonly string[],
    { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs: number },
  ): Promise<number[][]> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(new URL("/api/embed", this.#url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: JSON.stringify({ model, input, keep_alive: this.#keepAlive }),
    });
    if (!response.ok) {
      throw new Error(
        `Ollama returned ${response.status}: ${(await response.text()).slice(0, 300)}`,
      );
    }
    return Embeddings.parse(await response.json()).embeddings;
  }

  /** Asks for JSON matching `schema` and validates it; retries once with the validation error. */
  async structured<T>(schema: z.ZodType<T>, request: Omit<ChatRequest, "format">): Promise<T> {
    const format = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
    let messages = [...request.messages];
    let lastError = "";
    let lastContent = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const content = await this.chat({ ...request, messages, format });
      const result = schema.safeParse(safeJson(content));
      if (result.success) return result.data;
      lastError = z.prettifyError(result.error);
      lastContent = content;
      messages = [
        ...messages,
        { role: "assistant", content },
        { role: "user", content: `That reply was invalid:\n${lastError}\nReply again, corrected.` },
      ];
    }
    throw new Error(
      `model gave invalid output twice: ${lastError}\nlast reply: ${lastContent.slice(0, 300)}`,
    );
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
