#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import React from "react";
import { render, type Instance } from "ink";
import { AcpClient, checkAgyAvailability } from "./acp/client.js";
import { createDebugLogger, isDebugEnabled } from "./acp/debug-log.js";
import { resolveWorkspaceRoot } from "./acp/workspace.js";
import { SessionStore } from "./store/session-store.js";
import { App } from "./ui/App.js";

export interface CliFlags {
  isolated: boolean;
  debug: boolean;
}

/**
 * Parse supported CLI flags (`--isolated`, `--debug`) from `argv`.
 */
export function parseCliFlags(argv: string[]): CliFlags {
  return {
    isolated: argv.includes("--isolated"),
    debug: argv.includes("--debug"),
  };
}

/**
 * Launch the Anti-Friction TUI, verifying `agy acp` availability, starting the
 * ACP client, registering signal cleanup, and rendering `<App />`.
 */
export async function main(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const flags = parseCliFlags(argv);

  const availability = await checkAgyAvailability();
  if (!availability.ok) {
    console.error(availability.error);
    process.exitCode = 1;
    return;
  }

  const workspaceRoot = await resolveWorkspaceRoot(process.cwd());
  const debugLogger = createDebugLogger({
    enabled: flags.debug || isDebugEnabled(argv, env),
  });
  const store = new SessionStore();
  const client = new AcpClient({
    store,
    debugLogger,
    isolated: flags.isolated,
  });

  let inkInstance: Instance | null = null;
  let cleanedUp = false;

  const cleanupSync = (): void => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    void client.stop().catch(() => {});
    debugLogger.close();
    store.dispose();
  };

  const cleanupAsync = async (): Promise<void> => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    try {
      await client.stop();
    } catch {
      // Ignore shutdown errors during teardown.
    }
    debugLogger.close();
    store.dispose();
  };

  const handleSignal = (): void => {
    inkInstance?.unmount();
    void cleanupAsync().finally(() => {
      process.exit(0);
    });
  };

  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  process.on("exit", cleanupSync);

  try {
    await client.start();
    const sessionId = await client.createSession(workspaceRoot);
    store.setActiveSession(sessionId);

    inkInstance = render(
      React.createElement(App, {
        store,
        client,
        workspaceRoot,
      }),
    );

    await inkInstance.waitUntilExit();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    process.off("exit", cleanupSync);
    await cleanupAsync();
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return (
      fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
