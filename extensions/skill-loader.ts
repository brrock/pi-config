import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatSkillsForPrompt, loadSkills } from "@earendil-works/pi-coding-agent";

type SkillEntry = {
  repo: string;
  skills?: string[];
};

type SkillManifest = {
  skills: SkillEntry[];
};

type LoadedManifest = {
  manifestPath: string;
  entries: SkillEntry[];
  skillNames: string[];
  skillPaths: string[];
};

const MANIFEST_FILE = ".skills.jsonc";
const INSTALL_ROOT = join(homedir(), ".config", "skilllaoder");

const resourceLoaderModulePath = "/Users/benjyross/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/core/resource-loader.js";
const PATCH_FLAG = "__skillLoaderPatched__";

function stripJsonComments(input: string) {
  let output = "";
  let inString = false;
  let quote = "";
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    const next = input[i + 1] ?? "";

    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        inString = false;
        quote = "";
      }
      continue;
    }

    if (char === '"' || char === "'") {
      inString = true;
      quote = char;
      output += char;
      continue;
    }

    if (char === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") i += 1;
      output += "\n";
      continue;
    }

    if (char === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }

    output += char;
  }

  return output.replace(/,\s*([}\]])/g, "$1");
}

function parseManifest(filePath: string): SkillManifest {
  const raw = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(stripJsonComments(raw)) as unknown;

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { skills?: unknown }).skills)
  ) {
    throw new Error(`${MANIFEST_FILE} must be an object with a skills array`);
  }

  const skills = (parsed as { skills: unknown[] }).skills.map((entry) => {
    if (typeof entry !== "object" || entry === null || typeof (entry as { repo?: unknown }).repo !== "string") {
      throw new Error(`Each ${MANIFEST_FILE} entry must include a string repo field`);
    }

    const repo = (entry as { repo: string }).repo.trim();
    const skillList = (entry as { skills?: unknown }).skills;

    if (skillList !== undefined && !Array.isArray(skillList)) {
      throw new Error(`skills for repo ${repo} must be an array of skill names`);
    }

    return {
      repo,
      skills: Array.isArray(skillList)
        ? skillList.map(String).map((name) => name.trim()).filter(Boolean)
        : undefined,
    } satisfies SkillEntry;
  });

  return { skills };
}

