import { spawn } from "node:child_process";
import { validateWorkingDir } from "../agy/binary-locator.js";

export interface GitInspectOptions {
  workingDir: string;
  file?: string;
  staged?: boolean;
  maxChars?: number;
}

export interface GitInspectResult {
  workingDir: string;
  isGitRepo: boolean;
  status: string;
  diffStat: string;
  diff: string;
  truncated: boolean;
}

function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 15_000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error(`git ${args.join(" ")} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      }
    });
  });
}

export class GitInspector {
  constructor(private readonly allowedRoots: string[]) {}

  async inspect(options: GitInspectOptions): Promise<GitInspectResult> {
    const cwd = validateWorkingDir(options.workingDir, this.allowedRoots);
    const maxChars = Math.max(500, Math.min(50_000, options.maxChars ?? 12_000));

    const statusRes = await runGit(cwd, [
      "-c",
      "core.quotepath=false",
      "status",
      "--short",
      "--branch"
    ]);
    if (
      statusRes.code !== 0 &&
      /not a git repository/i.test(statusRes.stderr)
    ) {
      return {
        workingDir: cwd,
        isGitRepo: false,
        status: statusRes.stderr.trim(),
        diffStat: "",
        diff: "",
        truncated: false
      };
    }
    if (statusRes.code !== 0) {
      throw new Error(
        `git status failed (exit ${statusRes.code}): ${statusRes.stderr.trim()}`
      );
    }

    const diffBaseArgs = ["-c", "core.quotepath=false", "diff"];
    if (options.staged) {
      diffBaseArgs.push("--cached");
    }

    const statArgs = [...diffBaseArgs, "--stat"];
    const patchArgs = [...diffBaseArgs];
    if (options.file?.trim()) {
      statArgs.push("--", options.file.trim());
      patchArgs.push("--", options.file.trim());
    }

    const [statRes, patchRes] = await Promise.all([
      runGit(cwd, statArgs),
      runGit(cwd, patchArgs)
    ]);

    const rawDiff = patchRes.stdout.trimEnd();
    const truncated = rawDiff.length > maxChars;
    const diff = truncated
      ? `${rawDiff.slice(0, maxChars)}\n... [truncated at ${maxChars} chars]`
      : rawDiff;

    return {
      workingDir: cwd,
      isGitRepo: true,
      status: statusRes.stdout.trimEnd(),
      diffStat: statRes.stdout.trimEnd(),
      diff,
      truncated
    };
  }

  async commit(options: {
    workingDir: string;
    message: string;
    files?: string[];
    stageAll?: boolean;
  }): Promise<{
    workingDir: string;
    commitHash: string;
    output: string;
  }> {
    const cwd = validateWorkingDir(options.workingDir, this.allowedRoots);
    const message = options.message.trim();
    if (!message) {
      throw new Error("Commit message must not be empty.");
    }

    if (options.files && options.files.length > 0) {
      const addRes = await runGit(cwd, ["add", "--", ...options.files]);
      if (addRes.code !== 0) {
        throw new Error(addRes.stderr.trim() || `git add failed (exit ${addRes.code})`);
      }
    } else if (options.stageAll !== false) {
      const addRes = await runGit(cwd, ["add", "-A"]);
      if (addRes.code !== 0) {
        throw new Error(addRes.stderr.trim() || `git add -A failed (exit ${addRes.code})`);
      }
    }

    const commitRes = await runGit(cwd, ["commit", "-m", message]);
    if (commitRes.code !== 0) {
      throw new Error(
        commitRes.stderr.trim() || commitRes.stdout.trim() || `git commit failed (exit ${commitRes.code})`
      );
    }

    const revRes = await runGit(cwd, ["rev-parse", "--short", "HEAD"]);
    return {
      workingDir: cwd,
      commitHash: revRes.code === 0 ? revRes.stdout.trim() : "",
      output: commitRes.stdout.trim()
    };
  }

  async revert(options: {
    workingDir: string;
    file: string;
    deleteUntracked?: boolean;
  }): Promise<{
    workingDir: string;
    file: string;
    action: string;
  }> {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const cwd = validateWorkingDir(options.workingDir, this.allowedRoots);
    const file = options.file.trim();
    if (!file) {
      throw new Error("file is required.");
    }

    const fullPath = path.resolve(cwd, file);
    const rel = path.relative(cwd, fullPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("Target file escapes working directory.");
    }

    const headCheck = await runGit(cwd, ["cat-file", "-e", `HEAD:${file}`]);
    if (headCheck.code === 0) {
      const checkoutRes = await runGit(cwd, ["checkout", "HEAD", "--", file]);
      if (checkoutRes.code !== 0) {
        throw new Error(checkoutRes.stderr.trim() || `git checkout failed (exit ${checkoutRes.code})`);
      }
      return { workingDir: cwd, file, action: "reverted_to_head" };
    }

    // File not in HEAD: unstage if staged, optionally delete if untracked
    await runGit(cwd, ["reset", "HEAD", "--", file]);
    if (options.deleteUntracked && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      fs.unlinkSync(fullPath);
      return { workingDir: cwd, file, action: "deleted_untracked" };
    }
    return { workingDir: cwd, file, action: "unstaged" };
  }
}
