import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

const MAX_DIFF_CHARS = 16000;
const REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_SYSTEM_PROMPT = [
  "你是资深软件工程师，请根据提供的 Git 变更生成一条简洁、准确的中文 Git 提交说明。",
  "要求：",
  "1. 遵循 Conventional Commits 规范（如 feat: / fix: / refactor: / style: / chore: / docs: / perf:），必要时可带简短 scope。",
  "2. 首行标题控制在 50 个字符以内，直述核心改动目的，不加句号。",
  "3. 若改动较复杂，可空一行后用 2~4 条简洁要点说明关键变化；简单改动只需一行标题。",
  "4. 只输出最终提交说明纯文本，不要包含代码块标记、解释或前后缀。",
].join("\n");

function isLocalHost(hostname) {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

export function normalizeEndpoint(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) throw new Error("请填写 API Base URL。");
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("API Base URL 格式无效。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error("API Base URL 仅支持 http 或 https 协议。");
  const path = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = /\/chat\/completions$/i.test(path) ? path : path + "/chat/completions";
  return { endpoint: parsed.toString(), origin: parsed.origin, local: isLocalHost(parsed.hostname) };
}

export function cleanModelOutput(raw) {
  let text = String(raw ?? "").replace(/\r\n/g, "\n");
  // Strip optional reasoning blocks from thinking models.
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fence = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/s.exec(text);
  if (fence) text = fence[1].trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

async function collectChangeContext(git, root, amend) {
  const recentRaw = await git(
    root,
    ["log", "--no-decorate", "--max-count=5", "--format=%s", "HEAD", "--"],
    true,
  ).catch((e) => (e.code === 128 ? "" : Promise.reject(e)));
  const recent = recentRaw
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  let sourceLabel = "已暂存变更";
  let stat = (await git(root, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--stat", "--"])).trim();
  let patch = stat
    ? await git(root, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--unified=2", "--"])
    : "";

  if (!stat && !amend) {
    sourceLabel = "未暂存变更";
    stat = (await git(root, ["diff", "--no-ext-diff", "--no-textconv", "--stat", "--"])).trim();
    patch = stat
      ? await git(root, ["diff", "--no-ext-diff", "--no-textconv", "--unified=2", "--"])
      : "";
  }

  let untrackedSection = "";
  if (!stat && !amend) {
    const rawUntracked = await git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
    const files = rawUntracked.split("\0").filter(Boolean);
    if (files.length) {
      sourceLabel = "未跟踪新文件";
      const previewList = files.slice(0, 50);
      const snippets = [];
      let budget = 6000;
      for (const rel of previewList.slice(0, 6)) {
        if (budget <= 0) break;
        try {
          const full = join(root, rel);
          const info = await lstat(full);
          if (!info.isFile() || info.size > 32 * 1024) continue;
          const bytes = await readFile(full);
          if (bytes.includes(0)) continue;
          const content = bytes.toString("utf8").slice(0, Math.min(1800, budget));
          budget -= content.length;
          snippets.push(`--- 新文件: ${rel} ---\n${content}`);
        } catch {
          // Skip unreadable files.
        }
      }
      untrackedSection =
        "新增文件列表（共 " +
        files.length +
        " 个）：\n" +
        previewList.join("\n") +
        (files.length > previewList.length ? "\n..." : "") +
        (snippets.length ? "\n\n部分文件内容预览：\n" + snippets.join("\n\n") : "");
    }
  }

  let amendOriginal = "";
  if (amend && stat) {
    amendOriginal = (
      await git(root, ["show", "--no-patch", "--format=%B", "HEAD", "--"], true)
    ).trim();
  }

  if (!stat && !untrackedSection && amend) {
    sourceLabel = "最新提交（Amend）";
    stat = (
      await git(root, ["show", "--stat", "--format=%B", "--no-ext-diff", "--no-textconv", "HEAD", "--"])
    ).trim();
    patch = await git(root, [
      "show",
      "--format=",
      "--no-ext-diff",
      "--no-textconv",
      "--unified=2",
      "HEAD",
      "--",
    ]);
  }

  if (!stat && !untrackedSection) throw new Error("当前没有可供生成的变更内容。");

  let body = patch.trim();
  if (body.length > MAX_DIFF_CHARS) {
    body = body.slice(0, MAX_DIFF_CHARS) + "\n\n...（差异过长已截断，请结合上方文件统计概括）";
  }

  const parts = [`变更来源：${sourceLabel}`];
  if (amendOriginal) parts.push("原待修改（Amend）的提交说明：\n" + amendOriginal);
  if (recent.length) parts.push("仓库最近提交风格参考：\n" + recent.map((s) => "- " + s).join("\n"));
  if (stat) parts.push("文件统计：\n" + stat);
  if (body) parts.push("代码差异：\n" + body);
  if (untrackedSection) parts.push(untrackedSection);
  return parts.join("\n\n");
}

export function aiCommitOperations(git, repositoryDirs) {
  const jobs = new Map();

  async function runDraft(cwd, params, signal) {
    const config = params.config ?? {};
    const { endpoint, origin, local } = normalizeEndpoint(config.baseUrl);
    const model = typeof config.model === "string" ? config.model.trim() : "";
    const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
    if (!model) throw new Error("请填写 AI 模型名称。");
    if (!apiKey && !local) throw new Error("非本机模型地址需要配置 API Key。");

    const { root } = await repositoryDirs(cwd);
    const userContent = await collectChangeContext(git, root, !!params.amend);
    const customPrompt = typeof config.prompt === "string" ? config.prompt.trim() : "";
    const systemPrompt = customPrompt
      ? DEFAULT_SYSTEM_PROMPT + "\n\n额外风格要求：\n" + customPrompt
      : DEFAULT_SYSTEM_PROMPT;

    const headers = { "content-type": "application/json" };
    if (apiKey) headers.authorization = "Bearer " + apiKey;

    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: 512,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userContent },
          ],
        }),
      });
    } catch (error) {
      if (signal.aborted) throw new Error("已取消生成或请求超时（30 秒）。");
      throw new Error("无法连接 AI 接口（" + origin + "）：" + (error?.message || "网络错误"));
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const detail =
        payload?.error?.message ||
        payload?.message ||
        "HTTP " + response.status;
      if (response.status === 401 || response.status === 403)
        throw new Error("AI 接口鉴权失败（HTTP " + response.status + "），请检查 API Key 和模型权限。");
      throw new Error("AI 接口返回错误（HTTP " + response.status + "）：" + String(detail).slice(0, 160));
    }

    const choiceContent = payload?.choices?.[0]?.message?.content;
    const rawContent = Array.isArray(choiceContent)
      ? choiceContent.map((p) => (typeof p === "string" ? p : (p?.text ?? ""))).join("")
      : choiceContent;
    const message = cleanModelOutput(rawContent);
    if (!message) throw new Error("AI 接口未返回有效的提交说明内容。");
    return message;
  }

  return {
    async draftCommitStart(cwd, params) {
      const id = randomUUID();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      timer.unref?.();
      const job = { cwd, message: null, error: null, controller };
      jobs.set(id, job);
      runDraft(cwd, params, controller.signal)
        .then(
          (message) => (job.message = message),
          (error) => (job.error = error?.message || "生成提交说明失败。"),
        )
        .finally(() => {
          clearTimeout(timer);
          setTimeout(() => jobs.delete(id), 60000).unref?.();
        });
      return id;
    },
    draftCommitPoll(cwd, { id }) {
      const job = jobs.get(id);
      if (!job || job.cwd !== cwd) throw new Error("生成任务已失效，请重试。");
      return { message: job.message, error: job.error };
    },
    draftCommitCancel(cwd, { id }) {
      const job = jobs.get(id);
      if (job && job.cwd === cwd) job.controller.abort();
      return true;
    },
  };
}
