import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { initProject, runInitCli } from "./init-project.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FLOW_INDEX_TEMPLATE = readFileSync(
  join(REPO_ROOT, "skills/flow-docs/assets/flow-index.md"),
  "utf8",
);
const PROFILE_TEMPLATE = readFileSync(
  join(REPO_ROOT, "skills/dev-loop/assets/project-profile.md"),
  "utf8",
);

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function captureCli(argv, cwd = REPO_ROOT) {
  const out = [];
  const err = [];
  const code = runInitCli(argv, {
    cwd,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

test("init --host copilot creates .github/copilot/settings.json, docs/flows/INDEX.md, and AGENTS.md <= 5,500 UTF-8 bytes", () => {
  withTempDir("dev-loop-init-copilot-", (dir) => {
    const res = captureCli(["init", "--host", "copilot", "--dir", dir]);
    assert.equal(res.code, 0, res.stderr);

    const settings = JSON.parse(
      readFileSync(join(dir, ".github/copilot/settings.json"), "utf8"),
    );
    assert.equal(settings.enabledPlugins["superpowers@superpowers-marketplace"], true);
    assert.equal(settings.enabledPlugins["dev-loop@dev-loop"], true);
    assert.deepEqual(settings.extraKnownMarketplaces["superpowers-marketplace"], {
      source: { source: "github", repo: "obra/superpowers-marketplace" },
    });
    assert.deepEqual(settings.extraKnownMarketplaces["dev-loop"], {
      source: { source: "github", repo: "divydvd/dev-loop" },
    });
    assert.equal(existsSync(join(dir, ".claude/settings.json")), false);

    const flowIndex = readFileSync(join(dir, "docs/flows/INDEX.md"), "utf8");
    assert.equal(flowIndex, FLOW_INDEX_TEMPLATE);

    const agents = readFileSync(join(dir, "AGENTS.md"), "utf8");
    assert.equal(agents, PROFILE_TEMPLATE);
    assert.ok(Buffer.byteLength(agents, "utf8") <= 5_500);
  });
});

test("init --host claude creates .claude/settings.json and preserves existing settings keys and existing INDEX.md", () => {
  withTempDir("dev-loop-init-claude-", (dir) => {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(
      join(dir, ".claude/settings.json"),
      JSON.stringify(
        {
          permissions: { allow: ["Read"] },
          enabledPlugins: { "custom@acme": true, "dev-loop@dev-loop": false },
          extraKnownMarketplaces: {
            acme: { source: { source: "github", repo: "acme/plugins" } },
          },
        },
        null,
        2,
      ),
    );
    mkdirSync(join(dir, "docs/flows"), { recursive: true });
    writeFileSync(join(dir, "docs/flows/INDEX.md"), "# Custom Flow Index\n");

    const res = captureCli(["--host=claude", "--dir", dir]);
    assert.equal(res.code, 0, res.stderr);

    const settings = JSON.parse(readFileSync(join(dir, ".claude/settings.json"), "utf8"));
    assert.deepEqual(settings.permissions, { allow: ["Read"] });
    assert.equal(settings.enabledPlugins["custom@acme"], true);
    assert.equal(settings.enabledPlugins["superpowers@superpowers-marketplace"], true);
    assert.equal(settings.enabledPlugins["dev-loop@dev-loop"], true);
    assert.deepEqual(settings.extraKnownMarketplaces.acme, {
      source: { source: "github", repo: "acme/plugins" },
    });
    assert.deepEqual(settings.extraKnownMarketplaces["dev-loop"], {
      source: { source: "github", repo: "divydvd/dev-loop" },
    });
    assert.equal(existsSync(join(dir, ".github/copilot/settings.json")), false);

    assert.equal(
      readFileSync(join(dir, "docs/flows/INDEX.md"), "utf8"),
      "# Custom Flow Index\n",
    );
  });
});

test("init --host gemini leaves repository settings untouched and prints exact gemini extension commands", () => {
  withTempDir("dev-loop-init-gemini-", (dir) => {
    const res = captureCli(["init", "--host", "gemini", "--dir", dir]);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(existsSync(join(dir, ".github")), false);
    assert.equal(existsSync(join(dir, ".claude")), false);
    assert.equal(existsSync(join(dir, "docs/flows/INDEX.md")), true);
    assert.equal(existsSync(join(dir, "AGENTS.md")), true);

    assert.match(res.stdout, /gemini extensions install https:\/\/github\.com\/obra\/superpowers/);
    assert.match(res.stdout, /gemini extensions install https:\/\/github\.com\/divydvd\/dev-loop/);
    assert.match(res.stdout, /gemini extensions enable superpowers/);
    assert.match(res.stdout, /gemini extensions enable dev-loop/);
  });
});

test("refuses to overwrite existing ## Dev-loop profile without --force and performs zero disk writes", () => {
  withTempDir("dev-loop-init-existing-profile-", (dir) => {
    const existingAgents = "# Repo\n\n## Dev-loop profile\nCustom rule.\n";
    writeFileSync(join(dir, "AGENTS.md"), existingAgents);

    const res = captureCli(["init", "--host", "copilot", "--dir", dir]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /--force/);
    assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf8"), existingAgents);
    assert.equal(existsSync(join(dir, ".github")), false);
    assert.equal(existsSync(join(dir, "docs")), false);
  });
});

test("--force replaces only top-level ## Dev-loop profile section and overwrites docs/flows/INDEX.md", () => {
  withTempDir("dev-loop-init-force-", (dir) => {
    const existingAgents = [
      "# Acme App",
      "",
      "Intro paragraph.",
      "",
      "## Dev-loop profile",
      "### Commands",
      "Old commands.",
      "",
      "## Architecture Notes",
      "Keep these notes.",
      "",
    ].join("\n");
    writeFileSync(join(dir, "AGENTS.md"), existingAgents);
    mkdirSync(join(dir, "docs/flows"), { recursive: true });
    writeFileSync(join(dir, "docs/flows/INDEX.md"), "# Old Index\n");

    const res = captureCli(["init", "--host", "copilot", "--dir", dir, "--force"]);
    assert.equal(res.code, 0, res.stderr);

    const agents = readFileSync(join(dir, "AGENTS.md"), "utf8");
    assert.match(agents, /^# Acme App\n\nIntro paragraph\./);
    assert.doesNotMatch(agents, /Old commands\./);
    assert.match(agents, /## Dev-loop profile\n/);
    assert.match(agents, /## Architecture Notes\nKeep these notes\./);
    assert.ok(Buffer.byteLength(agents, "utf8") <= 5_500);
    assert.equal(
      readFileSync(join(dir, "docs/flows/INDEX.md"), "utf8"),
      FLOW_INDEX_TEMPLATE,
    );
  });
});

test("ignores ## Dev-loop profile inside fenced code blocks and HTML comments, strips template comments when needed for <= 5,500 UTF-8 bytes, and rejects oversized AGENTS.md cleanly", () => {
  withTempDir("dev-loop-init-utf8-budget-", (dir) => {
    const multiByteLine = "Note — arrow → café 🚀 ".repeat(25); // multi-byte UTF-8
    const preamble = [
      "# Existing Guide",
      "",
      "<!--",
      "## Dev-loop profile",
      "-->",
      "```markdown",
      "## Dev-loop profile",
      "```",
      multiByteLine,
      "",
    ].join("\n");
    writeFileSync(join(dir, "AGENTS.md"), preamble);

    const res = captureCli(["init", "--host", "copilot", "--dir", dir]);
    assert.equal(res.code, 0, res.stderr);

    const merged = readFileSync(join(dir, "AGENTS.md"), "utf8");
    assert.ok(
      Buffer.byteLength(merged, "utf8") <= 5_500,
      `expected <= 5500 UTF-8 bytes, got ${Buffer.byteLength(merged, "utf8")}`,
    );
    assert.ok(merged.startsWith("# Existing Guide\n"));
    assert.match(merged, /\n## Dev-loop profile\n/);
  });

  withTempDir("dev-loop-init-oversized-", (dir) => {
    const huge = `# Huge Repo\n\n${"x".repeat(3_000)}\n`;
    writeFileSync(join(dir, "AGENTS.md"), huge);

    const res = captureCli(["init", "--host", "copilot", "--dir", dir]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /5,?500|5\.5 KB/i);
    assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf8"), huge);
    assert.equal(existsSync(join(dir, ".github")), false);
    assert.equal(existsSync(join(dir, "docs")), false);
  });
});

test("rejects invalid CLI flags, malformed settings.json, and symlink escapes without writing files", () => {
  withTempDir("dev-loop-init-errors-", (dir) => {
    assert.equal(captureCli(["--help"]).code, 0);
    assert.equal(captureCli(["init"]).code, 1);
    assert.equal(captureCli(["init", "--host", "cursor", "--dir", dir]).code, 1);
    assert.equal(captureCli(["init", "--host", "copilot", "--bogus", "--dir", dir]).code, 1);
    assert.equal(captureCli(["init", "extra", "--host", "copilot", "--dir", dir]).code, 1);
    assert.equal(existsSync(join(dir, "AGENTS.md")), false);

    mkdirSync(join(dir, ".github/copilot"), { recursive: true });
    writeFileSync(join(dir, ".github/copilot/settings.json"), "{bad json");
    const badJson = captureCli(["init", "--host", "copilot", "--dir", dir]);
    assert.equal(badJson.code, 1);
    assert.equal(readFileSync(join(dir, ".github/copilot/settings.json"), "utf8"), "{bad json");
    assert.equal(existsSync(join(dir, "AGENTS.md")), false);

    writeFileSync(join(dir, ".github/copilot/settings.json"), "[]");
    const arrayJson = captureCli(["init", "--host", "copilot", "--dir", dir]);
    assert.equal(arrayJson.code, 1);
    assert.equal(existsSync(join(dir, "AGENTS.md")), false);
  });

  withTempDir("dev-loop-init-symlink-", (outer) => {
    const targetDir = join(outer, "repo");
    const outsideFile = join(outer, "outside-agents.md");
    mkdirSync(targetDir);
    writeFileSync(outsideFile, "DO NOT TOUCH\n");
    symlinkSync(outsideFile, join(targetDir, "AGENTS.md"));

    assert.throws(
      () => initProject({ host: "copilot", dir: targetDir, force: true }),
      /symlink/i,
    );
    assert.equal(readFileSync(outsideFile, "utf8"), "DO NOT TOUCH\n");
    assert.equal(existsSync(join(targetDir, ".github")), false);
  });
});
