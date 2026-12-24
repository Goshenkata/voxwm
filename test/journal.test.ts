import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { Executor } from "../src/actions/executor.ts";
import { actionHandlers } from "../src/actions/handlers.ts";
import type { AudioSource } from "../src/audio/types.ts";
import { FRAME_SAMPLES } from "../src/audio/types.ts";
import { EXAMPLE_CONFIG, parseConfig } from "../src/config/load.ts";
import type { Config } from "../src/config/schema.ts";
import { createLogger } from "../src/daemon/compose.ts";
import { VoxDaemon } from "../src/daemon/daemon.ts";
import { IntentRouter } from "../src/intent/router.ts";
import { BUILTIN_RULES, RuleResolver } from "../src/intent/rules.ts";
import type { Resolver } from "../src/intent/types.ts";
import { SilentNotifier } from "../src/ui/notifier.ts";
import {
  createJournalSink,
  formatJournalLine,
  type JournalSink,
  pinoLevelToSyslog,
} from "../src/util/journal.ts";
import { fakeApps, fakeBrowser, fakeDesktop, fakeSessions } from "./helpers.ts";

function memoryStream() {
  const lines: string[] = [];
  let buf = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        if (line) lines.push(line);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
      }
      callback();
    },
  });
  const records = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { stream, lines, records };
}

async function baseConfig(overrides: Record<string, unknown> = {}): Promise<Config> {
  const raw = parse(await readFile(EXAMPLE_CONFIG, "utf8")) as Record<string, unknown>;
  return parseConfig({ ...raw, ...overrides });
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

describe("journald formatting", () => {
  it("maps Pino numeric levels to RFC 5424 syslog priorities", () => {
    expect(pinoLevelToSyslog(10)).toBe(7); // trace -> debug
    expect(pinoLevelToSyslog(20)).toBe(7); // debug -> debug
    expect(pinoLevelToSyslog(30)).toBe(6); // info -> info
    expect(pinoLevelToSyslog(40)).toBe(4); // warn -> warning
    expect(pinoLevelToSyslog(50)).toBe(3); // error -> err
    expect(pinoLevelToSyslog(60)).toBe(2); // fatal -> crit
  });

  it("formats Pino JSON lines with syslog prefix and omits journald-native metadata", () => {
    const line = JSON.stringify({
      level: 30,
      time: 1797768414964,
      pid: 1234,
      hostname: "arch",
      target: "Antigravity",
      app: "antigravity-app",
      workspace: "2",
      msg: "handed off",
    });
    expect(formatJournalLine(line)).toBe(
      '<6>handed off target="Antigravity" app="antigravity-app" workspace="2"',
    );
  });

  it("formats req ids unquoted so journalctl grep req=<id> matches", () => {
    const line = JSON.stringify({
      level: 30,
      req: "ab12cd",
      raw: "go to workspace 2",
      audioMs: 1200,
      ms: 115,
      msg: "heard",
    });
    expect(formatJournalLine(line)).toBe(
      '<6>heard req=ab12cd raw="go to workspace 2" audioMs=1200 ms=115',
    );
  });

  it("flattens embedded newlines and falls back safely for non-JSON lines", () => {
    const errLine = JSON.stringify({
      level: 50,
      msg: "command failed\nline 2",
      detail: "a\nb",
    });
    expect(formatJournalLine(errLine)).toBe('<3>command failed line 2 detail="a\\nb"');
    expect(formatJournalLine("plain text line")).toBe("<6>plain text line");
    expect(formatJournalLine("   ")).toBe("");
  });
});

describe("createJournalSink", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("pipes Pino logs through the configured sink process and flushes on close", async () => {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-journal-"));
    dirs.push(dir);
    const outFile = join(dir, "captured.log");
    const sink = createJournalSink({
      command: process.execPath,
      args: [
        "-e",
        `const fs = require("node:fs"); const chunks = []; process.stdin.on("data", c => chunks.push(c)); process.stdin.on("end", () => fs.writeFileSync(${JSON.stringify(outFile)}, Buffer.concat(chunks)));`,
      ],
    });
    const log = pino({ level: "debug" }, sink.stream);
    log.info({ raw: "Go to workspace 1.", addressed: false, ms: 120 }, "heard");
    log.warn({ text: "unknown" }, "command failed");
    await sink.close();

    const captured = (await readFile(outFile, "utf8")).trim().split("\n");
    expect(captured).toEqual([
      '<6>heard raw="Go to workspace 1." addressed=false ms=120',
      '<4>command failed text="unknown"',
    ]);
  });

  it("degrades silently when systemd-cat is missing", async () => {
    const sink = createJournalSink({ command: "/nonexistent/voxwm-systemd-cat" });
    const log = pino({ level: "info" }, sink.stream);
    log.info("should not throw");
    await expect(sink.close()).resolves.toBeUndefined();
  });
});

