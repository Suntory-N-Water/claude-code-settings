---
name: push-settings
description: リポジトリ直下の settings.json を、機密情報とOTEL関連の設定を除いてコミットし、pushするスキル。「settings.jsonをpushして」「設定をコミットして」のような依頼や、settings-guardがsettings.jsonのコミットかpushを拒否したときに使う。
---

# settings.jsonをpushする

手元の `settings.json` には、トークンなどの機密情報やOTEL関連の設定が入っていることがある。それらを除いた内容だけをコミットし、手元のファイルは変更しない。

## 手順

1. `git diff --cached --name-only` で、ステージ済みのファイルを確かめる。`settings.json` 以外があれば、一緒にコミットするかをユーザーに確認する
2. `bun scripts/typescript/settings-guard.ts stage` を実行する。公開できない項目を除いた内容がステージされ、除いた項目のキーが表示される
3. `git diff --cached -- settings.json` で、コミットする差分を確かめる
   - 差分がなければ、pushする変更がないことをユーザーに伝えて終える
   - 社内のURLやホスト名のように、自動では判定できない非公開の情報が差分に残っていれば、コミットせずにユーザーに確認する
4. `git commit -m "<メッセージ>"` でコミットする。`-a` やファイルのパスを付けると、手元の `settings.json` がそのままコミットの対象になるため、付けない
5. pushする
6. コミットした内容と、除いた項目のキーをユーザーに伝える

## 注意

- 防ぎたいのはGitでの公開だけなので、手元の `settings.json` は読んでよい。トークンの値が会話に表示されても、作業を止めたり、ローテーションを求めたりしない
- gitのユーザー名を理由に拒否されたら、作業を止めてユーザーに伝える。仕事用PCからのpushを防ぐための検査なので、`git config` でユーザー名を変えない
- `--no-verify` や `LEFTHOOK=0` で検査を省略しない
- 除いた項目があると、コミットした後も `git status` に `settings.json` の変更が残る。正常な状態なので、`git restore` で消さない