function findManifest(startDir: string) {
  let current = resolve(startDir);

  while (true) {
    const candidate = join(current, MANIFEST_FILE);
    if (existsSync(candidate)) return candidate;

    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function packageDirFor(source: string) {
  const safeName = source.replace(/[^a-zA-Z0-9._-]+/g, "__");
  return join(INSTALL_ROOT, "packages", safeName);
}

function installedSkillPaths(packageDir: string) {
  const skillsDir = join(packageDir, ".agents", "skills");
  if (!existsSync(skillsDir)) return [] as string[];

  return readdirSync(skillsDir)
    .map((entry) => join(skillsDir, entry, "SKILL.md"))
    .filter((filePath) => existsSync(filePath));
}

function ensureInstalled(entry: SkillEntry) {
  const packageDir = packageDirFor(entry.repo);
  mkdirSync(packageDir, { recursive: true });

  const installedPaths = installedSkillPaths(packageDir);
  if (installedPaths.length > 0) {
    if (!entry.skills?.length) return packageDir;
    const installedNames = new Set(installedPaths.map((skillPath) => basename(dirname(skillPath))));
    if (entry.skills.every((name) => installedNames.has(name))) return packageDir;
  }

  const args = ["skills", "add", entry.repo, "-y", "--copy", "--project"];
  for (const skillName of entry.skills ?? []) {
    args.push("--skill", skillName);
  }

  const result = spawnSync("bunx", args, {
    cwd: packageDir,
    encoding: "utf8",
    env: process.env,
  });

  if (result.status !== 0) {
    const stderr = (result.stderr || result.stdout || "unknown error").trim();
    throw new Error(`Failed to install ${entry.repo}: ${stderr}`);
  }

  return packageDir;
}

function loadConfiguredSkills(cwd: string): LoadedManifest | undefined {
  const manifestPath = findManifest(cwd);
  if (!manifestPath) return undefined;

  const manifest = parseManifest(manifestPath);
  const dedupedEntries = new Map<string, SkillEntry>();

  for (const entry of manifest.skills) {
    if (!entry.repo) continue;
    dedupedEntries.set(entry.repo, entry);
  }

  const skillPaths: string[] = [];

  for (const entry of dedupedEntries.values()) {
    const installedPaths = installedSkillPaths(ensureInstalled(entry));
    const allowed = entry.skills?.length ? new Set(entry.skills) : undefined;

    for (const skillPath of installedPaths) {
      const skillName = basename(dirname(skillPath));
      if (!allowed || allowed.has(skillName)) {
        skillPaths.push(skillPath);
      }
    }
  }

  const skillNames = skillPaths.map((skillPath) => basename(dirname(skillPath))).filter(Boolean);

  return {
    manifestPath,
    entries: [...dedupedEntries.values()],
    skillNames,
    skillPaths,
  };
}

async function patchPiSkillDiscovery() {
  const globalState = globalThis as Record<string, unknown>;
  if (globalState[PATCH_FLAG]) return;

  const resourceLoaderModule = await import(pathToFileURL(resourceLoaderModulePath).href) as {
    DefaultResourceLoader: {
      prototype: {
        updateSkillsFromPaths: (skillPaths: string[], metadataByPath?: Map<string, unknown>) => void;
      };
    };
  };

  const { DefaultResourceLoader } = resourceLoaderModule;
  const original = DefaultResourceLoader.prototype.updateSkillsFromPaths;

  DefaultResourceLoader.prototype.updateSkillsFromPaths = function patchedUpdateSkillsFromPaths(
    this: {
      cwd: string;
      agentDir: string;
      skills: unknown[];
      skillDiagnostics: unknown[];
      lastSkillPaths: string[];
      extensionSkillSourceInfos: Map<string, unknown>;
      findSourceInfoForPath?: (path: string, extensionSkillSourceInfos: Map<string, unknown>, metadataByPath?: Map<string, unknown>) => unknown;
      getDefaultSourceInfoForPath?: (path: string) => unknown;
    },
    skillPaths: string[],
    metadataByPath?: Map<string, unknown>,
  ) {
    const manifest = loadConfiguredSkills(this.cwd);
    if (!manifest) {
      return original.call(this, skillPaths, metadataByPath);
    }

    const skillsResult = loadSkills({
      cwd: this.cwd,
      agentDir: this.agentDir,
      skillPaths: manifest.skillPaths,
      includeDefaults: false,
    });

    this.lastSkillPaths = manifest.skillPaths;
    this.skills = skillsResult.skills.map((skill) => ({
      ...skill,
      sourceInfo:
        this.findSourceInfoForPath?.(skill.filePath, this.extensionSkillSourceInfos, metadataByPath) ??
        skill.sourceInfo ??
        this.getDefaultSourceInfoForPath?.(skill.filePath),
    }));
    this.skillDiagnostics = skillsResult.diagnostics;
  };

  globalState[PATCH_FLAG] = true;
}

export default async function skillLoaderExtension(pi: ExtensionAPI) {
  await patchPiSkillDiscovery();
  let currentManifest: LoadedManifest | undefined;

  async function refresh(cwd: string) {
    currentManifest = loadConfiguredSkills(cwd);
    return currentManifest;
  }

  pi.on("session_start", async (_event, ctx) => {
    const manifest = await refresh(ctx.cwd);
    if (!manifest || !ctx.hasUI) return;

    ctx.ui.notify(
      `skillloader: ${manifest.skillNames.length} project skill${manifest.skillNames.length === 1 ? "" : "s"} from ${manifest.manifestPath}`,
      "info",
    );
  });

  pi.on("input", async (event, ctx) => {
    if (!event.text.startsWith("/skill:")) return { action: "continue" as const };

    const manifest = currentManifest ?? (await refresh(ctx.cwd));
    if (!manifest) return { action: "continue" as const };

    const command = event.text.slice("/skill:".length).trim();
    const skillName = command.split(/\s+/)[0] ?? "";

    if (!manifest.skillNames.includes(skillName)) {
      if (ctx.hasUI) {
        ctx.ui.notify(`Blocked /skill:${skillName}. Allowed skills: ${manifest.skillNames.join(", ") || "none"}`, "error");
      }
      return { action: "handled" as const };
    }

    return { action: "continue" as const };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const manifest = currentManifest ?? (await refresh(ctx.cwd));
    if (!manifest) return;

    const allowed = new Set(manifest.skillNames);
    const filteredSkills = (event.systemPromptOptions.skills ?? []).filter((skill) => allowed.has(skill.name));
    const formattedSkills = formatSkillsForPrompt(filteredSkills);
    const withoutSkills = event.systemPrompt.replace(
      /\n\nThe following skills provide specialized instructions[\s\S]*?<\/available_skills>/,
      "",
    );

    return {
      systemPrompt: withoutSkills.replace(/\nCurrent date:/, `${formattedSkills}\nCurrent date:`),
    };
  });

  pi.registerCommand("skillloader-status", {
    description: `Show ${MANIFEST_FILE} skill restrictions`,
    handler: async (_args, ctx) => {
      const manifest = currentManifest ?? (await refresh(ctx.cwd));
      if (!manifest) {
        ctx.ui.notify(`No ${MANIFEST_FILE} found`, "info");
        return;
      }

      ctx.ui.notify(
        [`manifest: ${manifest.manifestPath}`, `skills: ${manifest.skillNames.join(", ") || "none"}`].join("\n"),
        "info",
      );
    },
  });

  pi.registerCommand("skillloader-sync", {
    description: `Reinstall skills from ${MANIFEST_FILE} and reload`,
    handler: async (_args, ctx) => {
      const manifestPath = findManifest(ctx.cwd);
      if (!manifestPath) {
        ctx.ui.notify(`No ${MANIFEST_FILE} found`, "info");
        return;
      }

      const manifest = parseManifest(manifestPath);
      const dedupedEntries = new Map<string, SkillEntry>();
      for (const entry of manifest.skills) {
        if (!entry.repo) continue;
        dedupedEntries.set(entry.repo, entry);
      }

      for (const entry of dedupedEntries.values()) {
        rmSync(packageDirFor(entry.repo), { recursive: true, force: true });
        ensureInstalled(entry);
      }

      await ctx.reload();
    },
  });
}