describe("createLogger destination choice", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const makeJournalFactory = () => {
    const mem = memoryStream();
    const calls: string[] = [];
    const createJournal = (identifier: string): JournalSink => {
      calls.push(identifier);
      return { stream: mem.stream, close: async () => {} };
    };
    return { mem, calls, createJournal };
  };

  it("writes only to journald when log.journal is true and log.file is unset", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "voxwm-log-"));
    dirs.push(stateDir);
    const journal = makeJournalFactory();
    const config = await baseConfig({
      log: { level: "info", journal: true, journal_identifier: "voxwm-test" },
    });

    const handle = await createLogger(config, false, {
      createJournal: journal.createJournal,
      stateDir: () => stateDir,
    });
    handle.log.info("journal only");
    await handle.close();

    expect(journal.calls).toEqual(["voxwm-test"]);
    expect(journal.mem.records().map((r) => r.msg)).toEqual(["journal only"]);
    expect(await exists(join(stateDir, "daemon.log"))).toBe(false);
  });

  it("writes to both journald and file when log.journal is true and log.file is explicit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-log-"));
    dirs.push(dir);
    const customFile = join(dir, "custom.log");
    const journal = makeJournalFactory();
    const config = await baseConfig({
      log: { level: "info", journal: true, file: customFile },
    });

    const handle = await createLogger(config, false, {
      createJournal: journal.createJournal,
      stateDir: () => dir,
    });
    handle.log.info("both destinations");
    await handle.close();

    expect(journal.mem.records().map((r) => r.msg)).toEqual(["both destinations"]);
    const fileLines = (await readFile(customFile, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(fileLines.map((r) => r.msg)).toEqual(["both destinations"]);
    expect(await exists(join(dir, "daemon.log"))).toBe(false);
  });

  it("writes only to daemon.log when log.journal is false and log.file is unset", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "voxwm-log-"));
    dirs.push(stateDir);
    const journal = makeJournalFactory();
    const config = await baseConfig({ log: { level: "info", journal: false } });

    const handle = await createLogger(config, false, {
      createJournal: journal.createJournal,
      stateDir: () => stateDir,
    });
    handle.log.info("file fallback");
    await handle.close();

    expect(journal.calls).toEqual([]);
    const daemonLog = join(stateDir, "daemon.log");
    expect(await exists(daemonLog)).toBe(true);
    const fileLines = (await readFile(daemonLog, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(fileLines.map((r) => r.msg)).toEqual(["file fallback"]);
  });

  it("writes only to stderr in foreground mode", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "voxwm-log-"));
    dirs.push(stateDir);
    const journal = makeJournalFactory();
    const stderr = memoryStream();
    const config = await baseConfig({
      log: { level: "info", journal: true, file: join(stateDir, "explicit.log") },
    });

    const handle = await createLogger(config, true, {
      createJournal: journal.createJournal,
      stateDir: () => stateDir,
      stderr: stderr.stream,
    });
    handle.log.info("foreground line");
    await handle.close();

    expect(journal.calls).toEqual([]);
    expect(stderr.records().map((r) => r.msg)).toEqual(["foreground line"]);
    expect(await exists(join(stateDir, "explicit.log"))).toBe(false);
    expect(await exists(join(stateDir, "daemon.log"))).toBe(false);
  });
});

