import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgyRunner, SpawnTaskOptions } from "../src/agy/agy-runner.js";
import { TaskManager, type IdeOpener } from "../src/agy/task-manager.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("TaskManager", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    for (const dir of createdDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("completes fast tasks synchronously, triggers openIdeOnComplete, and persists summary", async () => {
    const dataDir = makeTempDir("ag-tm-data-");
    const workDir = makeTempDir("ag-tm-work-");
    createdDirs.push(dataDir, workDir);

    const ideOpener: IdeOpener = {
      open: vi.fn(async () => ({ ok: true, message: "Opened IDE" }))
    };

    const runner: AgyRunner = {
      isAvailable: () => true,
      getBinaryPath: () => "agy.exe",
      listModels: async () => [],
      listConversations: async () => ({ conversations: [], rawOutput: "" }),
      spawnTask(opts: SpawnTaskOptions) {
        setTimeout(() => {
          opts.onEvent({
            type: "init",
            conversationId: "conv-fast-1",
            model: "gemini-4-neon-high",
            raw: {}
          });
          opts.onEvent({
            type: "step_update",
            stepIndex: 1,
            state: "ACTIVE",
            stepType: "agent_response",
            textDelta: "Created app.ts",
            raw: {}
          });
          opts.onEvent({
            type: "result",
            conversationId: "conv-fast-1",
            status: "SUCCESS",
            response: "Created app.ts successfully.",
            durationSeconds: 0.5,
            numTurns: 1,
            raw: {}
          });
          opts.onExit(0, null);
        }, 20);
        return { pid: 12345, kill: async () => {} };
      }
    };

    const manager = new TaskManager(dataDir, runner, [], ideOpener);
    const initial = manager.startTask({
      prompt: "Create app.ts",
      workingDir: workDir,
      openIdeOnComplete: true
    });

    expect(initial.status).toBe("running");
    const finished = await manager.waitForTask(initial.taskId, 5);
    expect(finished?.status).toBe("completed");
    expect(finished?.conversationId).toBe("conv-fast-1");
    expect(finished?.responseText).toBe("Created app.ts successfully.");
    expect(finished?.ideOpened).toBe(true);
    expect(ideOpener.open).toHaveBeenCalledWith({ path: workDir });

    const persistedFile = path.join(dataDir, "tasks.json");
    expect(fs.existsSync(persistedFile)).toBe(true);
    const reloadedManager = new TaskManager(dataDir, runner, []);
    const reloaded = await reloadedManager.getTask(initial.taskId);
    expect(reloaded?.status).toBe("completed");
    expect(reloaded?.conversationId).toBe("conv-fast-1");
  });

  it("transitions long tasks to background on wait timeout, supports long-poll, and supports cancellation", async () => {
    const dataDir = makeTempDir("ag-tm-data-");
    const workDir = makeTempDir("ag-tm-work-");
    createdDirs.push(dataDir, workDir);

    let killed = false;
    let capturedOpts: SpawnTaskOptions | undefined;

    const runner: AgyRunner = {
      isAvailable: () => true,
      getBinaryPath: () => "agy.exe",
      listModels: async () => [],
      listConversations: async () => ({ conversations: [], rawOutput: "" }),
      spawnTask(opts: SpawnTaskOptions) {
        capturedOpts = opts;
        setTimeout(() => {
          opts.onEvent({
            type: "init",
            conversationId: "conv-slow-1",
            model: "gemini-4-neon-high",
            raw: {}
          });
        }, 10);
        return {
          pid: 54321,
          kill: async () => {
            killed = true;
            opts.onExit(1, "SIGTERM");
          }
        };
      }
    };

    const manager = new TaskManager(dataDir, runner, []);
    const started = manager.startTask({
      prompt: "Refactor everything",
      workingDir: workDir
    });

    // Wait briefly — task is still running
    const stillRunning = await manager.waitForTask(started.taskId, 0.08);
    expect(stillRunning?.status).toBe("running");
    expect(stillRunning?.conversationId).toBe("conv-slow-1");
    expect(manager.getActiveTaskCount()).toBe(1);

    // Cancel task
    const cancelled = await manager.cancelTask(started.taskId);
    expect(killed).toBe(true);
    expect(cancelled?.status).toBe("cancelled");
    expect(manager.getActiveTaskCount()).toBe(0);

    // Start another slow task and verify getTask long-poll completes as soon as result arrives
    const started2 = manager.startTask({
      prompt: "Second task",
      workingDir: workDir
    });
    setTimeout(() => {
      capturedOpts?.onEvent({
        type: "result",
        conversationId: "conv-slow-2",
        status: "SUCCESS",
        response: "All done",
        raw: {}
      });
      capturedOpts?.onExit(0, null);
    }, 60);

    const polled = await manager.getTask(started2.taskId, 5);
    expect(polled?.status).toBe("completed");
    expect(polled?.responseText).toBe("All done");
  });
});
