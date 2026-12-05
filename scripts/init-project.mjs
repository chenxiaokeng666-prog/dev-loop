#!/usr/bin/env node
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_AGENTS_BYTES = 5_500;
const VALID_HOSTS = new Set(["copilot", "claude", "gemini"]);
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FLOW_INDEX_ASSET = join(PLUGIN_ROOT, "skills/flow-docs/assets/flow-index.md");
const PROJECT_PROFILE_ASSET = join(PLUGIN_ROOT, "skills/dev-loop/assets/project-profile.md");

const GEMINI_COMMANDS = [
  "gemini extensions install https://github.com/obra/superpowers",
  "gemini extensions install https://github.com/divydvd/dev-loop",
  "gemini extensions enable superpowers",
  "gemini extensions enable dev-loop",
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertSafeTargetSegments(realRoot, segments) {
  let current = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]);
    const rel = segments.slice(0, i + 1).join("/");
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to traverse symlink (symbolic link) inside target directory: ${rel}`);
    }
    const isLeaf = i === segments.length - 1;
    if (!isLeaf && !stat.isDirectory()) {
      throw new Error(`Expected directory at ${rel}`);
    }
    if (isLeaf && stat.isDirectory()) {
      throw new Error(`Expected file at ${rel}, found directory`);
    }
  }
  return current;
}

function findDevLoopProfileRange(text) {
  const lines = text.split("\n");
  let offset = 0;
  let inFence = null;
  let inHtmlComment = false;
  let sectionStart = -1;

  for (const line of lines) {
    const lineStart = offset;
    offset += line.length + 1;

    if (inFence) {
      const closeRe = new RegExp(`^ {0,3}${inFence.char}{${inFence.len},}[ \\t]*$`);
      if (closeRe.test(line)) inFence = null;
      continue;
    }

    if (inHtmlComment) {
      const closeIdx = line.lastIndexOf("-->");
      const openIdx = line.lastIndexOf("<!--");
      if (closeIdx !== -1 && closeIdx > openIdx) inHtmlComment = false;
      continue;
    }

    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      inFence = { char: fenceMatch[1][0], len: fenceMatch[1].length };
      continue;
    }

    if (line.includes("<!--")) {
      const lastOpen = line.lastIndexOf("<!--");
      const lastClose = line.lastIndexOf("-->");
      if (lastOpen > lastClose) inHtmlComment = true;
      if (line.trimStart().startsWith("<!--")) continue;
    }

    const headingMatch = line.match(/^(#{1,2})\s+(.*)$/);
    if (!headingMatch) continue;
    if (sectionStart === -1) {
      if (headingMatch[1] === "##" && headingMatch[2].trim() === "Dev-loop profile") {
        sectionStart = lineStart;
      }
    } else {
      return { start: sectionStart, end: lineStart };
    }
  }

  return sectionStart === -1 ? null : { start: sectionStart, end: text.length };
}

function stripTemplateComments(markdown) {
  return `${markdown.replace(/<!--[\s\S]*?-->\n?/g, "").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

function planAgentsContent(agentsPath, profileTemplate, force) {
  const fullProfile = `${profileTemplate.replace(/\r\n/g, "\n").trimEnd()}\n`;
  if (!existsSync(agentsPath)) {
    const bytes = Buffer.byteLength(fullProfile, "utf8");
    if (bytes > MAX_AGENTS_BYTES) {
      throw new Error(`Starter AGENTS.md exceeds ${MAX_AGENTS_BYTES} UTF-8 bytes (< 5.5 KB).`);
    }
    return { content: fullProfile, bytes, action: "created" };
  }

  const existing = readFileSync(agentsPath, "utf8").replace(/\r\n/g, "\n");
  if (existing.trim().length === 0) {
    return { content: fullProfile, bytes: Buffer.byteLength(fullProfile, "utf8"), action: "created" };
  }

  const existingRange = findDevLoopProfileRange(existing);
  if (existingRange && !force) {
    throw new Error(
      "AGENTS.md already contains a '## Dev-loop profile' section; pass --force to replace it.",
    );
  }

  const compose = (profileBlock) => {
    const trimmedBlock = profileBlock.trim();
    if (!existingRange) {
      return `${existing.replace(/\s*$/, "")}\n\n${trimmedBlock}\n`;
    }
    const before = existing.slice(0, existingRange.start).replace(/\s*$/, "");
    const after = existing.slice(existingRange.end).replace(/^\s*/, "");
    const prefix = before ? `${before}\n\n` : "";
    const suffix = after ? `\n\n${after.replace(/\s*$/, "")}\n` : "\n";
    return `${prefix}${trimmedBlock}${suffix}`;
  };

  for (const candidateBlock of [fullProfile, stripTemplateComments(fullProfile)]) {
    const nextContent = compose(candidateBlock);
    const bytes = Buffer.byteLength(nextContent, "utf8");
    if (bytes <= MAX_AGENTS_BYTES) {
      return {
        content: nextContent,
        bytes,
        action: existingRange ? "replaced" : "appended",
      };
    }
  }

  throw new Error(
    `AGENTS.md would exceed ${MAX_AGENTS_BYTES} UTF-8 bytes (< 5.5 KB limit); shorten existing AGENTS.md content first.`,
  );
}

function planSettingsContent(realRoot, host) {
  if (host === "gemini") return null;
  const segments =
    host === "copilot" ? [".github", "copilot", "settings.json"] : [".claude", "settings.json"];
  const relPath = segments.join("/");
  const settingsPath = assertSafeTargetSegments(realRoot, segments);
  let existing = {};
  const existed = existsSync(settingsPath);
  if (existed) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
    } catch (err) {
      throw new Error(`Invalid JSON in ${relPath}: ${err.message}`);
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`${relPath} must contain a top-level JSON object.`);
    }
    if (parsed.enabledPlugins !== undefined && !isPlainObject(parsed.enabledPlugins)) {
      throw new Error(`${relPath}: enabledPlugins must be a JSON object.`);
    }
    if (
      parsed.extraKnownMarketplaces !== undefined &&
      !isPlainObject(parsed.extraKnownMarketplaces)
    ) {
      throw new Error(`${relPath}: extraKnownMarketplaces must be a JSON object.`);
    }
    existing = parsed;
  }

  const merged = {
    ...existing,
    enabledPlugins: {
      ...(existing.enabledPlugins ?? {}),
      "superpowers@superpowers-marketplace": true,
      "dev-loop@dev-loop": true,
    },
    extraKnownMarketplaces: {
      ...(existing.extraKnownMarketplaces ?? {}),
      "superpowers-marketplace": {
        source: { source: "github", repo: "obra/superpowers-marketplace" },
      },
      "dev-loop": {
        source: { source: "github", repo: "divydvd/dev-loop" },
      },
    },
  };

  return {
    path: settingsPath,
    content: `${JSON.stringify(merged, null, 2)}\n`,
    action: existed ? "merged" : "created",
  };
}

