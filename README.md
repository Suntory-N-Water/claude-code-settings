# Claude Code Settings

## セットアップ

### 新規インストール

既存の `.claude` ディレクトリがない場合は、直接クローンできます。

```bash
git clone https://github.com/Suntory-N-Water/claude-code-settings.git ~/.claude
```

### 既存の `.claude` ディレクトリがある場合

既存設定をバックアップしてから完全置換します。

```bash
# 既存設定をバックアップ
mv ~/.claude ~/.claude_backup_$(date +%Y%m%d_%H%M%S)

# 新しい設定をクローン
git clone https://github.com/Suntory-N-Water/claude-code-settings.git ~/.claude
```

## プラグインから使うスキルだけを残す

プラグインのうち使うスキルだけを `~/.claude/skills/` にコピーしてから、プラグインをアンインストールします。

```bash
bun ~/.claude/scripts/typescript/adopt-plugin-skills.ts <plugin>@<marketplace> <skill>...

# 例
bun ~/.claude/scripts/typescript/adopt-plugin-skills.ts mattpocock-skills@claude-plugins-official grilling handoff
```

- 使えるのは、user スコープでインストールしたプラグインだけです
- コピーしたスキルのフォルダには `ORIGIN.md` を置き、コピー元のプラグイン名・バージョン・リポジトリを書きます
- コピーしたスキルは、コピー元のプラグインが更新されても変わりません
