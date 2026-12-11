import { spawn } from "node:child_process";
import { validateWorkingDir } from "../agy/binary-locator.js";

function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 20_000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.quotepath=false", ...args], {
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
        reject(new Error(`git ${args[0]} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => {
      stderr += d;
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

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  subject: string;
}

export async function gitLogHistory(
  options: {
    workingDir: string;
    limit?: number;
    file?: string;
    ref?: string;
    includeStat?: boolean;
  },
  allowedRoots: string[]
): Promise<{
  workingDir: string;
  count: number;
  commits: GitCommitSummary[];
  rawStat?: string;
}> {
  const cwd = validateWorkingDir(options.workingDir, allowedRoots);
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 15)));
  const args = [
    "log",
    `-n`,
    String(limit),
    "--pretty=format:%H%x1f%h%x1f%an%x1f%ai%x1f%s"
  ];
  if (options.ref?.trim()) args.push(options.ref.trim());
  if (options.file?.trim()) args.push("--", options.file.trim());

  const res = await runGit(cwd, args);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `git log failed (exit ${res.code})`);
  }

  const commits: GitCommitSummary[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [hash, shortHash, author, date, subject] = line.split("\x1f");
    if (hash) {
      commits.push({
        hash,
        shortHash: shortHash || hash.slice(0, 7),
        author: author || "",
        date: date || "",
        subject: subject || ""
      });
    }
  }

  let rawStat: string | undefined;
  if (options.includeStat) {
    const statArgs = ["log", "-n", String(Math.min(limit, 10)), "--stat", "--oneline"];
    if (options.ref?.trim()) statArgs.push(options.ref.trim());
    if (options.file?.trim()) statArgs.push("--", options.file.trim());
    const statRes = await runGit(cwd, statArgs);
    if (statRes.code === 0) {
      rawStat = statRes.stdout.trim().slice(0, 16_000);
    }
  }

  return { workingDir: cwd, count: commits.length, commits, rawStat };
}

export async function gitBranchManage(
  options: {
    workingDir: string;
    action: "list" | "create" | "checkout" | "delete" | "diff_refs";
    name?: string;
    baseRef?: string;
    compareRef?: string;
    force?: boolean;
  },
  allowedRoots: string[]
): Promise<{
  workingDir: string;
  action: string;
  currentBranch: string;
  branches?: string[];
  output: string;
}> {
  const cwd = validateWorkingDir(options.workingDir, allowedRoots);

  const getCurrentBranch = async () => {
    const cur = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    return cur.code === 0 ? cur.stdout.trim() : "";
  };

  if (options.action === "list") {
    const res = await runGit(cwd, ["branch", "-a", "--format=%(refname:short)"]);
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `git branch failed (exit ${res.code})`);
    }
    const branches = res.stdout
      .split(/\r?\n/)
      .map((b) => b.trim())
      .filter(Boolean);
    const currentBranch = await getCurrentBranch();
    return {
      workingDir: cwd,
      action: "list",
      currentBranch,
      branches,
      output: `Current branch: ${currentBranch} (${branches.length} branch(es))`
    };
  }

  if (options.action === "create") {
    const name = options.name?.trim();
    if (!name) throw new Error("Branch name is required for action='create'.");
    const args = ["checkout", "-b", name];
    if (options.baseRef?.trim()) args.push(options.baseRef.trim());
    const res = await runGit(cwd, args);
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || res.stdout.trim() || `git checkout -b failed (exit ${res.code})`);
    }
    return {
      workingDir: cwd,
      action: "create",
      currentBranch: await getCurrentBranch(),
      output: (res.stdout + "\n" + res.stderr).trim()
    };
  }

  if (options.action === "checkout") {
    const name = options.name?.trim();
    if (!name) throw new Error("Branch/ref name is required for action='checkout'.");
    const res = await runGit(cwd, ["checkout", name]);
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || res.stdout.trim() || `git checkout failed (exit ${res.code})`);
    }
    return {
      workingDir: cwd,
      action: "checkout",
      currentBranch: await getCurrentBranch(),
      output: (res.stdout + "\n" + res.stderr).trim()
    };
  }

  if (options.action === "delete") {
    const name = options.name?.trim();
    if (!name) throw new Error("Branch name is required for action='delete'.");
    const flag = options.force ? "-D" : "-d";
    const res = await runGit(cwd, ["branch", flag, name]);
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || res.stdout.trim() || `git branch ${flag} failed (exit ${res.code})`);
    }
    return {
      workingDir: cwd,
      action: "delete",
      currentBranch: await getCurrentBranch(),
      output: (res.stdout + "\n" + res.stderr).trim()
    };
  }

  // diff_refs
  const baseRef = options.baseRef?.trim() || "HEAD~1";
  const compareRef = options.compareRef?.trim() || "HEAD";
  const statRes = await runGit(cwd, ["diff", "--stat", `${baseRef}..${compareRef}`]);
  const patchRes = await runGit(cwd, ["diff", `${baseRef}..${compareRef}`]);
  if (patchRes.code !== 0) {
    throw new Error(patchRes.stderr.trim() || `git diff failed (exit ${patchRes.code})`);
  }
  const combined = `${statRes.stdout.trim()}\n\n${patchRes.stdout.trim()}`.trim();
  return {
    workingDir: cwd,
    action: "diff_refs",
    currentBranch: await getCurrentBranch(),
    output: combined.slice(0, 20_000)
  };
}

export async function gitStashManage(
  options: {
    workingDir: string;
    action: "list" | "push" | "pop" | "apply" | "drop";
    message?: string;
    stashRef?: string;
    includeUntracked?: boolean;
  },
  allowedRoots: string[]
): Promise<{
  workingDir: string;
  action: string;
  entries?: string[];
  output: string;
}> {
  const cwd = validateWorkingDir(options.workingDir, allowedRoots);

  if (options.action === "list") {
    const res = await runGit(cwd, ["stash", "list"]);
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `git stash list failed (exit ${res.code})`);
    }
    const entries = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return {
      workingDir: cwd,
      action: "list",
      entries,
      output: entries.length > 0 ? entries.join("\n") : "No stashes found."
    };
  }

  let args: string[];
  if (options.action === "push") {
    args = ["stash", "push"];
    if (options.includeUntracked !== false) args.push("-u");
    if (options.message?.trim()) args.push("-m", options.message.trim());
  } else {
    args = ["stash", options.action];
    if (options.stashRef?.trim()) args.push(options.stashRef.trim());
  }

  const res = await runGit(cwd, args);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `git stash ${options.action} failed (exit ${res.code})`);
  }
  return {
    workingDir: cwd,
    action: options.action,
    output: (res.stdout + "\n" + res.stderr).trim() || `git stash ${options.action} succeeded.`
  };
}
