/**
 * 签到动作执行器：发消息 / 等回复 / 点按钮（多步骤）/ 判定成功 / 清理消息。
 *
 * 关键设计：不依赖 updates 推送（DO 会被驱逐，长连接不可靠），
 * 每一步都通过 messages.getHistory 轮询机器人回复，因此每次执行都是自包含的。
 */
import { Api } from "teleproto";
import bigInt from "big-integer";
import { Buffer } from "node:buffer";
import type { TelegramClient } from "teleproto";
import type { Step, Target, Task } from "../types";
import { DEFAULT_SETTINGS } from "../types";
import { errorMessage } from "./client";

export type LogLevel = "info" | "warn" | "error";

export interface ExecHooks {
  log(level: LogLevel, message: string): void;
}

export type PeerKind = "bot" | "user" | "group" | "channel";

export interface ExecuteOutcome {
  ok: boolean;
  message: string;
  detail: string;
  sent: number[];
  /** 聊天 id（字符串），用于稍后删除 */
  chatId: string | null;
  /** 目标是什么（机器人 / 普通用户 / 群组 / 频道） */
  peerKind: PeerKind;
  /** 最后一步之后，对方回的第一条消息 */
  replyText: string | null;
  replyId: number | null;
  /** replyText 对应的完整文本（未截断，续费读余额、面板取回复用） */
  replyFullText: string | null;
  /** 最后一步之后对方发来的全部回复文本（按时间顺序，含弹窗文本），供上层区分签到回复和 /myinfo 回复 */
  allReplies: string[];
  /**
   * 每步归属的回复：与 task.steps 一一对应（null = 这步没抓到回复）。
   * 文本回复按消息 id 窗口归属，点击步的弹窗回调直接记到这步。
   * 上层据此区分签到回复和 /myinfo 回复，不再只看最后一步。
   */
  stepReplies: Array<string | null>;
  /**
   * 每步的回复是不是只来自弹窗回调（与 steps 一一对应）：
   * true = 这步没收到正文消息，stepReplies 里的只是点击弹窗的文本。
   * 只有弹窗回调不能证明签到真的成功了，上层据此把这类结果标出来。
   */
  stepCallbackOnly: boolean[];
}

/**
 * 把多行文本压成一行：日志摘要（message）只能占一行，机器人回复里的换行会把它撑开。
 * 换行折成 ` / `，连续空白收成一个空格。
 */
