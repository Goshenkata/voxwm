/** Downloads the Silero VAD model, pinned to a release commit and checked against its hash. */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** silero-vad v6.3 (commit 63d4a2a), the 16 kHz-only opset-15 export. */
export const SILERO_MODEL = {
  url: "https://raw.githubusercontent.com/snakers4/silero-vad/63d4a2a7bfce8cd9bb39ed8fa0afcb5236d73e01/src/silero_vad/data/silero_vad_16k_op15.onnx",
  sha256: "59892301a48e373121ff29ef512598b4e5ff7ebba1a461e05d490fb3c21b354b",
  bytes: 1_250_932,
} as const;

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function isValid(path: string): Promise<boolean> {
  try {
    return sha256(await readFile(path)) === SILERO_MODEL.sha256;
  } catch {
    return false;
  }
}

/** Resolves "present" if the file already matches, "downloaded" after fetching it. */
export async function ensureSileroModel(path: string): Promise<"present" | "downloaded"> {
  if (await isValid(path)) return "present";
  const response = await fetch(SILERO_MODEL.url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
  const data = new Uint8Array(await response.arrayBuffer());
  const digest = sha256(data);
  if (digest !== SILERO_MODEL.sha256) {
    throw new Error(`downloaded model has the wrong hash (${digest}); not saved`);
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.part`, data);
  await rename(`${path}.part`, path);
  return "downloaded";
}
