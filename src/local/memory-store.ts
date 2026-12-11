import fs from "node:fs";
import path from "node:path";
import { validateWorkingDir, validateWritablePath } from "../agy/binary-locator.js";

const MEMORY_DIR_NAME = ".antigravity";
const RULES_FILE = "rules.md";
const MEMORY_FILE = "memory.md";
const MAX_DOC_BYTES = 128 * 1024;

export interface ProjectMemorySnapshot {
  workingDir: string;
  memoryDir: string;
  rulesPath: string;
  memoryPath: string;
  rules: string;
  memory: string;
  rulesExists: boolean;
  memoryExists: boolean;
}

export class ProjectMemoryStore {
  constructor(private readonly allowedRoots: string[]) {}

  private resolvePaths(workingDir: string): {
    cwd: string;
    memoryDir: string;
    rulesPath: string;
    memoryPath: string;
  } {
    const cwd = validateWorkingDir(workingDir, this.allowedRoots);
    const memoryDir = validateWritablePath(path.join(cwd, MEMORY_DIR_NAME), this.allowedRoots);
    const rulesPath = validateWritablePath(path.join(memoryDir, RULES_FILE), this.allowedRoots);
    const memoryPath = validateWritablePath(path.join(memoryDir, MEMORY_FILE), this.allowedRoots);
    return { cwd, memoryDir, rulesPath, memoryPath };
  }

  read(workingDir: string): ProjectMemorySnapshot {
    const { cwd, memoryDir, rulesPath, memoryPath } = this.resolvePaths(workingDir);
    const rulesExists = fs.existsSync(rulesPath) && fs.statSync(rulesPath).isFile();
    const memoryExists = fs.existsSync(memoryPath) && fs.statSync(memoryPath).isFile();

    const rules = rulesExists ? fs.readFileSync(rulesPath, "utf8") : "";
    const memory = memoryExists ? fs.readFileSync(memoryPath, "utf8") : "";

    return {
      workingDir: cwd,
      memoryDir,
      rulesPath,
      memoryPath,
      rules,
      memory,
      rulesExists,
      memoryExists
    };
  }

  write(options: {
    workingDir: string;
    target: "rules" | "memory" | "both";
    content?: string;
    rules?: string;
    memory?: string;
    append?: boolean;
  }): ProjectMemorySnapshot {
    const { memoryDir, rulesPath, memoryPath } = this.resolvePaths(options.workingDir);
    fs.mkdirSync(memoryDir, { recursive: true });

    const writeDoc = (filePath: string, text: string, append: boolean) => {
      let nextText = text;
      if (append && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const prev = fs.readFileSync(filePath, "utf8");
        const sep = prev.length > 0 && !prev.endsWith("\n") ? "\n\n" : prev.length > 0 ? "\n" : "";
        nextText = `${prev}${sep}${text}`;
      }
      if (Buffer.byteLength(nextText, "utf8") > MAX_DOC_BYTES) {
        throw new Error(`Document exceeds maximum size of ${MAX_DOC_BYTES} bytes.`);
      }
      fs.writeFileSync(filePath, nextText, "utf8");
    };

    if (options.target === "rules") {
      writeDoc(rulesPath, options.rules ?? options.content ?? "", Boolean(options.append));
    } else if (options.target === "memory") {
      writeDoc(memoryPath, options.memory ?? options.content ?? "", Boolean(options.append));
    } else {
      if (typeof options.rules === "string") {
        writeDoc(rulesPath, options.rules, Boolean(options.append));
      }
      if (typeof options.memory === "string") {
        writeDoc(memoryPath, options.memory, Boolean(options.append));
      }
    }

    return this.read(options.workingDir);
  }
}