export function oneLine(text: string, limit = 200): string {
  const flat = String(text ?? "")
    .replace(/\s*\n+\s*/g, " / ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

/**
 * 日志详情（`detail`，按 <pre> 渲染）里的机器人回复：保留换行和缩进，
 * 只统一换行符、去掉行尾空白和首尾空行，超长时截断。
 */
export function formatReply(text: string, limit = 2000): string {
  const lines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""));
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const flat = lines.join("\n");
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

/**
 * 文本里的 @username 必须带上 mention 实体才是真艾特。
 * parseMode: false 发纯文本时不保证服务端自动识别，群里靠艾特触发的
 * 机器人（如 @example_bot 签到）可能收不到，所以显式构造实体。
 * offset / length 按 UTF-16 代码单元计，与 JS 字符串下标一致。
 */
export function mentionEntities(text: string): Api.MessageEntityMention[] {
  const entities: Api.MessageEntityMention[] = [];
  const re = /(^|[^\w@])(@[A-Za-z][A-Za-z0-9_]{4,31})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    entities.push(
      new Api.MessageEntityMention({
        offset: m.index + m[1].length,
        length: m[2].length,
      }),
    );
  }
  return entities;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

export type EntityLike = Parameters<TelegramClient["getInputEntity"]>[0];

/**
 * 支持 @username / 数字 id / 邀请链接 / me。
 *
 * 注意：Target 里同时有 username 和数字 id 时**优先用 username** ——
 * 数字 id 解析需要 access_hash，换了新连接 / 新 session 时可能拿不到，
 * 会报 "Could not find the input entity for ..."。
 */
export function targetRef(target: Target | string): string {
  const raw =
    typeof target === "string" ? target : target.username || target.id || "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "self" || trimmed === "me") return "me";
  if (trimmed.startsWith("@")) return trimmed;
  if (/^-?\d+$/.test(trimmed)) return trimmed;
  if (/^https?:|^t\.me\//i.test(trimmed)) return trimmed;
  return `@${trimmed}`;
}

/**
 * 用 access_hash 直接构造 InputPeer。
 * 私有机器人 / 用户没有 username 时，只能靠它来解析（前提是建任务时抓到了 hash）。
 */
export function inputPeerFromTarget(target: Target | string): Api.TypeInputPeer | null {
  if (typeof target === "string" || !target.accessHash) return null;
  try {
    const hash = bigInt(target.accessHash);
    const rawId = String(target.id || "");
    if (target.kind === "channel") {
      const channelId = rawId.startsWith("-100") ? rawId.slice(4) : rawId.replace(/^-/, "");
      return new Api.InputPeerChannel({ channelId: bigInt(channelId), accessHash: hash });
    }
    if (target.kind === "chat") {
      return new Api.InputPeerChat({ chatId: bigInt(rawId.replace(/^-/, "")) });
    }
    return new Api.InputPeerUser({ userId: bigInt(rawId.replace(/^@/, "")), accessHash: hash });
  } catch {
    return null;
  }
}

/** 在自己的对话列表里按 username 找实体（resolveUsername 失败时的兜底） */
export async function findEntityByUsername(client: TelegramClient, username: string): Promise<EntityLike | null> {
  const wanted = username.toLowerCase().replace(/^@/, "");
  try {
    const dialogs = (await client.getDialogs({ limit: 200 })) as Array<{ entity?: { username?: string } }>;
    for (const dialog of dialogs) {
      const entity = dialog?.entity;
      const handle = typeof entity?.username === "string" ? entity.username.toLowerCase() : "";
      if (handle && handle === wanted) return entity as EntityLike;
    }
  } catch {
    /* 忽略 */
  }
  return null;
}

/**
 * 解析目标实体。做法和 bncr 的 HumanTG 适配器一致（三层兜底）：
 *
 *   1. 直接 getEntity（命中 session 里的实体缓存最快）
 *   2. 失败且是 "Could not find the input entity" → `getDialogs()` 预热缓存后重试
 *      （teleproto 解析数字 id 需要 access_hash，而 access_hash 只有"见过"对方才有）
 *   3. 还是不行就报出可操作的错误
 *
 * 我们的 client 每次执行都是新建的，所以第 2 步是常态，不能省。
 */
export async function resolveEntity(client: TelegramClient, target: Target | string): Promise<EntityLike> {
  const ref = targetRef(target);
  const peer = inputPeerFromTarget(target);
  if (!ref && !peer) throw new Error("目标为空");

  const attempts: unknown[] = [];
  if (ref) attempts.push(ref);
  if (peer) attempts.push(peer);

  const tryAll = async (): Promise<{ entity?: EntityLike; error?: unknown }> => {
    let lastError: unknown = null;
    for (const attempt of attempts) {
      try {
        return { entity: (await client.getEntity(attempt as never)) as EntityLike };
      } catch (error) {
        lastError = error;
      }
    }
    return { error: lastError };
  };

  const first = await tryAll();
  if (first.entity) return first.entity;

  const message = errorMessage(first.error).toUpperCase();
  const isEntityError = message.includes("INPUT ENTITY") || message.includes("COULD NOT FIND");

  if (isEntityError) {
    try {
      // getDialogs 会把最近对话的实体写进 session 缓存
      await client.getDialogs({ limit: 100 });
    } catch {
      /* 拉不到对话就继续走报错 */
    }
    const second = await tryAll();
    if (second.entity) return second.entity;
  }

  // 最后兜底：contacts.resolveUsername 失败时，直接在对话列表里按 username 找
  const username = typeof target === "string" ? target.replace(/^@/, "") : target.username;
  if (username && /^[A-Za-z0-9_]{3,}$/.test(username)) {
    const found = await findEntityByUsername(client, username);
    if (found) return found;
  }

  const rawMessage = errorMessage(first.error);
  // 连接类错误跟"目标"无关，原样抛出，避免误导（例如 Disconnected from dc 5）
  if (/disconnect|not connected|socket|timeout|network|closed/i.test(rawMessage)) {
    throw new Error(`连接中断：${rawMessage}`);
  }

  throw new Error(
    `无法解析目标「${ref || (peer ? "access_hash" : "")}」：${rawMessage}；` +
      `私有机器人请先在 Telegram 里和它对话，或把任务目标改成 @username`,
  );
}

/**
 * 判断目标是机器人 / 普通用户 / 群组 / 频道。
 *
 * 为什么要区分：签到类机器人只回**文本**（不是按钮），群组里则是"别人发的第一条消息"，
 * 点按钮的流程里"回复"就是那条新菜单。上层据此决定等什么、日志里怎么说。
 */
export function classifyPeer(entity: unknown): PeerKind {
  const value = entity as
    | { bot?: boolean; className?: string; _?: string; megagroup?: boolean; broadcast?: boolean }
    | null
    | undefined;
  if (!value) return "user";
  if (value.bot === true) return "bot";

  const className = String(value.className ?? value._ ?? "");
  if (/Channel/i.test(className)) {
    if (value.broadcast === true) return "channel";
    if (value.megagroup === true) return "group";
    return value.broadcast === false ? "group" : "channel";
  }
  if (/Chat/i.test(className)) return "group";
  return "user";
}

/**
 * 从最近的消息里挑出「最后一步之后、对方发的第一条」。
 *
 * `out` 表示消息是我们自己发的（自己的账号），必须排除；群组里任何人发的都算。
 */
export function pickFirstPeerReply<T extends { id: number; out?: boolean; message?: string }>(
  messages: T[],
  afterId: number,
): T | null {
  let best: T | null = null;
  for (const message of messages) {
    if (message.id <= afterId) continue;
    if (message.out) continue;
    if (!best || message.id < best.id) best = message;
  }
  return best;
}

/**
 * 收尾补读的宽限（毫秒）：执行器收尾后这么久内到达的文字消息才算「晚到的签到回复」。
 * 法拉利的回包晚 28 秒、花海云的晚 33 秒，120 秒够盖住这类慢 bot；
 * 再晚的很可能是之后手动操作引来的回复，不能算进这次签到。
 */
export const BACKFILL_GRACE_MS = 120_000;

/**
 * 收尾补读：从近期消息里挑「任务开始后、收尾后不久到达的第一条对方文字消息」。
 *
 * 执行器收尾时的最后一查只覆盖收尾前到达的消息；机器人回包比收尾晚到几秒，
 * run 记录里 reply 就是空的，面板只能显示「bot 未返回文字消息」。
 * finalize 时再读一次近期消息，把这条晚到的文字补进 reply。
 *
 * 只认对方发的、有正文的、时间在 [runStartMs, runEndMs + graceMs] 内的第一条；
 * 自己发的命令（out）不算；窗口之外的（之后手动点的查看流量之类）不算。
 * date 是 Telegram 的秒级时间戳。
 */
export function pickLateReply<T extends { id: number; date?: number; out?: boolean; message?: string }>(
  messages: T[],
  runStartMs: number,
  runEndMs: number,
  graceMs: number = BACKFILL_GRACE_MS,
): T | null {
  let best: T | null = null;
  for (const message of messages) {
    if (message.out) continue;
    const body = (message.message ?? "").trim();
    if (!body) continue;
    const at = (message.date ?? 0) * 1000;
    if (at < runStartMs || at > runEndMs + graceMs) continue;
    if (!best || message.id < best.id) best = message;
  }
  return best;
}

export interface ButtonInfo {
  row: number;
  column: number;
  text: string;
  kind: "callback" | "url" | "webview" | "switch" | "text" | "other";
  data?: Buffer;
  url?: string;
  /** switch_inline 按钮要带的 query */
  query?: string;
  /** TL 里的类名，排查时有用 */
  className?: string;
  /** layer 232: KeyboardInlineButton 里的 type 类名（InlineButtonTypeCallback 等） */
  typeClassName?: string;
}

/** 去掉空格、emoji、标点后的文本，用于按钮匹配（机器人常在按钮前加图标） */
export function normalizeButtonText(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

type ButtonLike = {
  className?: string;
  text?: string;
  data?: Buffer | Uint8Array;
  url?: string;
  type?: {
    className?: string;
    data?: Buffer | Uint8Array;
    url?: string;
    query?: string;
  };
};

/**
 * 解析一条消息上的按钮。
 *
 * 注意 layer 232 的 inline 按钮结构换成了
 *   KeyboardInlineButton { text, type: InlineButtonTypeCallback { data } | InlineButtonTypeUrl { url } | … }
 * 老版本则是 KeyboardButtonCallback { text, data } / KeyboardButtonUrl { text, url }。
 * 两种都要认，否则会出现「按钮匹配上了但点不动」。
 */
export function flattenButtons(message: Api.Message): ButtonInfo[] {
  const markup = (message as { replyMarkup?: unknown }).replyMarkup;
  if (!markup || typeof markup !== "object") return [];
  const rows = (markup as { rows?: Array<{ buttons?: unknown[] }> }).rows;
  if (!Array.isArray(rows)) return [];

  const result: ButtonInfo[] = [];
  rows.forEach((row, rowIndex) => {
    const buttons = Array.isArray(row.buttons) ? row.buttons : [];
    buttons.forEach((raw, columnIndex) => {
      const button = raw as ButtonLike;
      const className = button.className ?? "KeyboardButton";
      const type = button.type as Record<string, unknown> | undefined;
      const typeClassName = typeof type?.className === "string" ? type.className : undefined;
      const text = String(button.text ?? "");

      // 不依赖类名判断：谁的字段有值就是哪种按钮（layer 232 换过结构，
      // 老结构把 data/url 直接放按钮上，新结构放在 type 里）
      const data = (button.data ?? type?.data) as Buffer | Uint8Array | undefined;
      const url = (button.url ?? type?.url) as string | undefined;
      const query = type?.query as string | undefined;

      let kind: ButtonInfo["kind"] = "other";
      if (data !== undefined && data !== null) {
        kind = "callback";
      } else if (url) {
        kind = /WebView/i.test(`${typeClassName ?? ""}${className}`) ? "webview" : "url";
      } else if (query !== undefined) {
        kind = "switch";
      } else if (
        !type ||
        typeClassName === "ButtonTypeDefault" ||
        // 老结构的普通键盘按钮没有任何 type 字段
        className === "KeyboardButton"
      ) {
        // 普通键盘按钮（reply keyboard）："点击" = 把按钮文本当成消息发出去
        kind = "text";
      }

      result.push({
        row: rowIndex,
        column: columnIndex,
        text,
        kind,
        data: data ? Buffer.from(data as Uint8Array) : undefined,
        url,
        query,
        className,
        typeClassName,
      });
    });
  });
  return result;
}

export function hasButtons(message: Api.Message): boolean {
  return flattenButtons(message).length > 0;
}

export function selectButton(buttons: ButtonInfo[], step: Step): ButtonInfo | null {
  const wanted = (step.text ?? "").trim();
  if (wanted) {
    // 1) 原样精确
    const exact = buttons.find((button) => button.text.trim() === wanted);
    if (exact) return exact;
    // 2) 去掉空格/图标/标点后比较（机器人按钮常带 👤✅ 这类前缀）
    const normalized = normalizeButtonText(wanted);
    if (normalized) {
      const normalizedMatch = buttons.find((button) => normalizeButtonText(button.text).includes(normalized));
      if (normalizedMatch) return normalizedMatch;
    }
    // 3) 大小写不敏感包含
    const lower = wanted.toLowerCase();
    const insensitive = buttons.find((button) => button.text.toLowerCase().includes(lower));
    if (insensitive) return insensitive;
    return null;
  }
  const row = step.row ?? 0;
  const column = step.column ?? 0;
  return buttons.find((button) => button.row === row && button.column === column) ?? null;
}

export function describeButtons(buttons: ButtonInfo[], limit = 20): string {
  if (!buttons.length) return "（无按钮）";
  const rows = new Map<number, ButtonInfo[]>();
  for (const button of buttons.slice(0, limit)) {
    const list = rows.get(button.row) ?? [];
    list.push(button);
    rows.set(button.row, list);
  }
  const lines = [...rows.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, items]) => {
      const cells = items
        .slice()
        .sort((a, b) => a.column - b.column)
        .map((button) => `[${button.row},${button.column}] ${button.text || "(无文本)"}`);
      return `  ${cells.join(" | ")}`;
    });
  if (buttons.length > limit) lines.push(`  …（共 ${buttons.length} 个）`);
  return lines.join("\n");
}

/** 把原始 replyMarkup 压成一行短文本，用于日志排查 */
export function describeRawMarkup(message: Api.Message, limit = 700): string {
  try {
    const markup = (message as { replyMarkup?: unknown }).replyMarkup;
    if (!markup) return "无 replyMarkup";
    const json = JSON.stringify(markup, (_key, value) => {
      if (value && typeof value === "object" && "className" in value) {
        const obj = value as { className?: string; data?: unknown; url?: unknown; text?: unknown; type?: unknown };
        return {
          className: obj.className,
          text: obj.text,
          url: obj.url,
          hasData: obj.data !== undefined,
          dataLength: obj.data && typeof obj === "object" && "length" in (obj.data as object) ? (obj.data as { length?: number }).length : undefined,
          type: obj.type,
        };
      }
      return value;
    });
    return json.length > limit ? `${json.slice(0, limit)}…` : json;
  } catch (error) {
    return `原始 markup 序列化失败：${errorMessage(error)}`;
  }
}

/** 同一套按钮的"指纹"：用来判断点完之后菜单到底变没变（机器人常原地编辑同一条消息） */
export function buttonSignature(buttons: ButtonInfo[]): string {
  return buttons.map((button) => `${button.row},${button.column}:${button.kind}:${button.text}`).join("|");
}

async function fetchRecent(client: TelegramClient, entity: EntityLike, limit = 12): Promise<Api.Message[]> {
  const messages = (await client.getMessages(entity as never, { limit })) as Api.Message[];
  return messages.slice().sort((a, b) => a.id - b.id);
}

/** 拉取群组/频道近期消息（只读接口）默认条数与上限 */
export const HISTORY_DEFAULT_LIMIT = 100;
export const HISTORY_MAX_LIMIT = 200;

/** 只读历史接口返回的单条消息：只含展示需要的字段，不含媒体与按钮 */
export interface HistoryMessage {
  id: number;
  /** 发送时间（epoch 毫秒；Telegram 原值是秒） */
  date: number;
  /** 正文；纯媒体/服务消息没有正文时为空串，消息本身仍保留 */
  text: string;
  /** 发送者 id（字符串；频道帖子没有 fromId 时不填） */
  senderId?: string;
}

export interface HistoryRequest {
  peer: string;
  limit: number;
}

/**
 * 校验拉取历史的入参：peer 不能为空，limit 越界时截断到 [1, 200]。
 * limit 不是数字时用默认值 100。
 */
export function parseHistoryRequest(body: unknown): HistoryRequest {
  const input = (body ?? {}) as { peer?: unknown; limit?: unknown };
  const peer = String(input.peer ?? "").trim();
  if (!peer) throw new Error("目标为空");
  const parsed = Number.parseInt(String(input.limit ?? ""), 10);
  const limit = Number.isFinite(parsed)
    ? Math.max(1, Math.min(HISTORY_MAX_LIMIT, parsed))
    : HISTORY_DEFAULT_LIMIT;
  return { peer, limit };
}

/** 从 fromId（PeerUser / PeerChat / PeerChannel）里取发送者 id；取不到返回 undefined */
function historySenderId(fromId: unknown): string | undefined {
  const peer = fromId as
    | { className?: string; userId?: unknown; chatId?: unknown; channelId?: unknown }
    | null
    | undefined;
  if (!peer || typeof peer !== "object") return undefined;
  const raw = peer.userId ?? peer.chatId ?? peer.channelId;
  if (raw === undefined || raw === null || raw === "") return undefined;
  return String(raw);
}

/**
 * 把一条 teleproto 消息压成只读历史接口的形状。
 * 正文只取 message 字段；没有正文（纯媒体/服务消息）时 text 为空串，id/date 照常保留。
 */
export function normalizeHistoryMessage(message: Api.Message): HistoryMessage {
  const raw = message as unknown as {
    id?: unknown;
    date?: unknown;
    message?: unknown;
    fromId?: unknown;
  };
  const normalized: HistoryMessage = {
    id: Number(raw.id ?? 0),
    date: Number(raw.date ?? 0) * 1000,
    text: typeof raw.message === "string" ? raw.message : "",
  };
  const senderId = historySenderId(raw.fromId);
  if (senderId !== undefined) normalized.senderId = senderId;
  return normalized;
}

/** 批量归一化并按 id 升序排（时间顺序），与 fetchRecent 的顺序一致 */
export function normalizeHistoryMessages(messages: Api.Message[]): HistoryMessage[] {
  return messages.map((message) => normalizeHistoryMessage(message)).sort((a, b) => a.id - b.id);
}

async function latestMessageId(client: TelegramClient, entity: EntityLike): Promise<number> {
  try {
    const messages = await fetchRecent(client, entity, 1);
    return messages.length ? messages[messages.length - 1].id : 0;
  } catch {
    return 0;
  }
}

interface InteractiveMessage {
  message: Api.Message;
  buttons: ButtonInfo[];
}

interface InteractiveSkip {
  msgId: number;
  signature: string;
}

/**
 * 轮询等待「带按钮的消息」，同时容忍机器人编辑同一条消息（而不是发新消息）的情况。
 *
 * @param skip 刚点过的那一套按钮：机器人若原地编辑同一条消息，按钮指纹变了才算"新菜单"，
 *             否则会把同一个按钮再点一次。
 */
async function waitForInteractive(
  client: TelegramClient,
  entity: EntityLike,
  afterId: number,
  deadline: number,
  hooks: ExecHooks,
  options: { pollIntervalMs: number; skip?: InteractiveSkip },
): Promise<InteractiveMessage | null> {
  while (Date.now() < deadline) {
    let messages: Api.Message[] = [];
    try {
      messages = await fetchRecent(client, entity);
    } catch (error) {
      hooks.log("warn", `拉取消息失败：${errorMessage(error)}`);
    }
    const candidates = messages.filter((message) => message.id >= afterId);
    for (const message of candidates.slice().reverse()) {
      const buttons = flattenButtons(message);
      if (!buttons.length) continue;
      const skip = options.skip;
      if (skip && message.id === skip.msgId && buttonSignature(buttons) === skip.signature) continue;
      return { message, buttons };
    }
    await sleep(options.pollIntervalMs);
  }
  return null;
}

/**
 * 兜底：用 teleproto 自带的 `message.buttons` + `MessageButton.click()`。
 * HumanTG 适配器就是走这条路（它对按钮类型、switch_inline、password 的处理更全）。
 * 我们的手写实现覆盖不到的类型（或 layer 差异）就交给它。
 */
/**
 * 等「对方的第一条回复」。和 waitForInteractive 的区别：这里不限按钮，纯文本也算。
 * 机器人签到通常只回一句「签到成功」，群组里则是别人接的那句话。
 */
async function waitForPeerReply(
  client: TelegramClient,
  entity: EntityLike,
  afterId: number,
  deadline: number,
  hooks: ExecHooks,
  options: { pollIntervalMs: number },
): Promise<{ id: number; text: string } | null> {
  while (Date.now() < deadline) {
    let messages: Api.Message[] = [];
    try {
      messages = await fetchRecent(client, entity);
    } catch (error) {
      hooks.log("warn", `拉取消息失败：${errorMessage(error)}`);
    }
    const reply = pickFirstPeerReply(messages, afterId);
    if (reply) return { id: reply.id, text: (reply.message ?? "").trim() };
    await sleep(Math.min(options.pollIntervalMs, Math.max(0, deadline - Date.now())));
  }
  // 截止前最后一查：上一轮睡满轮询间隔后直接出循环，不补这一查会漏掉
  // 截止时刻前后到达的回执（宽限窗口的最后一秒就白等了）。
  try {
    const messages = await fetchRecent(client, entity);
    const reply = pickFirstPeerReply(messages, afterId);
    if (reply) return { id: reply.id, text: (reply.message ?? "").trim() };
  } catch (error) {
    hooks.log("warn", `拉取消息失败：${errorMessage(error)}`);
  }
  return null;
}

/**
 * 点击已送达但弹窗没回应时，等机器人的后续动静：新发一条文字消息，
 * 或原地编辑被点的那条消息（正文变了）。两者都算这步的回复。
 */
async function waitForClickFollowUp(
  client: TelegramClient,
  entity: EntityLike,
  afterId: number,
  editedId: number,
  editedTextBefore: string,
  deadline: number,
  hooks: ExecHooks,
  options: { pollIntervalMs: number },
): Promise<{ id: number; text: string } | null> {
  while (true) {
    let messages: Api.Message[] = [];
    try {
      messages = await fetchRecent(client, entity);
    } catch (error) {
      hooks.log("warn", `拉取消息失败：${errorMessage(error)}`);
    }
    const reply = pickFirstPeerReply(messages, afterId);
    if (reply && (reply.message ?? "").trim()) return { id: reply.id, text: (reply.message ?? "").trim() };
    const edited = messages.find((message) => message.id === editedId && !message.out);
    const editedText = (edited?.message ?? "").trim();
    if (edited && editedText && editedText !== editedTextBefore) {
      return { id: edited.id, text: editedText };
    }
    if (Date.now() >= deadline) return null;
    await sleep(Math.min(options.pollIntervalMs, Math.max(0, deadline - Date.now())));
  }
}

interface ClickOutcome {
  /** 写进步骤日志的说明 */
  note: string;
  /** 机器人通过 callback 弹窗给出的文本（用于最终回复与关键词判定） */
  callbackText: string | null;
  /** 点击已送达、但机器人没在时限内回应弹窗（BOT_RESPONSE_TIMEOUT）：
   * 不是点击没发出去，后续可能还有文字消息或原地编辑，要等一等再定性 */
  unanswered?: boolean;
}

async function clickWithTeleprotoHelper(
  message: Api.Message,
  button: ButtonInfo,
): Promise<ClickOutcome | null> {
  const grid = (message as unknown as { buttons?: Array<Array<{ text?: string; click?: (options: { sharePhone?: boolean }) => Promise<unknown> }>> }).buttons;
  if (!Array.isArray(grid) || !grid.length) return null;

  const flat = grid.flat().filter(Boolean);
  const wanted = normalizeButtonText(button.text);
  const match =
    flat.find((item) => normalizeButtonText(String(item?.text ?? "")) === wanted) ??
    (wanted ? flat.find((item) => normalizeButtonText(String(item?.text ?? "")).includes(wanted)) : undefined);
  const target = match ?? grid[button.row]?.[button.column];
  if (!target || typeof target.click !== "function") return null;

  try {
    // teleproto 的 click() 要一个选项对象（解构 sharePhone），不传直接抛错，
    // 兜底点击永远发不出去；传空对象走默认（不分享手机号）。
    const result = (await target.click({})) as { message?: string } | null | undefined;
    if (result === null) {
      // teleproto 内部把 BOT_RESPONSE_TIMEOUT 转成 null：点击已送达、弹窗没回应
      return { note: "机器人未在时限内回应弹窗（BOT_RESPONSE_TIMEOUT），点击已送达", callbackText: null, unanswered: true };
    }
    const text = result && typeof result === "object" && result.message ? String(result.message).slice(0, 200) : "";
    return { note: text ? `机器人回应：${text}` : "", callbackText: text || null };
  } catch (error) {
    return { note: `teleproto 点击失败：${errorMessage(error)}`, callbackText: null };
  }
}

async function clickButton(
  client: TelegramClient,
  entity: EntityLike,
  message: Api.Message,
  button: ButtonInfo,
): Promise<ClickOutcome> {
  if (button.kind === "callback") {
    try {
      const peer = await client.getInputEntity(entity as never);
      const answer = (await client.invoke(
        new Api.messages.GetBotCallbackAnswer({
          peer: peer as Api.TypeEntityLike,
          msgId: message.id,
          data: button.data,
        }),
      )) as { message?: string };
      const text = answer?.message ? String(answer.message).slice(0, 200) : "";
      return { note: text ? `机器人回应：${text}` : "", callbackText: text || null };
    } catch (error) {
      if (errorMessage(error).includes("BOT_RESPONSE_TIMEOUT")) {
        // 机器人收到了回调、只是没在时限内 answerCallbackQuery：点击已经送达，
        // 不能当点击没发出去再点一次（购买类按钮会重复扣费），等后续消息定性。
        return {
          note: "机器人未在时限内回应弹窗（BOT_RESPONSE_TIMEOUT），点击已送达",
          callbackText: null,
          unanswered: true,
        };
      }
      const fallback = await clickWithTeleprotoHelper(message, button);
      if (fallback !== null) {
        return {
          note: `直接调用失败（${errorMessage(error)}），改用 teleproto 助手：${fallback.note || "已点击"}`,
          callbackText: fallback.callbackText,
          unanswered: fallback.unanswered,
        };
      }
      throw error;
    }
  }
  if (button.kind === "text") {
    // reply keyboard：点它的等价操作就是把按钮文本（含 emoji 前缀）发出去
    await client.sendMessage(entity as never, { message: button.text, parseMode: false });
    return { note: `已按键盘按钮发送「${button.text}」`, callbackText: null };
  }
  if (button.kind === "url") return { note: `「${button.text}」是链接按钮，跳过：${button.url ?? ""}`, callbackText: null };
  if (button.kind === "webview") return { note: `「${button.text}」是 webview 按钮，跳过`, callbackText: null };
  if (button.kind === "switch") return { note: `「${button.text}」是 switch_inline 按钮，跳过`, callbackText: null };
  const fallback = await clickWithTeleprotoHelper(message, button);
  if (fallback !== null) {
    return { note: `类型未识别，改用 teleproto 助手：${fallback.note || "已点击"}`, callbackText: fallback.callbackText, unanswered: fallback.unanswered };
  }

  // 最后兜底：当成普通键盘按钮，把文本发出去（多数机器人靠文本匹配）
  if (button.text) {
    await client.sendMessage(entity as never, { message: button.text, parseMode: false });
    return { note: `类型未识别（${button.typeClassName ?? button.className}），已按键盘按钮发送「${button.text}」`, callbackText: null };
  }
  return { note: `「${button.text}」类型不支持点击`, callbackText: null };
}

function pickRandom(options: string[]): string {
  return options[Math.floor(Math.random() * options.length)] ?? "";
}

/** 单次等待回复的默认上限（毫秒）：与设置里的 stepWaitSeconds 同一来源，别各写各的 30 秒。 */
export const DEFAULT_STEP_WAIT_MS = DEFAULT_SETTINGS.stepWaitSeconds * 1000;

/**
 * 文本步主动等待的宽限（毫秒）：回包在步骤间隔（默认 1 秒）之后、宽限内到达时，
 * 仍算这步的——下一步还没发出，归属不会串。宽限外才到达的回包仍可能错归属
 * （见归属处的注释），但窗口从 1 秒放宽到了 3 秒。
 */
export const ACTIVE_WAIT_GRACE_MS = 2000;

/**
 * 点击步只拿到弹窗回调时，补抓后续文字消息的等待（毫秒）。
 * 有些机器人（如 EmbyPulse）点签到后先回「签到中...」弹窗，真正的签到结果
 * （「签到成功！获得 N 积分」）几秒后才以文字消息发出；不等它就直接跳下一步，
 * 文字消息会错归属到下一步、面板上只剩「【仅回调】签到中...」。
 */
export const CLICK_FOLLOWUP_WAIT_MS = 5000;

/**
 * 弹窗回调是不是“已完结”（机器人已经给了最终结论，后面不会再补发文字）。
 * 这类回调不用补抓：Chenyu 系只回「✔️ Done!」，从不补发文字，每晚白等 5 秒。
 * 反之「签到中...」「正在处理……」这类表示还在处理，后面很可能补发文字结果。
 */
export function isFinalCallback(text: string): boolean {
  const body = String(text ?? "");
  return ["Done", "成功", "完成", "已经", "过了", "失败", "无法"].some((w) => body.includes(w));
}

/**
 * 一次执行最多能占多久（毫秒）。
 *
 * 估算方式：按步骤类型累加最坏情况 —— 等待步骤按秒数、点击步骤按「等菜单 + 等新菜单」、
 * 其余步骤按步骤间隔，最后加上关键词判定的超时。夹在 30 秒 ~ 4 分钟之间：
 * 再短会误伤正常任务，再长就有被 DO 驱逐、把 alarm 批次拖爆的风险。
 */
export function taskBudgetMs(
  task: Pick<Task, "steps" | "timeoutSeconds" | "stepDelaySeconds">,
  options: { pollIntervalMs?: number; stepWaitMs?: number } = {},
): number {
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
  const stepWait = clamp(options.stepWaitMs ?? DEFAULT_STEP_WAIT_MS, 500, 300_000);
  const poll = clamp(options.pollIntervalMs ?? 3000, 500, 30_000);
  const delay = clamp(Number(task.stepDelaySeconds ?? 1), 0, 60) * 1000;
  const keywordWait = clamp(Number(task.timeoutSeconds ?? 30), 5, 90) * 1000;

  let total = 0;
  const steps = task.steps ?? [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.type === "wait") {
      total += clamp(Number(step.seconds ?? 3), 0, 600) * 1000;
    } else if (step.type === "click") {
      // 等菜单 + 等新菜单 + 只拿回调时补抓后续文字的等待
      total += stepWait * 2 + poll + CLICK_FOLLOWUP_WAIT_MS;
    } else {
      total += delay;
      // 文本步没等到回复、而下一步是点击时，会重发一次再等一轮（见执行器重试）
      if (step.type === "text" && steps[i + 1]?.type === "click") {
        total += delay + ACTIVE_WAIT_GRACE_MS;
      }
    }
  }

  return clamp(total + keywordWait, 30_000, 4 * 60_000);
}

