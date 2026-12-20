#!/usr/bin/env -S bun run --silent
/**
 * プラグインのスキルを ~/.claude/skills/ にコピーし、プラグインをアンインストールする。
 * 各スキルのフォルダには、どのプラグインからコピーしたかを ORIGIN.md に書く。
 *
 * 使い方: bun ~/.claude/scripts/typescript/adopt-plugin-skills.ts <plugin>@<marketplace> <skill>...
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative } from 'pathe';

const CLAUDE_DIR = join(homedir(), '.claude');
const SKILLS_DIR = join(CLAUDE_DIR, 'skills');
const INSTALLED_PLUGINS_PATH = join(CLAUDE_DIR, 'plugins', 'installed_plugins.json');

/** installed_plugins.json のインストール情報 */
type Installation = {
  scope: string;
  installPath: string;
  version: string;
  gitCommitSha?: string;
};

/** プラグインの .claude-plugin/plugin.json のうち、このスクリプトが使う項目 */
type PluginManifest = {
  skills?: string[];
  repository?: string | { url?: string };
  homepage?: string;
};

/** コピー元として見つけたスキル */
type FoundSkill = {
  requestedName: string;
  sourceDir: string;
};

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf-8')) as T;
}

/** user スコープのインストール情報を返す。ここで取り込んだスキルは全プロジェクトで使うため、user スコープだけを対象にする */
function findUserInstallation(pluginId: string): Installation {
  const installed = readJson<{ plugins: Record<string, Installation[]> }>(INSTALLED_PLUGINS_PATH);
  const installation = installed.plugins[pluginId]?.find((entry) => entry.scope === 'user');
  if (!installation) {
    fail(`${pluginId} は user スコープにインストールされていません`);
  }
  return installation;
}

function readManifest(installPath: string): PluginManifest {
  const manifestPath = join(installPath, '.claude-plugin', 'plugin.json');
  return existsSync(manifestPath) ? readJson<PluginManifest>(manifestPath) : {};
}

/** SKILL.md を持つディレクトリを返す。plugin.json に skills があればそれを使い、なければ skills/ 以下を探す */
function listSkillDirs(installPath: string, manifest: PluginManifest): string[] {
  if (manifest.skills) {
    return manifest.skills.map((path) => join(installPath, path));
  }
  const found: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) {
      return;
    }
    if (existsSync(join(dir, 'SKILL.md'))) {
      found.push(dir);
      return;
    }
    for (const entry of readdirSync(dir)) {
      const child = join(dir, entry);
      if (statSync(child).isDirectory()) {
        walk(child);
      }
    }
  };
  walk(join(installPath, 'skills'));
  return found;
}

/** SKILL.md の frontmatter の name を返す */
function readSkillName(skillDir: string): string | undefined {
  const content = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');
  const frontmatter = content.match(/^---\n([\s\S]*?)\n---/)?.[1];
  return frontmatter?.match(/^name:\s*['"]?([^'"\n]+?)['"]?\s*$/m)?.[1];
}

function findSkills(skillDirs: string[], names: string[]): FoundSkill[] {
  return names.map((name) => {
    const sourceDir = skillDirs.find(
      (dir) => basename(dir) === name || readSkillName(dir) === name,
    );
    if (!sourceDir) {
      const available = skillDirs.map((dir) => basename(dir)).join(', ');
      fail(`スキル ${name} がプラグインにありません。あるスキル: ${available}`);
    }
    return { requestedName: name, sourceDir };
  });
}

function repositoryUrl(manifest: PluginManifest): string | undefined {
  if (typeof manifest.repository === 'string') {
    return manifest.repository;
  }
  return manifest.repository?.url ?? manifest.homepage;
}

function renderOrigin(params: {
  pluginId: string;
  installation: Installation;
  skillPath: string;
  repository: string | undefined;
}): string {
  const { pluginId, installation, skillPath, repository } = params;
  const commit = installation.gitCommitSha
    ? `（コミット \`${installation.gitCommitSha.slice(0, 7)}\`）`
    : '';
  const lines = [
    '# コピー元のプラグイン',
    '',
    `このスキルは、\`${pluginId}\`プラグインのスキルをコピーしたものです。コピーなので、コピー元のプラグインが更新されても、このスキルの中身は変わりません。`,
    '',
    `- プラグイン: \`${pluginId}\``,
    `- バージョン: ${installation.version}${commit}`,
    `- プラグイン内の場所: \`${skillPath}\``,
    ...(repository ? [`- リポジトリ: ${repository}`] : []),
    `- コピーした日: ${new Date().toISOString().slice(0, 10)}`,
    '',
  ];
  return lines.join('\n');
}

function main() {
  const [pluginId, ...skillNames] = process.argv.slice(2);
  if (!pluginId?.includes('@') || skillNames.length === 0) {
    fail(
      '使い方: bun ~/.claude/scripts/typescript/adopt-plugin-skills.ts <plugin>@<marketplace> <skill>...',
    );
  }

  const installation = findUserInstallation(pluginId);
  const manifest = readManifest(installation.installPath);
  const skills = findSkills(listSkillDirs(installation.installPath, manifest), skillNames);

  // 途中で止まって一部だけコピーされた状態にならないよう、コピー先の衝突を先にすべて確かめる
  const conflicts = skills
    .map((skill) => join(SKILLS_DIR, basename(skill.sourceDir)))
    .filter((dest) => existsSync(dest));
  if (conflicts.length > 0) {
    fail(`コピー先がすでにあります: ${conflicts.join(', ')}`);
  }

  for (const skill of skills) {
    const dest = join(SKILLS_DIR, basename(skill.sourceDir));
    cpSync(skill.sourceDir, dest, { recursive: true });
    const origin = renderOrigin({
      pluginId,
      installation,
      skillPath: relative(installation.installPath, skill.sourceDir),
      repository: repositoryUrl(manifest),
    });
    writeFileSync(join(dest, 'ORIGIN.md'), origin);
    console.log(`コピーした: ${skill.requestedName} → ${dest}`);
  }

  const result = spawnSync('claude', ['plugin', 'uninstall', pluginId, '--scope', 'user'], {
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    fail(`${pluginId} のアンインストールに失敗しました。スキルのコピーは済んでいます`);
  }
}

main();