describe("daemon request logging", () => {
  async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for log condition");
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async function buildDaemon(options: {
    transcripts?: string[];
    resolvers?: Resolver[];
    probs?: number[];
  }) {
    const mem = memoryStream();
    const log = pino({ level: "info" }, mem.stream);
    const raw = parse(await readFile(EXAMPLE_CONFIG, "utf8")) as Record<string, unknown>;
    const config = parseConfig({
      ...raw,
      vad: {
        ...(raw.vad as Record<string, unknown>),
        min_speech_ms: 64,
        min_silence_ms: 96,
        pre_roll_ms: 32,
        post_roll_ms: 32,
        min_peak_rms: 0, // the test audio is silent
      },
      ui: { notify: false, message_ms: 50, listen_on_start: false },
    });
    const { desktop } = fakeDesktop();
    const { apps } = fakeApps();
    const { browser } = fakeBrowser();
    const { sessions } = fakeSessions();
    const probs = [...(options.probs ?? [])];
    const frame = new Float32Array(FRAME_SAMPLES);
    const audio: AudioSource = {
      open: () => ({
        frames: (async function* () {
          for (let i = 0; i < probs.length; i++) yield frame;
        })(),
        close: async () => {},
      }),
    };
    let probIndex = 0;
    const transcripts = [...(options.transcripts ?? [])];
    const daemon = new VoxDaemon({
      config,
      desktop,
      audio,
      vad: {
        probability: async () => probs[probIndex++] ?? 0,
        reset: () => {},
      },
      transcriber: {
        transcribe: async () => transcripts.shift() ?? "",
      },
      router: new IntentRouter(options.resolvers ?? [new RuleResolver(BUILTIN_RULES)]),
      voice: { voiceTarget: async () => undefined },
      apps,
      browser,
      sessions,
      notifier: new SilentNotifier(),
      log,
      createExecutor: (confirm) =>
        new Executor({
          desktop,
          apps,
          locator: { locate: async () => ({ x: 1, y: 1 }) },
          browser,
          sessions,
          handlers: actionHandlers,
          policy: { confirm: "never", terminals: ["kitty"] },
          confirm,
          notify: () => {},
          launchWaitMs: 0,
        }),
    });
    return { daemon, mem };
  }

  it("correlates heard -> running -> done with one req id and logs audioMs", async () => {
    // 10 speech frames (~320 ms) + 6 silence frames (~192 ms > 96 ms) -> one utterance
    const probs = [...Array(10).fill(0.9), ...Array(6).fill(0.0)];
    const { daemon, mem } = await buildDaemon({
      transcripts: ["go to workspace 2"],
      probs,
    });
    await daemon.startListening();
    await waitFor(() => mem.records().some((r) => r.msg === "done"));
    await daemon.shutdown();

    const recs = mem.records();
    const heard = recs.find((r) => r.msg === "heard");
    const running = recs.find((r) => r.msg === "running");
    const done = recs.find((r) => r.msg === "done");

    expect(heard).toBeDefined();
    expect(heard?.req).toMatch(/^[0-9a-f]{6}$/);
    expect(typeof heard?.audioMs).toBe("number");
    expect(heard?.audioMs as number).toBeGreaterThan(0);
    expect(typeof heard?.ms).toBe("number");
    expect(running?.req).toBe(heard?.req);
    expect(done?.req).toBe(heard?.req);
  });

  it("logs ignored noise at info level with raw text and the same req id", async () => {
    const probs = [...Array(10).fill(0.9), ...Array(6).fill(0.0)];
    const { daemon, mem } = await buildDaemon({
      transcripts: ["..."],
      probs,
    });
    await daemon.startListening();
    await waitFor(() => mem.records().some((r) => r.msg === "ignored noise"));
    await daemon.shutdown();

    const recs = mem.records();
    const heard = recs.find((r) => r.msg === "heard");
    const noise = recs.find((r) => r.msg === "ignored noise");

    expect(noise).toBeDefined();
    expect(noise?.level).toBe(30); // info
    expect(noise?.raw).toBe("...");
    expect(noise?.req).toBe(heard?.req);
    expect(
      Object.keys(noise ?? {}).filter(
        (k) => !["level", "time", "pid", "hostname", "msg", "req"].includes(k),
      ),
    ).toEqual(["raw"]);
  });

  it("logs failing step action + error and carries distinct req ids across requests", async () => {
    const failRule: Resolver = {
      name: "fail-rule",
      resolve: async (utterance) =>
        utterance.text === "close gimp"
          ? {
              kind: "plan",
              plan: {
                origin: "rule",
                request: utterance.raw,
                steps: [{ action: "window", op: "close", window: "gimp" }],
              },
            }
          : undefined,
    };
    const { daemon, mem } = await buildDaemon({
      resolvers: [failRule, new RuleResolver(BUILTIN_RULES)],
    });
    const firstResult = await daemon.handle({ cmd: "run", text: "close gimp" });
    const secondResult = await daemon.handle({ cmd: "run", text: "go to workspace 2" });
    await daemon.shutdown();

    expect(firstResult).toMatch(/^failed:/);
    expect(secondResult).toMatch(/^done:/);

    const recs = mem.records();
    const stepFailed = recs.find((r) => r.msg === "step failed");
    const cmdFailed = recs.find((r) => r.msg === "command failed");
    const secondDone = recs.find((r) => r.msg === "done");

    expect(stepFailed).toMatchObject({
      action: "window",
      round: 1,
    });
    expect(typeof stepFailed?.error).toBe("string");
    expect(stepFailed?.error as string).toMatch(/no open window/);
    expect(cmdFailed?.req).toBe(stepFailed?.req);
    expect(cmdFailed?.error as string).toMatch(/no open window/);
    expect(secondDone?.req).toBeDefined();
    expect(secondDone?.req).not.toBe(stepFailed?.req);
  });

  it("includes the planner's last check on not finished, without dumping the view", async () => {
    let calls = 0;
    const planner: Resolver = {
      name: "planner",
      resolve: async (utterance) => {
        calls++;
        return {
          kind: "plan",
          plan: {
            origin: "planner",
            request: utterance.raw,
            steps: [{ action: "window", op: "close", window: "nonexistent" }],
            check: calls === 1 ? "first check" : "still no matching window",
            continues: true,
          },
        };
      },
    };
    const { daemon, mem } = await buildDaemon({ resolvers: [planner] });
    const result = await daemon.handle({ cmd: "run", text: "close nonexistent" });
    await daemon.shutdown();

    expect(result).toMatch(/^gave up:/);
    const recs = mem.records();
    const stepFails = recs.filter((r) => r.msg === "step failed");
    const roundChecks = recs.filter((r) => r.msg === "round checked");
    const notFinished = recs.find((r) => r.msg === "not finished");

    expect(stepFails).toHaveLength(2);
    expect(roundChecks).toHaveLength(2);
    expect(notFinished).toBeDefined();
    expect(notFinished?.check).toBe("still no matching window");
    expect(notFinished?.rounds).toBe(2);
    expect(notFinished?.req).toBe(stepFails[0]?.req);
    expect(notFinished?.req).toBe(roundChecks[1]?.req);
  });
});
