/**
 * Benchmarks voxwm's multimodal vision pipeline (both OllamaPlanner with attached screenshots
 * and OllamaVisionLocator coordinate grounding) across multiple UI archetypes:
 *   1. Browser: YouTube homepage video grid (spatial & title selection)
 *   2. Browser: Web page with cookie consent banner & modal
 *   3. VS Code: Editor with notification toast & pop-up dialog
 *   4. Antigravity Desktop: Sidebar conversation list & new chat button
 *   5. Desktop Settings app: Non-browser native UI toggles & buttons (zero DOM refs)
 *
 * Usage:
 *   node scripts/bench-vision.ts [model]
 */
import { deflateSync } from "node:zlib";
import { z } from "zod";
import { StepListSchema } from "../src/actions/schema.ts";
import { SCREEN_NOTE, systemPrompt } from "../src/intent/planner.ts";

const model = process.argv[2] ?? "gemma4:e4b";
const ollamaUrl = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";

// ---------- Minimal 1280x800 PNG UI renderer (zero native deps) ----------

const W = 1280;
const H = 800;

type Box = readonly [x1: number, y1: number, x2: number, y2: number];

const FONT: Record<string, readonly string[]> = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01111", "10000", "10000", "10111", "10001", "10001", "01111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["11111", "00100", "00100", "00100", "00100", "00100", "11111"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "0": ["01110", "10011", "10101", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

class Canvas {
  readonly buf = Buffer.alloc(W * H * 3, 24);

  rect(x0: number, y0: number, w: number, h: number, r: number, g: number, b: number): Box {
    for (let y = Math.max(0, y0); y < Math.min(H, y0 + h); y++) {
      for (let x = Math.max(0, x0); x < Math.min(W, x0 + w); x++) {
        const i = (y * W + x) * 3;
        this.buf[i] = r;
        this.buf[i + 1] = g;
        this.buf[i + 2] = b;
      }
    }
    return [x0, y0, x0 + w, y0 + h];
  }

  text(str: string, x0: number, y0: number, scale: number, r: number, g: number, b: number): void {
    let cx = x0;
    for (const ch of str.toUpperCase()) {
      const glyph = FONT[ch] ?? FONT[" "];
      for (let gy = 0; gy < 7; gy++) {
        const row = glyph?.[gy] ?? "00000";
        for (let gx = 0; gx < 5; gx++) {
          if (row[gx] === "1") {
            this.rect(cx + gx * scale, y0 + gy * scale, scale, scale, r, g, b);
          }
        }
      }
      cx += 6 * scale;
    }
  }

  button(
    label: string,
    x0: number,
    y0: number,
    w: number,
    h: number,
    bg: readonly [number, number, number],
    fg: readonly [number, number, number] = [255, 255, 255],
    scale = 2,
  ): Box {
    const box = this.rect(x0, y0, w, h, bg[0], bg[1], bg[2]);
    const textW = label.length * 6 * scale;
    const tx = Math.round(x0 + Math.max(8, (w - textW) / 2));
    const ty = Math.round(y0 + Math.max(4, (h - 7 * scale) / 2));
    this.text(label, tx, ty, scale, fg[0], fg[1], fg[2]);
    return box;
  }

  toBase64Png(): string {
    const crc32 = (data: Buffer) => {
      let c = 0xffffffff;
      for (let i = 0; i < data.length; i++) {
        c ^= data[i] ?? 0;
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const t = Buffer.from(type, "ascii");
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
      return Buffer.concat([len, t, data, crc]);
    };
    const raw = Buffer.alloc(H * (1 + W * 3));
    for (let y = 0; y < H; y++) {
      raw[y * (1 + W * 3)] = 0;
      this.buf.copy(raw, y * (1 + W * 3) + 1, y * W * 3, (y + 1) * W * 3);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(W, 0);
    ihdr.writeUInt32BE(H, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]).toString("base64");
  }
}

// ---------- Scenes ----------

interface Scene {
  readonly name: string;
  readonly image: string;
  readonly view: string;
  readonly boxes: Record<string, Box>;
}

function youtubeScene(): Scene {
  const c = new Canvas();
  // Header + sidebar
  c.rect(0, 0, W, 56, 32, 32, 38);
  c.text("YOUTUBE", 24, 16, 3, 255, 60, 60);
  c.rect(340, 10, 480, 36, 18, 18, 22);
  c.text("SEARCH", 356, 20, 2, 140, 140, 150);
  c.rect(0, 56, 160, H - 56, 28, 28, 34);
  c.text("HOME", 24, 80, 2, 230, 230, 230);
  c.text("SHORTS", 24, 120, 2, 180, 180, 180);
  c.text("SUBS", 24, 160, 2, 180, 180, 180);

  // 2x3 video grid
  const boxes: Record<string, Box> = {};
  const cards = [
    { key: "nightcore", x: 190, y: 90, color: [185, 65, 145], title: "NIGHTCORE MIX" },
    { key: "edm", x: 550, y: 90, color: [60, 135, 195], title: "EDM DANCE MUSIC" },
    { key: "rust", x: 910, y: 90, color: [85, 155, 85], title: "RUST GUIDE" },
    { key: "linux", x: 190, y: 400, color: [195, 130, 50], title: "LINUX NEWS" },
    { key: "piano", x: 550, y: 400, color: [120, 95, 185], title: "PIANO COVERS" },
    { key: "cooking", x: 910, y: 400, color: [180, 75, 75], title: "PASTA RECIPE" },
  ] as const;
  for (const card of cards) {
    c.rect(card.x, card.y, 330, 200, card.color[0], card.color[1], card.color[2]);
    c.rect(card.x, card.y + 200, 330, 56, 36, 36, 44);
    c.text(card.title, card.x + 12, card.y + 218, 3, 240, 240, 240);
    boxes[card.key] = [card.x, card.y, card.x + 330, card.y + 256];
  }
  const view = `System: Arch Linux, sway, firefox, kitty
Workspace 1 (focused):
  - firefox "YouTube — Mozilla Firefox" [focused]
    tab 1: YouTube (www.youtube.com) [current]
    [1] button "Guide"
    [2] link "YouTube Home"
    [3] searchbox "Search"
    [4] button "Search"
    [5] button "All"
    [6] button "Music"
    [7] link "Home"
    [8] link "Shorts"
Installed apps: Firefox, Visual Studio Code, Antigravity, kitty`;
  return { name: "browser-youtube", image: c.toBase64Png(), view, boxes };
}

function cookieBannerScene(): Scene {
  const c = new Canvas();
  c.rect(0, 0, W, 56, 42, 46, 56);
  c.text("NEWS DAILY", 28, 16, 3, 240, 240, 240);
  c.text("BREAKING TECH HEADLINES", 100, 120, 4, 210, 210, 220);
  // Cookie banner overlay at bottom
  c.rect(180, 520, 920, 220, 50, 54, 68);
  c.text("WE USE COOKIES", 220, 550, 3, 255, 255, 255);
  const reject = c.button("REJECT ALL", 660, 660, 190, 52, [95, 100, 115]);
  const accept = c.button("ACCEPT ALL", 880, 660, 190, 52, [55, 130, 220]);
  const close = c.button("X", 1054, 532, 34, 34, [195, 65, 65]);
  const view = `System: Arch Linux, sway, firefox, kitty
Workspace 1 (focused):
  - firefox "News Daily — Mozilla Firefox" [focused]
    tab 1: News Daily (news.example.com) [current]
    [1] link "Home"
    [2] link "World"
    [3] link "Tech"
Installed apps: Firefox, Visual Studio Code, Antigravity, kitty`;
  return {
    name: "browser-cookie-banner",
    image: c.toBase64Png(),
    view,
    boxes: { reject, accept, close },
  };
}

function vscodePopupScene(): Scene {
  const c = new Canvas();
  // Sidebar + editor
  c.rect(0, 0, 240, H, 32, 34, 42);
  c.text("EXPLORER", 20, 20, 2, 180, 180, 195);
  c.text("PLANNER.TS", 24, 64, 2, 220, 220, 230);
  c.text("ROUNDS.TS", 24, 96, 2, 180, 180, 190);
  c.rect(240, 0, W - 240, 40, 40, 42, 52);
  c.text("PLANNER.TS", 264, 12, 2, 255, 255, 255);
  // Bottom-right VS Code notification pop-up
  c.rect(740, 580, 510, 190, 52, 56, 70);
  c.text("EXTENSION UPDATE READY", 764, 606, 2, 255, 255, 255);
  const closeX = c.button("X", 1206, 594, 34, 34, [205, 65, 65]);
  const reload = c.button("RELOAD WINDOW", 768, 700, 230, 46, [55, 125, 215]);
  const dismiss = c.button("DISMISS", 1020, 700, 160, 46, [95, 100, 118]);
  const view = `System: Arch Linux, sway, firefox, kitty
Workspace 2 (focused):
  - com.microsoft.VSCode "planner.ts - voxwm - Visual Studio Code" [focused]
    folder: /home/goshenkata/Projects/voxwm
    editor: planner.ts [active]
    editor: rounds.ts
Installed apps: Firefox, Visual Studio Code, Antigravity, kitty`;
  return {
    name: "vscode-popup",
    image: c.toBase64Png(),
    view,
    boxes: { closeX, reload, dismiss },
  };
}

function antigravitySidebarScene(): Scene {
  const c = new Canvas();
  // Sidebar
  c.rect(0, 0, 340, H, 30, 32, 40);
  c.text("ANTIGRAVITY", 22, 20, 3, 240, 240, 255);
  const newChat = c.button("+ NEW CHAT", 22, 74, 296, 46, [58, 120, 215]);
  const conv1 = c.button("VOICE MODEL BENCH", 22, 150, 296, 52, [48, 52, 66]);
  const conv2 = c.button("PIPEWIRE AEC FIX", 22, 218, 296, 52, [48, 52, 66]);
  const conv3 = c.button("RELEASE NOTES", 22, 286, 296, 52, [48, 52, 66]);
  // Main home pane
  c.text("START A NEW CONVERSATION", 480, 340, 3, 200, 200, 215);
  const view = `System: Arch Linux, sway, firefox, kitty
Workspace 3 (focused):
  - antigravity-app "Antigravity" [focused]
    antigravity conversation: "Voice Model Benchmark" [idle]
    antigravity conversation: "PipeWire AEC Fix" [idle]
Installed apps: Firefox, Visual Studio Code, Antigravity, kitty`;
  return {
    name: "antigravity-sidebar",
    image: c.toBase64Png(),
    view,
    boxes: { newChat, conv1, conv2, conv3 },
  };
}

function nativeSettingsScene(): Scene {
  const c = new Canvas();
  c.rect(0, 0, W, 60, 44, 48, 58);
  c.text("SYSTEM SETTINGS", 28, 18, 3, 255, 255, 255);
  // Rows with toggles/buttons
  c.rect(80, 120, 1120, 80, 38, 42, 52);
  c.text("WI-FI NETWORK", 110, 150, 3, 235, 235, 245);
  const wifiToggle = c.button("ON", 1040, 138, 120, 44, [60, 165, 95]);

  c.rect(80, 230, 1120, 80, 38, 42, 52);
  c.text("DARK MODE", 110, 260, 3, 235, 235, 245);
  const darkToggle = c.button("OFF", 1040, 248, 120, 44, [110, 115, 130]);

  const cancel = c.button("CANCEL", 820, 690, 170, 52, [95, 100, 115]);
  const apply = c.button("APPLY", 1020, 690, 170, 52, [55, 130, 220]);

  const view = `System: Arch Linux, sway, firefox, kitty
Workspace 4 (focused):
  - org.gnome.Settings "Settings" [focused]
Installed apps: Firefox, Visual Studio Code, Antigravity, kitty`;
  return {
    name: "native-settings",
    image: c.toBase64Png(),
    view,
    boxes: { wifiToggle, darkToggle, cancel, apply },
  };
}

// ---------- Ollama Helpers ----------

const PlanReply = z.object({
  check: z.string().max(200).optional(),
  steps: StepListSchema,
  finish: z.object({ success: z.boolean(), reason: z.string().max(80) }).optional(),
  next: z.string().max(200).optional(),
});
const planSchema = z.toJSONSchema(PlanReply, { io: "input", unrepresentable: "any" });

const Located = z.object({
  found: z.boolean(),
  x: z.number().int().min(0).max(1000),
  y: z.number().int().min(0).max(1000),
});
const locateSchema = z.toJSONSchema(Located, { io: "input", unrepresentable: "any" });

async function chatStructured<T>(
  schema: unknown,
  messages: readonly { role: string; content: string; images?: readonly string[] }[],
  maxTokens: number,
): Promise<{ readonly data: T; readonly ms: number }> {
  const t0 = performance.now();
  const res = await fetch(`${ollamaUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      think: false,
      format: schema,
      options: { temperature: 0, num_ctx: 8192, num_predict: maxTokens },
      messages,
    }),
  });
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}: ${await res.text()}`);
  const json = (await res.json()) as { message: { content: string } };
  return { data: JSON.parse(json.message.content) as T, ms: Math.round(performance.now() - t0) };
}

function inside(px: number, py: number, box: Box, pad = 12): boolean {
  return px >= box[0] - pad && px <= box[2] + pad && py >= box[1] - pad && py <= box[3] + pad;
}

// ---------- Cases ----------

interface EndToEndCase {
  readonly scene: Scene;
  readonly request: string;
  /** Expected click target box (or "escape" if Escape is also valid, or null if not-visible). */
  readonly expectedBox?: Box;
  readonly allowEscape?: boolean;
  readonly allowSwitchSession?: boolean;
  readonly label: string;
}

const yt = youtubeScene();
const cookie = cookieBannerScene();
const vscode = vscodePopupScene();
const agy = antigravitySidebarScene();
const settings = nativeSettingsScene();

const cases: EndToEndCase[] = [
  {
    scene: yt,
    request: "Play the upper left.",
    expectedBox: yt.boxes.nightcore,
    label: "YT upper left",
  },
  {
    scene: yt,
    request: "Uh, play the video on the upper left.",
    expectedBox: yt.boxes.nightcore,
    label: "YT video upper left",
  },
  {
    scene: yt,
    request: "Play the electronic dance music video on this page.",
    expectedBox: yt.boxes.edm,
    label: "YT EDM on page",
  },
  {
    scene: yt,
    request: "Click the second video on the top row.",
    expectedBox: yt.boxes.edm,
    label: "YT 2nd top row",
  },
  {
    scene: yt,
    request: "Open the Linux News video.",
    expectedBox: yt.boxes.linux,
    label: "YT Linux News",
  },
  {
    scene: cookie,
    request: "Reject all cookies.",
    expectedBox: cookie.boxes.reject,
    label: "Cookie Reject All",
  },
  {
    scene: cookie,
    request: "Accept all cookies.",
    expectedBox: cookie.boxes.accept,
    label: "Cookie Accept All",
  },
  {
    scene: vscode,
    request: "Can you close the pop-up?",
    expectedBox: vscode.boxes.closeX,
    allowEscape: true,
    label: "VSCode close pop-up",
  },
  {
    scene: vscode,
    request: "Click Reload Window on the notification.",
    expectedBox: vscode.boxes.reload,
    label: "VSCode Reload Window",
  },
  {
    scene: vscode,
    request: "Dismiss the update notification.",
    expectedBox: vscode.boxes.dismiss,
    allowEscape: true,
    label: "VSCode Dismiss",
  },
  {
    scene: agy,
    request: "Click the PipeWire AEC Fix conversation in the sidebar.",
    expectedBox: agy.boxes.conv2,
    allowSwitchSession: true,
    label: "Antigravity sidebar chat",
  },
  {
    scene: agy,
    request: "Click New Chat.",
    expectedBox: agy.boxes.newChat,
    label: "Antigravity New Chat",
  },
  {
    scene: settings,
    request: "Turn on Dark Mode.",
    expectedBox: settings.boxes.darkToggle,
    label: "Settings Dark Mode toggle",
  },
  {
    scene: settings,
    request: "Click Apply.",
    expectedBox: settings.boxes.apply,
    label: "Settings Apply button",
  },
  {
    scene: settings,
    request: "Click Cancel.",
    expectedBox: settings.boxes.cancel,
    label: "Settings Cancel button",
  },
];

// Also direct vision grounding negative check
let plannerOk = 0;
let endToEndOk = 0;
const planTimes: number[] = [];
const locateTimes: number[] = [];

console.log(`Benchmarking vision pipeline on ${model} (${cases.length} multi-UI cases)\n`);

for (const c of cases) {
  const { data: plan, ms: planMs } = await chatStructured<z.infer<typeof PlanReply>>(
    planSchema,
    [
      { role: "system", content: systemPrompt("sway") },
      {
        role: "user",
        content: `${c.scene.view}\n\nRequest: "${c.request}"\n${SCREEN_NOTE}`,
        images: [c.scene.image],
      },
    ],
    600,
  );
  planTimes.push(planMs);

  const step = plan.steps[0];
  let pPass = false;
  let e2ePass = false;
  let detail = JSON.stringify(plan.steps);

  if (
    c.allowEscape &&
    step?.action === "key" &&
    step.combos.some((k) => k.toLowerCase() === "escape")
  ) {
    pPass = true;
    e2ePass = true;
    detail = `Escape (${planMs}ms)`;
  } else if (c.allowSwitchSession && step?.action === "switch_session") {
    pPass = true;
    e2ePass = true;
    detail = `switch_session "${step.session}" (${planMs}ms)`;
  } else if (step?.action === "click" && step.target) {
    pPass = true;
    const { data: loc, ms: locMs } = await chatStructured<z.infer<typeof Located>>(
      locateSchema,
      [
        {
          role: "user",
          content: `Find the center of: ${step.target}. Reply with JSON {"found": true, "x": ..., "y": ...} using coordinates normalized from 0 to 1000 with the origin at the top left (x horizontal, y vertical), or {"found": false, "x": 0, "y": 0} if it is not visible.`,
          images: [c.scene.image],
        },
      ],
      128,
    );
    locateTimes.push(locMs);
    const px = Math.round((loc.x / 1000) * W);
    const py = Math.round((loc.y / 1000) * H);
    e2ePass = Boolean(loc.found && c.expectedBox && inside(px, py, c.expectedBox));
    // Also allow clicking Dismiss when asked to close the VSCode pop-up
    if (!e2ePass && c.label === "VSCode close pop-up" && loc.found && vscode.boxes.dismiss) {
      e2ePass = inside(px, py, vscode.boxes.dismiss);
    }
    detail = `click "${step.target}" -> found=${loc.found} (${px},${py}) box=${JSON.stringify(c.expectedBox)} [plan ${planMs}ms + loc ${locMs}ms]`;
  }

  if (pPass) plannerOk++;
  if (e2ePass) endToEndOk++;
  console.log(`${e2ePass ? "✓" : "✗"} [${c.scene.name}] ${c.label}: ${detail}`);
}

// Negative grounding check (element not on screen)
const { data: neg, ms: negMs } = await chatStructured<z.infer<typeof Located>>(
  locateSchema,
  [
    {
      role: "user",
      content: `Find the center of: Bluetooth settings toggle. Reply with JSON {"found": true, "x": ..., "y": ...} using coordinates normalized from 0 to 1000 with the origin at the top left (x horizontal, y vertical), or {"found": false, "x": 0, "y": 0} if it is not visible.`,
      images: [settings.image],
    },
  ],
  128,
);
const negPass = !neg.found;
console.log(`${negPass ? "✓" : "✗"} [negative] missing element -> found=${neg.found} [${negMs}ms]`);

const median = (arr: number[]) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};

console.log(
  `\nSummary (${model}): planner=${plannerOk}/${cases.length} e2e=${endToEndOk}/${cases.length} negative=${negPass ? "PASS" : "FAIL"} medianPlanMs=${median(planTimes)} medianLocateMs=${median(locateTimes)}`,
);
