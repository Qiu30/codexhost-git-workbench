<div align="center">
  <img src="assets/icon.png" width="76" height="76" alt="">
  <h1>Git Workbench · Git 工作台</h1>
  <p>在 CodexHost 的底部面板查看提交历史、本地变更和每轮 AI 改动。</p>
  <p>
    <a href="https://github.com/Qiu30/codexhost-git-workbench/releases/latest">下载最新版</a> ·
    <a href="#安装">安装</a> ·
    <a href="#english">English</a> ·
    <a href="https://github.com/Qiu30/codexhost-git-workbench/issues">反馈问题</a>
  </p>
</div>

![提交历史、分支关系、变更文件和提交详情](assets/history.png)

## 安装

1. 在 CodexHost 的「插件」中心点击「导入插件」，选择 GitHub，填入 `Qiu30/codexhost-git-workbench`。
2. 也可以从 [GitHub Releases](https://github.com/Qiu30/codexhost-git-workbench/releases/latest) 下载 `git-workbench-<版本号>.zip`，直接导入 ZIP。请跳过 GitHub 自动生成的 Source code 压缩包。
3. 确认插件已启用，在 CH Web 打开一个本地项目会话。点击底部的 **Git** 展开工作台。

本插件使用 CodexHost 的 Web 界面入口和 Node.js 后端。查看本地仓库时，运行 Host 的机器需要能执行 Git，并支持 `git cat-file --batch-command -z`。远程会话支持按轮次查看 AI 改动，暂不提供远程仓库历史、Blame 或分支操作。

## 从改动追溯到提交

### 本地变更

选择文件即可预览差异。已暂存文件比较 HEAD 与暂存区，未暂存文件比较暂存区与工作区。同一文件可以同时出现在两组中。未跟踪文件按需展开。

![深色模式下的本地变更分组与并排代码差异](assets/changes.png)

### 双侧 Blame

在提交历史中双击变更文件，左侧保留文件树，右侧显示 Diff。点击 **Blame** 同时查看两侧的作者和日期，悬停查看摘要，点击已提交行的标注跳到原提交。未提交行会单独标记。

![同一段代码在修改前后的作者、日期和行号](assets/blame.png)

### AI 改动

点击会话改动卡片里的文件名或打开按钮，查看这一轮的改动。同一文件的多次编辑按片段展示。在工作台设置里可以关闭此入口，或选择自动展开和最大化。无法读取该轮改动时会交回原生入口处理。

![按会话轮次查看一个文件的两段 AI 改动](assets/ai-diff.png)

## 操作速查

| 在哪里 | 怎么操作 |
| --- | --- |
| 提交历史 | 选择分支或标签，按提交信息、SHA 或作者筛选。点击提交查看变更文件和详情。 |
| 文件审查 | 用鼠标侧键或 `Alt + ← / →` 前进、后退。按 `F7` 或 `Shift + F7` 切换变更位置，按 `Esc` 返回。 |
| 分支与同步 | 在分支菜单中创建或切换分支。用 Fetch 抓取更新，Pull 仅允许快进。Push 前可查看待推送的提交和文件。 |

**权限与限制**　后端通过 Node.js 的 `execFile` 调用本机 Git。切换分支会改变工作区，Fetch、Pull 和 Push 会按仓库配置访问远端。Git 可能使用本机配置的凭据助手和钩子，请仅在可信仓库使用。插件不提供强制推送。文本 Diff 每侧最多 384 KiB、6,000 行，单行最多 16,000 个字符。二进制文件只显示提示。

## English

Git Workbench brings the commit graph, working tree and per-turn AI edits into the bottom panel of CH Web. Open a changed file to compare revisions. Turn on **Blame** to see the author and date on both sides, then click an annotation to open the originating commit.

**Install** · In the CodexHost plugin center, import `Qiu30/codexhost-git-workbench` from GitHub or select the packaged ZIP from [Releases](https://github.com/Qiu30/codexhost-git-workbench/releases/latest). Enable the extension and open a project in CH Web. The GitHub source archives do not contain the built plugin.

**Local repositories** · The Node.js backend runs the host’s Git executable. Use a Git version that supports `git cat-file --batch-command -z`. Switch or create branches, fetch, pull with fast-forward only, and preview outgoing commits before pushing. Git uses your repository settings, hooks and credential helpers. Work with trusted repositories only.

**Remote sessions** · Open a conversation’s changes card to review edits for that turn. Repository history, Blame and branch operations are limited to local repositories.

## 本地构建 · Build

使用 Node.js 24，在仓库根目录运行以下命令。构建产物位于 `dist/`。

```sh
npm ci
npm run build
```

界面示例使用演示仓库和模拟的 AI 会话数据。提交关系图改编自 [CodexHost](https://github.com/BytePioneer-AI/codex-host)，许可见 [graph.LICENSE](graph.LICENSE)。发布包中的 `THIRD_PARTY_NOTICES.txt` 收录了第三方许可声明。