export interface ExecuteOptions {
  /** 上一次运行发出的消息 id，用于按需清理 */
  previousSent?: number[];
  /** 已经解析好的目标实体（agent 侧解析一次后传进来，避免重复 getEntity/getDialogs） */
  entity?: EntityLike;
  hooks: ExecHooks;
  /** 等待下一步按钮时，每次检测的间隔（毫秒，默认 3000） */
  pollIntervalMs?: number;
  /** 单次最多等待多久（毫秒，默认 15s，见 DEFAULT_STEP_WAIT_MS） */
  stepWaitMs?: number;
}

export async function executeTask(
  client: TelegramClient,
  task: Task,
  options: ExecuteOptions,
): Promise<ExecuteOutcome> {
  const { hooks } = options;
  const detail: string[] = [];
  const marker = (level: LogLevel) => (level === "error" ? "✗" : level === "warn" ? "!" : "·");
  const note = (level: LogLevel, message: string) => {
    detail.push(`${marker(level)} ${message}`);
    hooks.log(level, message);
  };
  /** 机器人回复按原样换行记进详情；单行回复仍然接在标题后面，保持紧凑 */
  const noteReply = (level: LogLevel, head: string, text: string) => {
    const body = formatReply(text);
    const block = body.includes("\n")
      ? `${head}\n${body
          .split("\n")
          .map((line) => (line ? `  ${line}` : ""))
          .join("\n")}`
      : `${head}${body}`;
    detail.push(`${marker(level)} ${block}`);
    hooks.log(level, block);
  };

  const entity = options.entity ?? (await resolveEntity(client, task.target));
  const chatId = String((entity as { id?: unknown }).id ?? task.target.id);
  const peerKind = classifyPeer(entity);
  const peerLabel = { bot: "机器人", user: "用户", group: "群组", channel: "频道" }[peerKind];
  const timeoutMs = Math.max(5, Math.min(90, task.timeoutSeconds || 30)) * 1000;
  /** 每等待一次机器人回复的超时时间（从每次等待开始算，不被步骤间隔吃掉） */
  const interactiveDeadline = () => Date.now() + timeoutMs;
  /** 检测间隔 / 单次最长等待（设置里可调，默认 3s 一次、最多 15s） */
  const pollIntervalMs = Math.max(500, Math.min(30_000, options.pollIntervalMs ?? 3000));
  const stepWaitDeadline = () => Date.now() + Math.max(pollIntervalMs, Math.min(300_000, options.stepWaitMs ?? DEFAULT_STEP_WAIT_MS));
  const stepDelayMs = Math.max(0, Math.min(60, task.stepDelaySeconds ?? 1)) * 1000;
  const sent: number[] = [];
  /** 机器人通过 callback 弹窗给出的文本（最后一步没有新消息时作为回复） */
  const callbackReplies: string[] = [];
  /**
   * 整任务时间预算：一次 tick/alarm 的可用时间有限，多目标 × 多步骤很容易超。
   * 超出预算就停止后续步骤并如实记账，而不是跑到被驱逐。
   */
  const budgetMs = taskBudgetMs(task, { pollIntervalMs, stepWaitMs: options.stepWaitMs ?? DEFAULT_STEP_WAIT_MS });
  const deadline = Date.now() + budgetMs;
  let budgetExceeded = false;
  /** 出错或没找到按钮的步骤数（用于判定整体结果） */
  let stepFailures = 0;
  let lastStepError = "";
  const fail = (message: string, level: LogLevel = "error") => {
    stepFailures += 1;
    lastStepError = message;
    note(level, message);
  };

  if (!task.steps.length) {
    return {
      ok: false,
      message: "没有可执行的步骤",
      detail: detail.join("\n"),
      sent,
      chatId,
      peerKind,
      replyText: null,
      replyId: null,
      replyFullText: null,
      allReplies: [],
      stepReplies: [],
      stepCallbackOnly: [],
    };
  }

  if (task.cleanupPrevious && options.previousSent?.length) {
    try {
      await client.deleteMessages(entity as never, options.previousSent, { revoke: true });
      note("info", `清理上次发送的 ${options.previousSent.length} 条消息`);
    } catch (error) {
      note("warn", `清理上次消息失败：${errorMessage(error)}`);
    }
  }

  note("info", `目标类型：${peerLabel}`);

  const baseline = await latestMessageId(client, entity);
  let interactive: InteractiveMessage | null = null;
  let cursorId = baseline;
  /**
   * 每步的归属状态，与 task.steps 一一对应：
   * reply 是这步抓到的回复（文本步在步骤间等待里抓，点击步没有文本时用弹窗回调顶上），
   * afterId 是这步动作完成时的 cursorId（归属窗口的左界，回复的消息 id 要大于它），
   * callback 是这步点击产生的弹窗回调（只有点击步有）。
   */
  interface StepState {
    reply: string | null;
    afterId: number;
    callback: string | null;
  }
  const stepStates: StepState[] = task.steps.map(() => ({ reply: null, afterId: baseline, callback: null }));
  /** 与 stepStates 一一对应：这步的回复是不是只来自弹窗回调 */
  const stepCallbackOnly: boolean[] = task.steps.map(() => false);

  for (const [index, step] of task.steps.entries()) {
    const stepNo = index + 1;
    if (Date.now() >= deadline) {
      budgetExceeded = true;
      note("warn", `时间预算 ${Math.round(budgetMs / 1000)}s 用完，剩余 ${task.steps.length - index} 步未执行`);
      break;
    }
    try {
      switch (step.type) {
        case "text":
        case "random":
        case "number": {
          const text =
            step.type === "text"
              ? (step.text ?? "")
              : step.type === "number"
                ? (step.value ?? "")
                : pickRandom(step.options ?? []);
          if (!text) {
            fail(`步骤${stepNo} 内容为空，跳过`, "warn");
            break;
          }
          const entities = mentionEntities(text);
          const sentMessage = (await client.sendMessage(entity as never, {
            message: text,
            parseMode: false,
            formattingEntities: entities.length ? entities : undefined,
            replyTo: task.target.threadId ?? task.threadId ?? undefined,
          })) as Api.Message;
          if (sentMessage?.id) {
            sent.push(sentMessage.id);
            cursorId = Math.max(cursorId, sentMessage.id);
          }
          note("info", `步骤${stepNo} 发送「${text}」`);
          break;
        }
        case "wait": {
          const seconds = Math.max(0, Math.min(600, step.seconds ?? 3));
          const remaining = Math.max(0, deadline - Date.now());
          const waitMs = Math.min(seconds * 1000, remaining);
          if (waitMs < seconds * 1000) {
            // 单步等待受整任务预算约束。
            budgetExceeded = true;
            note(
              "warn",
              `步骤${stepNo} 等待 ${seconds}s 会超出时间预算，只等 ${Math.round(waitMs / 1000)}s`,
            );
          } else {
            note("info", `步骤${stepNo} 等待 ${seconds}s`);
          }
          await sleep(waitMs);
          break;
        }
        case "click": {
          const candidate: InteractiveMessage | null =
            interactive ??
            (await waitForInteractive(
              client,
              entity,
              cursorId,
              Math.min(interactiveDeadline(), stepWaitDeadline(), deadline),
              hooks,
              { pollIntervalMs },
            ));
          if (!candidate) {
            fail(`步骤${stepNo} 没有等到带按钮的消息`, "warn");
            break;
          }
          interactive = candidate;
          note(
            "info",
            `步骤${stepNo} 消息 #${candidate.message.id} 上有 ${candidate.buttons.length} 个按钮：\n${describeButtons(candidate.buttons)}`,
          );
          let button = selectButton(candidate.buttons, step);
          let buttonMessage = candidate.message;

          // reply keyboard 的菜单常常"沿用旧消息"（机器人只发一条新文本，键盘不变），
          // 所以锚定消息里找不到时，再往更早的历史里捞一次。
          if (!button && step.text) {
            const history = await fetchRecent(client, entity, 15).catch(() => [] as Api.Message[]);
            for (const older of history.slice().reverse()) {
              if (older.id === candidate.message.id) continue;
              const buttons = flattenButtons(older);
              const found = selectButton(buttons, step);
              if (found) {
                button = found;
                buttonMessage = older;
                interactive = { message: older, buttons };
                note("info", `步骤${stepNo} 按钮「${found.text}」来自更早的消息 #${older.id}`);
                break;
              }
            }
          }

          if (!button) {
            fail(`步骤${stepNo} 没找到按钮「${step.text ?? `${step.row},${step.column}`}」`, "warn");
            note("warn", `原始 markup：${describeRawMarkup(candidate.message)}`);
            break;
          }
          const buttonTextBefore = (buttonMessage.message ?? "").trim();
          const click = await clickButton(client, entity, buttonMessage, button);
          note("info", `步骤${stepNo} 点击「${button.text}」`);
          if (click.note) note("info", `步骤${stepNo} ${click.note}`);
          if (click.callbackText) {
            callbackReplies.push(click.callbackText);
            // 弹窗回调直接归属到这一步（签到确认常常只有弹窗，没有新消息）
            stepStates[index].callback = click.callbackText;
          }
          cursorId = Math.max(cursorId, buttonMessage.id, candidate.message.id);

          // 点击已送达、弹窗没回应：机器人可能还在处理，等满一个 stepWait 看
          // 后续文字消息或原地编辑，不能只短补抓 3 秒就当没下文。
          if (click.unanswered) {
            const followUp = await waitForClickFollowUp(
              client,
              entity,
              cursorId,
              buttonMessage.id,
              buttonTextBefore,
              Math.min(stepWaitDeadline(), interactiveDeadline(), deadline),
              hooks,
              { pollIntervalMs: Math.min(pollIntervalMs, 1000) },
            );
            if (followUp) {
              stepStates[index].reply = followUp.text;
              cursorId = Math.max(cursorId, followUp.id);
              noteReply("info", `步骤${stepNo} 收到后续${peerLabel}回复 #${followUp.id}：`, followUp.text);
            } else {
              note("warn", `步骤${stepNo} 点击后没有等到后续消息`);
            }
            interactive = null;
            break;
          }

          // 点完之后机器人通常是「新发一条消息」或「原地编辑同一条消息」。
          // 还有下一步时才需要等新菜单；最后一步只短暂补抓，避免白等一整轮。
          // 点完只有弹窗回调时不等新菜单：回调就是这步的回应，白等一整轮 stepWait 是浪费；
          // 下一步若是点击，它自己会等菜单（interactive 已置空，不会拿旧菜单顶）。
          // 但只拿到回调时先补抓：机器人常在几秒后补发一条文字结果（如“签到成功”），
          // 抓到了就归属到这一步，别拿回调顶替文字回复；第一轮没等到就再等一轮，
          // 仍没等到才拿回调顶上。
          if (click.callbackText) {
            interactive = null;
            // 回调已是最终结论（如 Chenyu 的「✔️ Done!」）时不补抓，省 5 秒；
            // 「签到中...」「正在处理……」这类还在处理的回调才补抓后续文字。
            const finalCallback = isFinalCallback(click.callbackText);
            let followUp = finalCallback
              ? null
              : await waitForPeerReply(
                  client,
                  entity,
                  cursorId,
                  Math.min(Date.now() + CLICK_FOLLOWUP_WAIT_MS, interactiveDeadline(), deadline),
                  hooks,
                  { pollIntervalMs: Math.min(pollIntervalMs, 1000) },
                );
            // 第一轮没等到时再等一轮：有些机器人先回弹窗、过几秒才补发文字结果
            // （如抽奖开奖），只等一轮会漏掉。
            if (!followUp && !finalCallback) {
              followUp = await waitForPeerReply(
                client,
                entity,
                cursorId,
                Math.min(Date.now() + CLICK_FOLLOWUP_WAIT_MS, interactiveDeadline(), deadline),
                hooks,
                { pollIntervalMs: Math.min(pollIntervalMs, 1000) },
              );
            }
            if (followUp) {
              stepStates[index].reply = followUp.text;
              cursorId = Math.max(cursorId, followUp.id);
              noteReply("info", `步骤${stepNo} 收到后续${peerLabel}回复 #${followUp.id}：`, followUp.text);
            } else {
              note("info", `步骤${stepNo} 只有弹窗回应，不等新菜单`);
            }
            break;
          }
          const hasNextStep = index < task.steps.length - 1;
          const baseDeadline = Math.min(interactiveDeadline(), stepWaitDeadline(), deadline);
          const afterClickDeadline = hasNextStep
            ? baseDeadline
            : Math.min(baseDeadline, Date.now() + Math.min(3_000, stepDelayMs + 2_000));
          const waitSeconds = Math.max(1, Math.round((afterClickDeadline - Date.now()) / 1000));
          const next = await waitForInteractive(
            client,
            entity,
            cursorId,
            afterClickDeadline,
            hooks,
            {
              pollIntervalMs,
              skip: { msgId: candidate.message.id, signature: buttonSignature(candidate.buttons) },
            },
          );
          if (!next && hasNextStep) {
            note("warn", `步骤${stepNo} 点击后 ${waitSeconds}s 内没有等到新的按钮菜单`);
          }
          interactive = next ?? null;
          break;
        }
        default:
          fail(`未知步骤类型 ${(step as Step).type}`, "warn");
      }
    } catch (error) {
      fail(`步骤${stepNo} 失败：${errorMessage(error)}`);
    }
    // 记下这步动作完成时的 cursorId，作为归属窗口的左界
    stepStates[index].afterId = cursorId;

    // 步骤之间默认停一会儿，给机器人留出响应时间（wait 步骤本身就是等待，不叠加）
    const isLastStep = index === task.steps.length - 1;
    if (!isLastStep && step.type !== "wait" && stepDelayMs > 0) {
      if (step.type === "text" || step.type === "random" || step.type === "number") {
        // 文本步：发完等一等，边等边抓回执（抓到就归属到这步）。
        // 回包晚于步骤间隔也别急着发下一步：再宽限 ACTIVE_WAIT_GRACE_MS，
        // 宽限内到达的回执仍算这步；宽限内没等到才发下一步，没抓到的由最后的
        // 窗口归属补上（宽限后才到的回包仍可能错归属，见归属处的注释）。
        // 宽限内每 1 秒查一次（默认轮询间隔 3 秒会一觉睡过整个窗口）。
        const waitStart = Date.now();
        const replyDeadline = Math.min(
          waitStart + stepDelayMs + ACTIVE_WAIT_GRACE_MS,
          interactiveDeadline(),
          deadline,
        );
        let found = await waitForPeerReply(client, entity, cursorId, replyDeadline, hooks, {
          pollIntervalMs: Math.min(pollIntervalMs, 1000),
        });
        // 没等到回复、而下一步是点击（要拿这步的菜单才能点）：把这条文本再发一次。
        // 机器人偶尔漏回一条命令（如 /start 发出去了、菜单迟迟不来），重发一次常能等到；
        // /start 这类命令重发无害（只是重发一遍菜单）；只重试一次，不循环。
        // 注意 stepDelaySeconds 是步骤之间的等待，调它修不了“这步没回音”，
        // 真正起作用的是这里的重试 + 点击步等菜单的 stepWait。
        if (!found && step.type === "text" && task.steps[index + 1]?.type === "click") {
          const retryText = step.text ?? "";
          if (retryText) {
            const retryEntities = mentionEntities(retryText);
            const retryMessage = (await client.sendMessage(entity as never, {
              message: retryText,
              parseMode: false,
              formattingEntities: retryEntities.length ? retryEntities : undefined,
              replyTo: task.target.threadId ?? task.threadId ?? undefined,
            })) as Api.Message;
            if (retryMessage?.id) {
              sent.push(retryMessage.id);
              cursorId = Math.max(cursorId, retryMessage.id);
            }
            note("info", `步骤${stepNo} 没等到回复，再发一次「${retryText}」`);
            const retryStart = Date.now();
            const retryDeadline = Math.min(
              retryStart + stepDelayMs + ACTIVE_WAIT_GRACE_MS,
              interactiveDeadline(),
              deadline,
            );
            found = await waitForPeerReply(client, entity, cursorId, retryDeadline, hooks, {
              pollIntervalMs: Math.min(pollIntervalMs, 1000),
            });
          }
        }
        if (found) {
          stepStates[index].reply = found.text;
          cursorId = Math.max(cursorId, found.id);
          noteReply("info", `步骤${stepNo} 收到${peerLabel}回复 #${found.id}：`, found.text);
        }
        const remaining = stepDelayMs - (Date.now() - waitStart);
        if (remaining > 0) await sleep(remaining);
      } else {
        note("info", `步骤间等待 ${Math.round(stepDelayMs / 1000)}s`);
        await sleep(stepDelayMs);
      }
    }
  }

  if (budgetExceeded) {
    return {
      ok: false,
      message: "超出时间预算，未跑完所有步骤",
      detail: detail.join("\n"),
      sent,
      chatId,
      peerKind,
      replyText: null,
      replyId: null,
      replyFullText: null,
      allReplies: [],
      stepReplies: stepStates.map((state) => state.reply),
      stepCallbackOnly: stepStates.map(() => false),
    };
  }

  // ---------- 最后一步之后的回复 ----------
  // 三步走：① 点完按钮后机器人可能已经发了新消息（新菜单或文字结果）→ 直接用它
  //         ② 否则轮询「对方的第一条消息」（关键词判定 / 文本类最后一步都用这条）
  //         ③ 最后一步是点击、又没有关键词时，也短暂补抓一次，别让多步骤任务"看不到回复"
  const lastStep = task.steps[task.steps.length - 1];
  const wantsKeyword = Boolean(task.successKeywords?.length);
  const textLikeLastStep =
    lastStep === undefined || lastStep.type === "text" || lastStep.type === "random" || lastStep.type === "number";

  let replyText: string | null = null;
  let replyId: number | null = null;
  let replyFullText: string | null = null;

  // ① 交互消息里已经有对方的文本（点击后机器人发来的新菜单/结果）
  //    条件里用 cursorId 而不是 baseline：点击失败时 interactive 还停在被点的那条菜单上，
  //    那不是"最后一步之后的回复"。
  if (interactive && interactive.message.id > Math.max(baseline, cursorId)) {
    const text = (interactive.message.message ?? "").trim();
    if (text) {
      replyId = interactive.message.id;
      replyText = oneLine(text);
      replyFullText = text;
      noteReply("info", `收到${peerLabel}回复 #${replyId}：`, text);
    }
  }

  if (!replyId) {
    // ② 文本类最后一步 / 配了关键词：等到超时为止；③ 纯点击收尾：短补抓 3 秒
    // 最后一步的回复按任务超时等（interactiveDeadline），不用 stepWait 封顶：
    // stepWait 管的是中间步骤等菜单，最后一步的回包要等到任务自己的超时，
    // 否则回包慢的机器人会被漏掉（只等 15 秒的话，28 秒才回的文本就抓不到）。
    const fullDeadline = Math.min(interactiveDeadline(), deadline);
    const shortDeadline = Math.min(fullDeadline, Date.now() + Math.min(3_000, stepDelayMs + 2_000));
    const replyDeadline = textLikeLastStep || wantsKeyword ? fullDeadline : shortDeadline;

    const found = await waitForPeerReply(client, entity, cursorId, replyDeadline, hooks, { pollIntervalMs });
    if (found) {
      // 摘要用一行；详情里保留原始换行（formatReply 会统一换行并截断）
      replyText = oneLine(found.text) || "（无文本内容）";
      replyFullText = found.text;
      replyId = found.id;
      noteReply("info", `收到${peerLabel}回复 #${found.id}：`, found.text || "（无文本内容）");
    } else if (wantsKeyword) {
      note("warn", `等待 ${Math.round((options.stepWaitMs ?? DEFAULT_STEP_WAIT_MS) / 1000)}s 没等到回复`);
    }
  }

  // ---------- 按步骤归属回复 ----------
  // 每步的回复 = 它动作之后、到下一步动作之前，对方发的第一条文本；
  // 点击步没有文本时用弹窗回调顶上。窗口按消息 id 划：
  //   第 i 步的窗口是 (stepStates[i].afterId, stepStates[i+1].afterId]，最后一步是 (afterId, ∞)。
  // 回包晚于宽限（步骤间隔 + 2 秒）才到达、已发出下一步时，仍可能错归属到下一步
  // （已知局限：晚到的消息 id 比下一步发出的消息还大，单看 id 已无法区分）。
  {
    const messages = await fetchRecent(client, entity, Math.max(12, task.steps.length * 4)).catch(
      () => [] as Api.Message[],
    );
    for (let i = 0; i < task.steps.length; i++) {
      // 文本步已在步骤间等待里主动抓过回执的，不再覆盖
      if (stepStates[i].reply !== null) continue;
      const afterId = stepStates[i].afterId;
      const nextAfterId =
        i + 1 < task.steps.length ? stepStates[i + 1].afterId : Number.POSITIVE_INFINITY;
      let text: string | null = null;
      for (const message of messages) {
        if (message.id <= afterId || message.id > nextAfterId) continue;
        if (message.out) continue;
        const body = (message.message ?? "").trim();
        if (!body) continue;
        text = body;
        break;
      }
      stepStates[i].reply = text ?? stepStates[i].callback ?? null;
      // 没收到正文、只用弹窗回调顶上的步骤标出来（薄回调不能当成功证据）
      stepCallbackOnly[i] = text === null && stepStates[i].callback !== null;
    }
    // 上面没抓到最后一步的回复时，用归属结果补上
    const lastStepReply = stepStates[task.steps.length - 1].reply;
    if (!replyFullText && lastStepReply) {
      replyFullText = lastStepReply;
      replyText = oneLine(lastStepReply);
    }
  }

  // callback 弹窗也是机器人的回应：没有新消息、归属里也没有正文时才用它作为最终回复。
  // 必须放在归属之后：点击步补抓到的后续文字消息已经归属到那一步，兜底不能把它盖回去。
  if (!replyText && callbackReplies.length) {
    replyText = oneLine(callbackReplies[callbackReplies.length - 1]);
    replyFullText = callbackReplies[callbackReplies.length - 1];
  }

  // ---------- 判定成功 ----------
  let ok = true;
  let message = "执行完成";
  // 全部步骤的回复（按步骤顺序，含弹窗文本），关键词判定和上层取签到/myinfo 回复共用；
  // 配了关键词时仍用「最后一步之后的全部回复」判定（回复可能分好几条）。
  let allReplies: string[] = stepStates.map((state) => state.reply).filter((text): text is string => text !== null && text !== "");
  if (task.successKeywords?.length) {
    // 用「最后一步之后的全部回复」判定（回复可能分好几条）
    const messages = await fetchRecent(client, entity).catch(() => [] as Api.Message[]);
    const fresh = messages.filter((item) => item.id > Math.min(baseline, cursorId) && !item.out);
    const texts = [
      ...fresh.map((item) => (item.message ?? "").trim()),
      ...callbackReplies.map((text) => oneLine(text)),
    ].filter(Boolean);
    allReplies = texts;
    const hit = task.successKeywords.find((keyword) => texts.some((text) => text.includes(keyword)));
    if (hit) {
      message = `命中关键词「${hit}」`;
      note("info", message);
    } else {
      ok = false;
      message = `未匹配到关键词（${task.successKeywords.join(" / ")}）`;
      const preview = texts.slice(-2).join(" | ");
      note("warn", preview ? `${message}；最近回复：${preview.slice(0, 300)}` : message);
    }
  } else if (stepFailures > 0) {
    // 没有关键词时，任一步骤出错即视为任务失败。
    ok = false;
    message = `执行失败：${stepFailures} 个步骤出错（${lastStepError || "见步骤日志"}）`;
    note("warn", message);
  } else if (replyText) {
    message = `执行完成 · 收到回复「${oneLine(replyText, 40)}」`;
  }

  return { ok, message, detail: detail.join("\n"), sent, chatId, peerKind, replyText, replyId, replyFullText, allReplies, stepReplies: stepStates.map((state) => state.reply), stepCallbackOnly };
}
