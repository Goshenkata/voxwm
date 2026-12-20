/**
 * The planner's picture of the desktop: every workspace, its windows, and under each window what
 * its integration knows. An integration that fails or is slow just adds nothing.
 */
import { describeWindows } from "../intent/describe.ts";
import type { DesktopSnapshot } from "../intent/types.ts";
import type { WindowIntegration } from "./types.ts";

/** Longest an integration may take before the view goes on without it. */
const INTEGRATION_TIMEOUT_MS = 1_500;

export class DesktopView {
  readonly integrations: readonly WindowIntegration[];

  constructor(integrations: readonly WindowIntegration[]) {
    this.integrations = integrations;
  }

  async describe(snapshot: DesktopSnapshot, signal: AbortSignal): Promise<string> {
    const request = { windows: snapshot.windows, focused: snapshot.focused, signal };
    const timeout = AbortSignal.timeout(INTEGRATION_TIMEOUT_MS);
    const results = await Promise.all(
      this.integrations.map((integration) =>
        integration
          .describe({ ...request, signal: AbortSignal.any([signal, timeout]) })
          .catch(() => new Map<number, readonly string[]>()),
      ),
    );
    const details = new Map<number, string[]>();
    for (const result of results)
      for (const [id, lines] of result) details.set(id, [...(details.get(id) ?? []), ...lines]);
    return describeWindows(snapshot, details);
  }
}
