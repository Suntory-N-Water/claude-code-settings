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

### 依存パッケージとGit hookのインストール

クローンした後に `bun install` を実行すると、lefthookのGit hookも登録されます。

```bash
cd ~/.claude && bun install
```

## settings.jsonをpushする

`settings.json` に機密情報やOTEL関連の設定が入ったまま公開されるのを、Git hookで防ぎます。

- `settings.json` に機密情報かOTEL関連の設定があると、コミットとpushを拒否します
- gitのユーザー名が `sui` か `Claude` でなければ、pushを拒否します
- 許可するユーザー名と、機密情報とみなすキーや値は `scripts/typescript/settings-guard.ts` で変更できます

公開できない項目を除いてpushするときは、このリポジトリでClaude Codeを開き、`/push-settings` を実行します。手元の `settings.json` は変わりません。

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
