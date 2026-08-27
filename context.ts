import fs from "fs";
import path from "path";
import os from "os";

export interface ContextConfig {
  enabled?: boolean;
  maxHistoryCommands?: number;
}

export const DEFAULT_CONTEXT_CONFIG: ContextConfig = {
  enabled: false,
  maxHistoryCommands: 10,
};

// Size of each backwards-read chunk when scanning shell history files.
// Unit: bytes. 64 KiB balances I/O efficiency with memory usage.
const HISTORY_READ_CHUNK_SIZE_BYTES = 64 * 1024;
const REDACTED_VALUE = "[REDACTED]";

const ASSIGNMENT_PATTERN = /([A-Za-z_][A-Za-z0-9_-]*)(\s*=\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s;|&]+)/g;
const SENSITIVE_NAME_PATTERN = /(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE[_-]?KEY|ACCESS[_-]?KEY)/i;
const SECRET_FLAG_PATTERN = /(--?(?:api[-_]?key|token|secret|password|passwd|private[-_]?key|access[-_]?token)(?:=|\s+))("[^"\r\n]*"|'[^'\r\n]*'|[^\s;|&]+)/gi;
const BEARER_TOKEN_PATTERN = /(\bBearer\s+)[^\s,;'\"]+/gi;
const KNOWN_TOKEN_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})\b/g;
const PRIVATE_KEY_PATTERN = /-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*?-----END [^-]+ PRIVATE KEY-----/g;

/**
 * Normalize the configured number of history commands to a finite bounded integer.
 */
export function normalizeMaxHistoryCommands(value: number | undefined): number {
  const defaultValue = DEFAULT_CONTEXT_CONFIG.maxHistoryCommands!;
  if (value === undefined || !Number.isFinite(value)) {
    return defaultValue;
  }
  return Math.max(0, Math.min(Math.floor(value), 50));
}

/**
 * Redact common credential forms before shell history is sent to a model provider.
 * This is defense in depth and cannot identify every application-specific secret.
 */
export function redactSensitiveCommand(command: string): string {
  let redacted = command.replace(PRIVATE_KEY_PATTERN, "[REDACTED PRIVATE KEY]");
  redacted = redacted.replace(
    ASSIGNMENT_PATTERN,
    (match: string, key: string, separator: string, value: string) =>
      SENSITIVE_NAME_PATTERN.test(key)
        ? `${key}${separator}${quoteRedactedValue(value)}`
        : match,
  );
  redacted = redacted.replace(
    SECRET_FLAG_PATTERN,
    (_match, prefix: string, value: string) =>
      `${prefix}${
        value.includes("[REDACTED PRIVATE KEY]")
          ? value
          : quoteRedactedValue(value)
      }`,
  );
  redacted = redacted.replace(BEARER_TOKEN_PATTERN, `$1${REDACTED_VALUE}`);
  return redacted.replace(KNOWN_TOKEN_PATTERN, REDACTED_VALUE);
}

function quoteRedactedValue(value: string): string {
  const quote = value[0];
  if (quote === "\"" || quote === "'") {
    return `${quote}${REDACTED_VALUE}${quote}`;
  }
  return REDACTED_VALUE;
}

// Shell history parsing functions
function getHistoryFilePath(): string | null {
  const shell = process.env.SHELL || "";
  const home = os.homedir();
  const isWindows = process.platform === "win32";

  // Windows: Prefer PowerShell PSReadLine history if available
  if (isWindows) {
    const appData =
      process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const psHistoryCandidates = [
      // Windows PowerShell 5.x
      path.join(
        appData,
        "Microsoft",
        "Windows",
        "PowerShell",
        "PSReadLine",
        "ConsoleHost_history.txt"
      ),
      // PowerShell 7+
      path.join(
        appData,
        "Microsoft",
        "PowerShell",
        "PSReadLine",
        "ConsoleHost_history.txt"
      ),
    ];
    for (const psPath of psHistoryCandidates) {
      if (fs.existsSync(psPath)) return psPath;
    }
    // If nothing found on Windows, fall through to shared fallbacks that may exist under Git Bash, MSYS, or Cygwin
  }

  if (shell.includes("zsh")) {
    return process.env.HISTFILE || path.join(home, ".zsh_history");
  } else if (shell.includes("bash")) {
    return process.env.HISTFILE || path.join(home, ".bash_history");
  } else if (shell.includes("fish")) {
    const macFish = path.join(
      home,
      "Library",
      "Application Support",
      "fish",
      "fish_history"
    );
    const linuxFish = path.join(
      home,
      ".local",
      "share",
      "fish",
      "fish_history"
    );
    if (fs.existsSync(macFish)) return macFish;
    return linuxFish;
  }

  // Try common paths as fallback
  const commonPaths = [
    path.join(home, ".zsh_history"),
    path.join(home, ".bash_history"),
    path.join(home, ".local", "share", "fish", "fish_history"),
    path.join(home, "Library", "Application Support", "fish", "fish_history"),
  ];

  for (const histPath of commonPaths) {
    if (fs.existsSync(histPath)) {
      return histPath;
    }
  }

  return null;
}

/**
 * Efficiently read the last N non-empty lines of a file without loading the whole file.
 *
 * Reads the file from the end in fixed-size chunks to avoid loading it entirely.
 * Chunk size is defined by `HISTORY_READ_CHUNK_SIZE_BYTES` (bytes).
 */
function readLastLines({
  filePath,
  maxLines,
}: {
  filePath: string;
  maxLines: number;
}): string[] {
  if (maxLines <= 0) {
    return [];
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const { size } = fs.fstatSync(fd);
    if (size === 0) return [];

    let position = size;
    let accumulator = "";
    const buffer = Buffer.allocUnsafe(
      Math.min(HISTORY_READ_CHUNK_SIZE_BYTES, size)
    );

    const hasEnoughLines = () =>
      (accumulator.match(/\n/g)?.length || 0) >= maxLines + 1;

    while (position > 0 && !hasEnoughLines()) {
      const readLength = Math.min(buffer.length, position);
      position -= readLength;
      fs.readSync(fd, buffer, 0, readLength, position);
      accumulator = buffer.toString("utf8", 0, readLength) + accumulator;
    }

    const allLines = accumulator.split("\n");
    const nonEmpty = allLines.filter((l) => l.trim());
    return nonEmpty.slice(-maxLines);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function getRecentCommands(maxCommands: number): string[] {
  const historyPath = getHistoryFilePath();
  if (!historyPath) {
    return [];
  }

  try {
    // Scrub common credential forms before history enters the model prompt.
    const recentLines = readLastLines({
      filePath: historyPath,
      maxLines: maxCommands,
    });
    if (recentLines.length === 0) {
      return [];
    }
    return redactSensitiveCommand(recentLines.join("\n")).split("\n");
  } catch {
    return [];
  }
}

export function buildContextHistory(contextConfig: ContextConfig): string {
  if (!contextConfig.enabled) {
    return "";
  }

  let historyContext = "";

  // Get recent commands
  const maxCommands = normalizeMaxHistoryCommands(
    contextConfig.maxHistoryCommands,
  );
  const recentCommands = getRecentCommands(maxCommands);
  if (recentCommands.length > 0) {
    historyContext += "\n--- RECENT COMMANDS ---\n";
    historyContext += "Recent shell commands (most recent last):\n";
    recentCommands.forEach((cmd, idx) => {
      historyContext += `${idx + 1}. ${cmd}\n`;
    });
    historyContext += "--- END COMMAND HISTORY ---\n";
  }

  return historyContext;
}