export function initProject({ host, dir = process.cwd(), force = false } = {}) {
  if (!VALID_HOSTS.has(host)) {
    throw new Error(`Invalid or missing --host "${host ?? ""}". Expected copilot, claude, or gemini.`);
  }
  const resolvedDir = resolve(dir);
  const dirStat = lstatSync(resolvedDir, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory()) {
    throw new Error(`Target directory does not exist or is not a directory: ${resolvedDir}`);
  }
  const realRoot = realpathSync(resolvedDir);

  const settingsPlan = planSettingsContent(realRoot, host);
  const flowIndexPath = assertSafeTargetSegments(realRoot, ["docs", "flows", "INDEX.md"]);
  const agentsPath = assertSafeTargetSegments(realRoot, ["AGENTS.md"]);

  const flowTemplate = `${readFileSync(FLOW_INDEX_ASSET, "utf8").replace(/\r\n/g, "\n").trimEnd()}\n`;
  const profileTemplate = readFileSync(PROJECT_PROFILE_ASSET, "utf8");
  const agentsPlan = planAgentsContent(agentsPath, profileTemplate, Boolean(force));
  const flowExists = existsSync(flowIndexPath);
  const writeFlowIndex = !flowExists || Boolean(force);

  if (settingsPlan) {
    mkdirSync(dirname(settingsPlan.path), { recursive: true });
    writeFileSync(settingsPlan.path, settingsPlan.content, "utf8");
  }
  if (writeFlowIndex) {
    mkdirSync(dirname(flowIndexPath), { recursive: true });
    writeFileSync(flowIndexPath, flowTemplate, "utf8");
  }
  writeFileSync(agentsPath, agentsPlan.content, "utf8");

  return {
    host,
    dir: realRoot,
    settingsPath: settingsPlan ? settingsPlan.path : null,
    flowIndexPath,
    agentsPath,
    agentsBytes: agentsPlan.bytes,
    actions: {
      settings: settingsPlan ? settingsPlan.action : "none",
      flowIndex: !flowExists ? "created" : force ? "overwritten" : "preserved",
      agents: agentsPlan.action,
    },
    instructions: host === "gemini" ? [...GEMINI_COMMANDS] : [],
  };
}

const USAGE = [
  "Usage: dev-loop init --host <copilot|claude|gemini> [--dir <path>] [--force]",
  "",
  "Options:",
  "  --host <copilot|claude|gemini>  Target coding CLI host (required)",
  "  --dir <path>                    Target project directory (default: current directory)",
  "  --force                         Replace existing '## Dev-loop profile' and docs/flows/INDEX.md",
  "  -h, --help                      Show this help message",
].join("\n");

export function parseInitArgs(argv, cwd = process.cwd()) {
  const args = argv[0] === "init" ? argv.slice(1) : [...argv];
  let host = null;
  let dir = cwd;
  let force = false;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--host") {
      if (i + 1 >= args.length) throw new Error("Missing value for --host.");
      host = args[++i];
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
    } else if (arg === "--dir") {
      if (i + 1 >= args.length) throw new Error("Missing value for --dir.");
      dir = resolve(cwd, args[++i]);
    } else if (arg.startsWith("--dir=")) {
      dir = resolve(cwd, arg.slice("--dir=".length));
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  return { host, dir, force, help };
}

export function runInitCli(
  argv,
  {
    cwd = process.cwd(),
    stdout = (line) => console.log(line),
    stderr = (line) => console.error(line),
  } = {},
) {
  try {
    const parsed = parseInitArgs(argv, cwd);
    if (parsed.help) {
      stdout(USAGE);
      return 0;
    }
    const result = initProject(parsed);
    if (result.settingsPath) {
      stdout(`settings (${result.actions.settings}): ${result.settingsPath}`);
    }
    stdout(`flow index (${result.actions.flowIndex}): ${result.flowIndexPath}`);
    stdout(`AGENTS.md (${result.actions.agents}, ${result.agentsBytes} B): ${result.agentsPath}`);
    if (result.instructions.length > 0) {
      stdout("Run these Gemini CLI commands to install and enable the extensions:");
      for (const cmd of result.instructions) stdout(`  ${cmd}`);
    }
    return 0;
  } catch (err) {
    stderr(`dev-loop init error: ${err.message}`);
    return 1;
  }
}

export function isDirectCliExecution(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return resolve(argv1) === fileURLToPath(metaUrl);
  }
}

if (isDirectCliExecution(import.meta.url)) {
  process.exitCode = runInitCli(process.argv.slice(2));
}
