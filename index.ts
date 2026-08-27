import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenerativeAI } from '@google/generative-ai';
import ModelClient, { isUnexpected } from '@azure-rest/ai-inference';
import { AzureKeyCredential } from '@azure/core-auth';
import { $ } from "bun";
import os from "os";
import fs from "fs";
import path from "path";
import envPaths from "env-paths";

import { DEFAULT_CONTEXT_CONFIG, buildContextHistory } from "./context";
import type { ContextConfig } from "./context";

type ProviderType = "OpenAI" | "Custom" | "Claude" | "Gemini" | "GitHub";

interface Config {
  type: ProviderType;
  apiKey?: string;
  model: string;
  baseURL?: string;
  context?: ContextConfig;
  clipboard?: boolean;
}

const DEFAULT_CONFIG: Config = {
  type: "OpenAI",
  model: "gpt-4.1",
  context: DEFAULT_CONTEXT_CONFIG,
  clipboard: false,
};

function getConfig(): Config {
  const paths = envPaths("uwu", { suffix: "" });
  const configPath = path.join(paths.config, "config.json");

  if (!fs.existsSync(configPath)) {
    try {
      // If the config file doesn't exist, create it with defaults.
      fs.mkdirSync(paths.config, { recursive: true });
      const defaultConfigToFile = {
        ...DEFAULT_CONFIG,
        apiKey: "",
        baseURL: null,
        clipboard: false,
      };
      fs.writeFileSync(
        configPath,
        JSON.stringify(defaultConfigToFile, null, 2)
      );

      // For this first run, use the environment variable for the API key.
      // The newly created file has an empty key, so subsequent runs will also fall back to the env var until the user edits the file.
      return {
        ...DEFAULT_CONFIG,
        apiKey: process.env.OPENAI_API_KEY,
      };
    } catch (error) {
      console.error("Error creating the configuration file at:", configPath);
      console.error("Please check your permissions for the directory.");
      process.exit(1);
    }
  }

  try {
    const rawConfig = fs.readFileSync(configPath, "utf-8");
    const userConfig = JSON.parse(rawConfig);

    // Merge user config with defaults, and also check env for API key as a fallback.
    const mergedConfig = {
      ...DEFAULT_CONFIG,
      ...userConfig,
      apiKey: userConfig.apiKey || process.env.OPENAI_API_KEY,
    };

    // Ensure context config has all defaults filled in
    if (mergedConfig.context) {
      mergedConfig.context = {
        ...DEFAULT_CONTEXT_CONFIG,
        ...mergedConfig.context,
      };
    } else {
      mergedConfig.context = DEFAULT_CONTEXT_CONFIG;
    }

    // Ensure clipboard config has default
    if (mergedConfig.clipboard === undefined) {
      mergedConfig.clipboard = false;
    }

    return mergedConfig;
  } catch (error) {
    console.error(
      "Error reading or parsing the configuration file at:",
      configPath
    );
    console.error("Please ensure it is a valid JSON file.");
    process.exit(1);
  }
}

async function copyToClipboard(text: string): Promise<void> {
  const { execSync } = await import('child_process');
  
  try {
    if (process.platform === "darwin") {
      execSync("pbcopy", { input: text });
    } else if (process.platform === "win32") {
      execSync("clip", { input: text });
    } else {
      // Linux - try xclip first, then xsel
      try {
        execSync("xclip -selection clipboard", { input: text });
      } catch {
        execSync("xsel --clipboard --input", { input: text });
      }
    }
  } catch (error) {
    throw new Error(`Clipboard operation failed: ${error}`);
  }
}

const config = getConfig();

// The rest of the arguments are the command description
const commandDescription = process.argv.slice(2).join(" ").trim();

