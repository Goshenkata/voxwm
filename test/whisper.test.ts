import { describe, expect, it } from "vitest";
import { isPromptEcho, WhisperServerTranscriber } from "../src/stt/whisper-server.ts";

describe("WhisperServerTranscriber", () => {
  const sample = new Float32Array(160);

  function captureFetch(replyText = "  go to workspace 2  ") {
    let capturedUrl: URL | string | undefined;
    let capturedForm: FormData | undefined;
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      capturedUrl = input instanceof Request ? input.url : input;
      capturedForm = init?.body as FormData;
      return new Response(JSON.stringify({ text: replyText }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    return { fetchImpl, url: () => capturedUrl, form: () => capturedForm };
  }

  it("sends required fields and omits optional decoding fields when unset", async () => {
    const cap = captureFetch("open kitty");
    const transcriber = new WhisperServerTranscriber({
      url: "http://127.0.0.1:8178",
      language: "en",
      timeoutMs: 5_000,
      fetch: cap.fetchImpl,
    });

    const text = await transcriber.transcribe(sample);
    expect(text).toBe("open kitty");
    expect(String(cap.url())).toBe("http://127.0.0.1:8178/inference");

    const form = cap.form();
    expect(form?.get("file")).toBeInstanceOf(Blob);
    expect(form?.get("response_format")).toBe("json");
    expect(form?.get("temperature")).toBe("0.0");
    expect(form?.get("language")).toBe("en");
    expect(form?.has("prompt")).toBe(false);
    expect(form?.has("beam_size")).toBe(false);
    expect(form?.has("suppress_nst")).toBe(false);
    expect(form?.has("no_speech_thold")).toBe(false);
  });

  it("sends prompt, beam_size, suppress_nst and no_speech_thold when configured", async () => {
    const cap = captureFetch("  run npm test  ");
    const transcriber = new WhisperServerTranscriber({
      url: "http://127.0.0.1:8178",
      language: "en",
      prompt: "Voice commands for my Arch Linux desktop.",
      beamSize: 5,
      suppressNonSpeech: true,
      noSpeechThreshold: 0.6,
      timeoutMs: 5_000,
      fetch: cap.fetchImpl,
    });

    const text = await transcriber.transcribe(sample);
    expect(text).toBe("run npm test");

    const form = cap.form();
    expect(form?.get("prompt")).toBe("Voice commands for my Arch Linux desktop.");
    expect(form?.get("beam_size")).toBe("5");
    expect(form?.get("suppress_nst")).toBe("true");
    expect(form?.get("no_speech_thold")).toBe("0.6");
  });

  it("omits suppress_nst when suppressNonSpeech is false", async () => {
    const cap = captureFetch("hello");
    const transcriber = new WhisperServerTranscriber({
      url: "http://127.0.0.1:8178",
      language: "en",
      suppressNonSpeech: false,
      timeoutMs: 5_000,
      fetch: cap.fetchImpl,
    });

    await transcriber.transcribe(sample);
    expect(cap.form()?.has("suppress_nst")).toBe(false);
  });

  it("drops prompt-echo hallucinations while keeping real commands", async () => {
    const prompt = "Sway, workspace, Firefox, Chromium, VS Code, kitty, Antigravity, Ollama, Gemma";
    expect(
      isPromptEcho("Sway, workspace, Firefox, Chromium, VS Code, kitty, Antigravity.", prompt),
    ).toBe(true);
    expect(isPromptEcho("Open Firefox.", prompt)).toBe(false);
    expect(isPromptEcho("Go to workspace two.", prompt)).toBe(false);

    const cap = captureFetch(
      "Sway, workspace, Firefox, Chromium, VS Code, kitty, Antigravity, Ollama, Gemma.",
    );
    const transcriber = new WhisperServerTranscriber({
      url: "http://127.0.0.1:8178",
      language: "en",
      prompt,
      timeoutMs: 5_000,
      fetch: cap.fetchImpl,
    });
    expect(await transcriber.transcribe(sample)).toBe("");
  });

  it("retries without prompt when a prompt echo happens on real speech", async () => {
    const prompt = "Sway, workspace, Firefox, Chromium, VS Code, kitty, Antigravity, Ollama, Gemma";
    const promptsSent: (FormDataEntryValue | null)[] = [];
    let call = 0;
    const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
      const form = init?.body as FormData;
      promptsSent.push(form.get("prompt"));
      call++;
      const text =
        call === 1
          ? "Sway, workspace, Firefox, Chromium, VS Code, kitty, Antigravity."
          : "Close this video.";
      return new Response(JSON.stringify({ text }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const transcriber = new WhisperServerTranscriber({
      url: "http://127.0.0.1:8178",
      language: "en",
      prompt,
      timeoutMs: 5_000,
      fetch: fetchImpl,
    });
    expect(await transcriber.transcribe(sample)).toBe("Close this video.");
    expect(promptsSent).toEqual([prompt, null]);
  });

  it("posts to /warmup and /unload and ignores unsupported or offline endpoints", async () => {
    const called: { url: string; method?: string }[] = [];
    const transcriber = new WhisperServerTranscriber({
      url: "http://127.0.0.1:8178",
      language: "en",
      timeoutMs: 5_000,
      fetch: async (input, init) => {
        called.push({
          url: String(input instanceof Request ? input.url : input),
          ...(init?.method ? { method: init.method } : {}),
        });
        return new Response("Not Found", { status: 404 });
      },
    });
    await expect(transcriber.warmup()).resolves.toBeUndefined();
    await expect(transcriber.unload()).resolves.toBeUndefined();
    expect(called).toEqual([
      { url: "http://127.0.0.1:8178/warmup", method: "POST" },
      { url: "http://127.0.0.1:8178/unload", method: "POST" },
    ]);
  });
});