if (!commandDescription) {
  console.error("Error: No command description provided.");
  console.error("Usage: uwu <command description>");
  process.exit(1);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeResponse(content: string): string {
  if (!content) return "";

  content = content.replace(
    /<\s*think\b[^>]*>[\s\S]*?<\s*\/\s*think\s*>/gi,
    ""
  );

  let lastCodeBlock: string | null = null;
  const codeBlockRegex = /```(?:[^\n]*)\n([\s\S]*?)```/g;
  let m;
  while ((m = codeBlockRegex.exec(content)) !== null) {
    lastCodeBlock = m[1] || '';
  }
  if (lastCodeBlock) {
    content = lastCodeBlock;
  } else {
    content = content.replace(/`/g, "");
  }

  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;

    const looksLikeSentence =
      /^[A-Z][\s\S]*[.?!]$/.test(line) ||
      /\b(user|want|should|shouldn't|think|explain|error|note)\b/i.test(line);
    if (!looksLikeSentence && line.length <= 2000) {
      return line.trim();
    }
  }

  return lines.at(-1)?.trim() || '';
}

async function generateCommand(
  config: Config,
  commandDescription: string
): Promise<string> {
  const envContext = `
Operating System: ${os.type()} ${os.release()} (${os.platform()} - ${os.arch()})
Node.js Version: ${process.version}
Shell: ${process.env.SHELL || "unknown"}
Current Working Directory: ${process.cwd()}
Home Directory: ${os.homedir()}
CPU Info: ${os.cpus()[0]?.model} (${os.cpus().length} cores)
Total Memory: ${(os.totalmem() / 1024 / 1024).toFixed(0)} MB
Free Memory: ${(os.freemem() / 1024 / 1024).toFixed(0)} MB
`;

  // Get directory listing (`ls` on Unix, `dir` on Windows)
  let lsResult = "";
  let lsCommand = "";
  try {
    if (process.platform === "win32") {
      // Use PowerShell-compatible dir for a simple listing
      lsCommand = "dir /b";
      lsResult = await $`cmd /c ${lsCommand}`.text();
    } else {
      lsCommand = "ls";
      lsResult = await $`${lsCommand}`.text();
    }
  } catch (error) {
    lsResult = "Unable to get directory listing";
  }

  // Build command history context if enabled
  const contextConfig = config.context || DEFAULT_CONTEXT_CONFIG;
  const historyContext = buildContextHistory(contextConfig);

  // System prompt
  const systemPrompt = `
You live in a developer's CLI, helping them convert natural language into CLI commands.
Based on the description of the command given, generate the command. Output only the command and nothing else.
Make sure to escape characters when appropriate. The result of \`${lsCommand}\` is given with the command.
This may be helpful depending on the description given. Do not include any other text in your response, except for the command.
Do not wrap the command in quotes.

--- ENVIRONMENT CONTEXT ---
${envContext}
--- END ENVIRONMENT CONTEXT ---

Result of \`${lsCommand}\` in working directory:
${lsResult}
${historyContext}`;

  if (!config.apiKey) {
    console.error("Error: API key not found.");
    console.error(
      "Please provide an API key in your config.json file or by setting the OPENAI_API_KEY environment variable."
    );
    process.exit(1);
  }

  switch (config.type) {
    case "OpenAI":
    case "Custom": {
      const openai = new OpenAI({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
      });
      const response = await openai.chat.completions.create({
        model: config.model,
        messages: [
          { role: "system", content: systemPrompt },
          {
            role: "user",
            content: `Command description: ${commandDescription}`,
          },
        ],
      });
      const raw = response?.choices?.[0]?.message?.content ?? "";
      return sanitizeResponse(String(raw));
    }

    case "Claude": {
      const anthropic = new Anthropic({ apiKey: config.apiKey });
      const response = await anthropic.messages.create({
        model: config.model,
        system: systemPrompt,
        max_tokens: 1024,
        messages: [
          {
            role: "user",
            content: `Command description: ${commandDescription}`,
          },
        ],
      });
      const firstContentBlock = response.content[0];
      const raw = firstContentBlock?.type === "text" ? firstContentBlock.text : "";
      return sanitizeResponse(String(raw));
    }

    case "Gemini": {
      const genAI = new GoogleGenerativeAI(config.apiKey);
      const model = genAI.getGenerativeModel({ model: config.model });
      const prompt = `${systemPrompt}\n\nCommand description: ${commandDescription}`;
      const result = await model.generateContent(prompt);
      const response = await result.response;
      const raw = await response.text();
      return sanitizeResponse(String(raw));
    }

    case "GitHub": {
      const endpoint = config.baseURL ? config.baseURL : "https://models.github.ai/inference";
      const model = config.model ? config.model : "openai/gpt-4.1-nano";
      const github = ModelClient(
        endpoint,
        new AzureKeyCredential(config.apiKey)
      );

      const response = await github.path("/chat/completions").post({
        body: {
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: `Command description: ${commandDescription}` },
          ],
          temperature: 1.0,
          top_p: 1.0,
          model: model,
        },
      });

      if (isUnexpected(response)) {
        throw response.body.error;
      }

      const content = response.body.choices?.[0]?.message?.content;
      return content?.trim() || "";
    }

    default:
      console.error(
        `Error: Unknown provider type "${config.type}" in config.json.`
      );
      process.exit(1);
  }
}

// --- Main Execution ---
try {
  const command = await generateCommand(config, commandDescription);

  // Copy to clipboard if enabled
  if (config.clipboard) {
    try {
      await copyToClipboard(command);
    } catch (clipboardError: unknown) {
      console.error(
        "Warning: Failed to copy to clipboard:",
        getErrorMessage(clipboardError),
      );
    }
  }

  console.log(command);
} catch (error: unknown) {
  console.error("Error generating command:", getErrorMessage(error));
  process.exit(1);
}
