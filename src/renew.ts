/**
 * 自动续费：余额解析 + 续费执行（照搬 tg-signer 的 renew.py）。
 *
 * 流程：余额优先用本轮签到刚抓到的 myinfo 回复（同一轮、同一任务，里面有余额才算）；
 * 读不到时再发命令现读一次（/myinfo 或 /profile）
 * → 余额达标且今天没续过 → 发 /shop 找续费按钮（按钮在 /start 菜单上时配 menuPath 走 /start，
 * 空数组表示不用再点子菜单）点下去
 * → 有二次确认弹窗就点确认 → 按机器人回复的成功/失败关键词定胜负；
 * 点击弹窗超时（BOT_RESPONSE_TIMEOUT）且回复含糊时，重读余额核验：
 * 扣了费算续上，余额没动就完整重试一次，读不到余额不敢重试、报 click-sent-unclear。
 * 续费成功后重读一次信息命令，取续费后的余额与有效期供面板显示。
 *
 * 现读到的信息回复随结果带回（infoReply），上层在面板 myinfoReply 为空或只有回调时
 * 用它补上，免得同一个命令为续费再发一次。
 *
 * 余额与续费按钮等配置在任务的 renewal 字段里（真实 bot 名由用户在界面填，
 * 不写进仓库）；今天续过没有存在 kv（`renew:<任务 id>` = 北京日期）。
 */
import type { Task } from "./types";
import type { TelegramClient } from "teleproto";
import { executeTask, resolveEntity, type EntityLike, type ExecHooks, type ExecuteOutcome } from "./telegram/executor";

/**
 * 余额解析：按标签优先级逐个试，不再按整句格式硬编码。
 * 每条都是「余额标签 + 灵活分隔符 + 数字」：标签后可跟冒号 / 竖线 / 顿号 / 空格
 * 再接数字（分隔符可省，空格可跨行），数字前带 + 号的增量不认。
 * 覆盖「积分余额：1234」「持有积分 | 567」「当前积分：1333」「当前积分 2」
 * 「🍒 积分 | 2」「你的余额：1333 积分」等写法；日期与统计数字前面没有积分
 * 标签，不会被误认。具体标签优先于裸「积分」，裸「积分」只认带强分隔符
 * （冒号/竖线）的，避免把「获得积分 50」这类奖励数当成余额。
 */
const BALANCE_RES = [
  /积分余额\s*[：:｜|、]?\s*(\d+)/,
  /当前积分\s*[：:｜|、]?\s*(\d+)/,
  /持有积分\s*[：:｜|、]?\s*(\d+)/,
  /剩余积分\s*[：:｜|、]?\s*(\d+)/,
  /我的积分\s*[：:｜|、]?\s*(\d+)/,
  /可用积分\s*[：:｜|、]?\s*(\d+)/,
  /积分\s*[：:｜|]\s*(\d+)/,
  /余额\s*[：:]\s*(\d+)\s*积分/,
];
const EXP_RE = /到期时间[ |]*(\d{4})-(\d{2})-(\d{2})/;
const DAYS_RE = /剩余\s*(\d+)\s*天/;
/** 续费结果里的成功字样 */
export const RENEW_POS = ["成功", "已续", "续费成功", "开通成功", "已开通"];
/** 续费结果里的失败字样 */
export const RENEW_NEG = ["余额不足", "失败", "已结束", "已过期", "已失效", "未成功"];

export type RenewalOutcome =
  | "renewed"
  | "not-renewed"
  | "balance-below-threshold"
  | "already-renewed-today"
  | "no-balance-found"
  | "no-profile-reply"
  | "no-shop-reply"
  | "click-sent-unclear"
  | "failed";

export interface RenewalResult {
  name: string;
  bot: string;
  outcome: RenewalOutcome;
  /** 续费按钮文本（推送里用，如「续费7天」） */
  button: string;
  /** 简短原因（推送失败行用） */
  detail: string;
  /** 按信息回复算出的剩余天数（到期时间优先；读不到为 null）。读不到余额 / 余额不足时，
   * 距到期 ≤7 天要推预警，靠它判定紧急程度；其它结果不填 */
  daysLeft?: number | null;
  /** 现读到的信息回复（只有没复用 myinfo 回复、实际发了 infoCommand 时才有）；
   * 上层在面板 myinfoReply 为空或只有回调时用它补上 */
  infoReply?: string;
}

/** 从一段 bot 回复里解析积分余额，找不到返回 null */
export function parseBalance(text: string): number | null {
  const body = String(text ?? "");
  for (const rx of BALANCE_RES) {
    const m = rx.exec(body);
    if (m) return Number(m[1]);
  }
  return null;
}

export interface RenewState {
  days: number | null;
  /** 到期日期 "YYYY-MM-DD"，没有为 null */
  exp: string | null;
}

/** 从信息回复里解析（剩余天数，到期日期）；到期时间优先。today 供单测固定当天，默认北京今天 */
export function parseRenewState(text: string, today?: string): RenewState {
  const body = String(text ?? "");
  const m = EXP_RE.exec(body);
  const exp = m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  const m2 = DAYS_RE.exec(body);
  let days = m2 ? Number(m2[1]) : null;
  if (days === null && exp) {
    // 只有到期日期时，按北京今天算剩余天数
    const base = today ?? beijingDate(Date.now(), 8);
    days = Math.round((Date.parse(exp) - Date.parse(base)) / 86_400_000);
  }
  return { days, exp };
}

/** 指定时刻在某时区（小时偏移）的北京式日期 "YYYY-MM-DD" */
export function beijingDate(nowMs: number, timezoneOffsetHours: number): string {
  const shifted = new Date(nowMs + timezoneOffsetHours * 3_600_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** 续费结果文本定胜负：有成功字样且无失败字样 → 续上了 */
export function classifyRenewReply(text: string): "renewed" | "not-renewed" | "unclear" {
  const body = String(text ?? "");
  const pos = RENEW_POS.some((w) => body.includes(w));
  const neg = RENEW_NEG.some((w) => body.includes(w));
  if (pos && !neg) return "renewed";
  if (neg && !pos) return "not-renewed";
  return "unclear";
}

function hasPos(text: string): boolean {
  return RENEW_POS.some((w) => text.includes(w));
}

function oneLine(text: string, limit = 200): string {
  return String(text ?? "")
    .replace(/\s*\n+\s*/g, " / ")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
    .slice(0, limit);
}

/** 压成一行但保留尾部：执行详情的开头是菜单原文，按钮步在尾部，截头会把关键行截掉 */
function oneLineTail(text: string, limit = 200): string {
  const flat = String(text ?? "")
    .replace(/\s*\n+\s*/g, " / ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return flat.length > limit ? `…${flat.slice(-limit)}` : flat;
}

/** 续费结果的 detail：有机器人回复就以回复开头（推送取首行），再附执行详情尾部 */
function renewDetail(reply: string, detail: string): string {
  const head = oneLine(reply, 120);
  const tail = oneLineTail(detail, head ? 80 : 200);
  return head ? (tail ? `${head} / ${tail}` : head) : tail;
}

/** 拼一个仅供 executeTask 用的合成任务（只填执行器会读的字段）。
 * 步间等待继承原任务、保底 5 秒：续费的 /shop 这类命令常要等慢 bot 回菜单，
 * 等太短执行器会误判没回复而把命令重发一次；原任务等 15 秒的，续费也等 15 秒。
 * 导出仅供单测校验步间等待。 */
export function syntheticTask(task: Task, steps: Task["steps"], keywords: string[]): Task {
  return {
    ...task,
    id: -1,
    steps,
    successKeywords: keywords,
    timeoutSeconds: 30,
    stepDelaySeconds: Math.max(task.stepDelaySeconds ?? 1, 5),
    cleanupPrevious: false,
    deleteAfterSeconds: 0,
  };
}

export interface RenewStore {
  getKv(key: string): Promise<string | null>;
  setKv(key: string, value: string): Promise<void>;
}

export interface RenewDeps {
  store: RenewStore;
  hooks: ExecHooks;
  pollIntervalMs: number;
  stepWaitMs: number;
  /** 时区偏移小时（用于「今天」的判定），默认 8 */
  timezone?: number;
}

/**
 * 续费成功后重读一次信息命令，取续费后的余额与有效期供面板显示。
 * 胜负已由关键词定下，这次重读不是核验；只有重读回来且能解析出余额时才采用，
 * 重读失败或读不到余额时返回 null，调用方保留原来的回复。
 */
async function refreshInfoAfterRenewal(
  client: TelegramClient,
  task: Task,
  deps: RenewDeps,
  entity: EntityLike,
  infoCommand: string,
): Promise<string | null> {
  try {
    const infoTask = syntheticTask(task, [{ type: "text", text: infoCommand }], []);
    const infoOutcome = await executeTask(client, infoTask, {
      hooks: deps.hooks,
      entity,
      pollIntervalMs: deps.pollIntervalMs,
      stepWaitMs: deps.stepWaitMs,
    });
    const text = infoOutcome.replyFullText ?? infoOutcome.replyText ?? "";
    return parseBalance(text) !== null ? text : null;
  } catch {
    return null;
  }
}

/**
 * 对一个签到任务跑续费。余额优先用本轮签到刚抓到的 myinfo 回复（同一轮、同一任务），
 * 只有它里面读不到余额时才现发 infoCommand 补读一次。
 */
export async function runRenewal(
  client: TelegramClient,
  task: Task,
  deps: RenewDeps,
  reuseInfoReply?: string | null,
): Promise<RenewalResult> {
  const renewal = task.renewal;
  const bot = task.target.username ? `@${task.target.username}` : task.target.id;
  const name = task.name;
  const button = renewal?.button ?? "";
  // 现读到的信息回复（只有实际发了 infoCommand 才有；复用 myinfo 回复时为空，
  // 那份回复本来就在面板里，不用再带回来）
  let freshInfoReply: string | null = null;
  const fail = (outcome: RenewalOutcome, detail: string, daysLeft?: number | null): RenewalResult => ({
    name,
    bot,
    outcome,
    button,
    detail,
    ...(daysLeft !== undefined ? { daysLeft } : {}),
    ...(freshInfoReply ? { infoReply: freshInfoReply } : {}),
  });
  if (!renewal || !renewal.enabled) {
    return fail("failed", "未配置续费");
  }
  const tz = deps.timezone ?? 8;
  const today = beijingDate(Date.now(), tz);
  const renewedKey = `renew:${task.id}`;
  if (await deps.store.getKv(renewedKey) === today) {
    return fail("already-renewed-today", "今天已续过");
  }
  const minBalance = Math.max(0, renewal.minBalance ?? 0);
  const infoCommand = (renewal.infoCommand ?? "/myinfo").trim() || "/myinfo";

  // 1. 读余额：本轮签到刚抓到的回复里有余额就直接用（不重发）；没有余额才现读。
  //    回调文本（「签到中...」）里没有余额，不算“有”，必须现读，不能拿它当余额。
  const entity = await resolveEntity(client, task.target);
  let infoText = "";
  if (reuseInfoReply && parseBalance(reuseInfoReply) !== null) {
    infoText = reuseInfoReply;
  } else {
    const infoTask = syntheticTask(task, [{ type: "text", text: infoCommand }], []);
    const infoOutcome = await executeTask(client, infoTask, {
      hooks: deps.hooks,
      entity,
      pollIntervalMs: deps.pollIntervalMs,
      stepWaitMs: deps.stepWaitMs,
    });
    infoText = infoOutcome.replyFullText ?? infoOutcome.replyText ?? "";
    freshInfoReply = infoText || null;
  }
  if (!infoText) {
    return fail("no-profile-reply", `读余额：发 ${infoCommand} 后没有收到带余额的回复`);
  }
  const before = parseRenewState(infoText);
  const balance = parseBalance(infoText);
  if (balance === null) {
    return fail("no-balance-found", "读余额：回复里没有找到积分余额", before.days);
  }
  if (balance < minBalance) {
    return fail("balance-below-threshold", `读余额：余额 ${balance} 小于阈值 ${minBalance}`, before.days);
  }

  // 2. 找续费按钮并点下去：配了菜单路径就先 /start 逐级点进去（空数组表示按钮就在
  //    /start 菜单上，不用再点子菜单）；没配才发 /shop（有些机器人没有 /shop 这个命令）。
  //    定胜负只看机器人回复，不看执行详情——详情里有我们自己的日志词（如「点击失败」），
  //    混进去会把含糊误判成没续上。
  interface Attempt {
    reply: string;
    detail: string;
    decided: "renewed" | "not-renewed" | "unclear";
    /** 点击送达但弹窗超时没回应（BOT_RESPONSE_TIMEOUT） */
    unanswered: boolean;
  }
  const attemptOnce = async (): Promise<Attempt | RenewalResult> => {
    const steps: Task["steps"] = [];
    if (renewal.menuPath) {
      steps.push({ type: "text", text: "/start" });
      for (const menu of renewal.menuPath) steps.push({ type: "click", text: menu });
    } else {
      steps.push({ type: "text", text: "/shop" });
    }
    steps.push({ type: "click", text: button });
    let outcome: ExecuteOutcome;
    try {
      outcome = await executeTask(client, syntheticTask(task, steps, []), {
        hooks: deps.hooks,
        entity,
        pollIntervalMs: deps.pollIntervalMs,
        stepWaitMs: deps.stepWaitMs,
      });
    } catch (error) {
      return fail("failed", `找按钮：续费执行失败：${error instanceof Error ? error.message : String(error)}`);
    }
    let reply = outcome.replyFullText ?? outcome.replyText ?? "";
    let detail = outcome.detail ?? "";
    if (!outcome.ok && !reply.trim() && !detail.trim()) {
      return fail("no-shop-reply", `找按钮：没有找到续费按钮「${button}」`);
    }
    // 二次确认：回复（或菜单详情）里有「确认」就再点一次确认按钮
    if (`${reply}\n${detail}`.includes("确认") && classifyRenewReply(reply) === "unclear") {
      try {
        const confirmOutcome = await executeTask(
          client,
          syntheticTask(task, [{ type: "click", text: "确认" }], []),
          { hooks: deps.hooks, entity, pollIntervalMs: deps.pollIntervalMs, stepWaitMs: deps.stepWaitMs },
        );
        reply = confirmOutcome.replyFullText ?? confirmOutcome.replyText ?? reply;
        detail = `${detail}\n${confirmOutcome.detail ?? ""}`;
      } catch {
        /* 确认点不上就按含糊处理，下面统一收尾 */
      }
    }
    return {
      reply,
      detail,
      decided: classifyRenewReply(reply),
      unanswered: detail.includes("BOT_RESPONSE_TIMEOUT"),
    };
  };

  const finishRenewed = async (detailText: string): Promise<RenewalResult> => {
    await deps.store.setKv(renewedKey, today);
    const refreshed = await refreshInfoAfterRenewal(client, task, deps, entity, infoCommand);
    if (refreshed) freshInfoReply = refreshed;
    return fail("renewed", detailText);
  };

  /**
   * 点击弹窗超时、回复又定不了胜负时，重读一次余额核验：扣了费（或有效期延了）
   * 就是续上了；余额没动说明这次点击没被处理，可以安全重试一次；
   * 读不到余额则不敢重试（怕重复扣费），按含糊报。
   */
  const verifyByBalance = async (): Promise<"renewed" | "unchanged" | "unknown"> => {
    const refreshed = await refreshInfoAfterRenewal(client, task, deps, entity, infoCommand);
    if (!refreshed) return "unknown";
    freshInfoReply = refreshed;
    const afterBalance = parseBalance(refreshed);
    const afterState = parseRenewState(refreshed);
    const cost = renewalCost(button);
    const deducted = afterBalance !== null && balance - afterBalance >= (cost ?? 1);
    const extended = Boolean(before.exp && afterState.exp && afterState.exp > before.exp);
    if (deducted || extended) return "renewed";
    return afterBalance !== null && afterBalance >= balance ? "unchanged" : "unknown";
  };

  let attempt = await attemptOnce();
  if (!("decided" in attempt)) return attempt;
  if (attempt.decided === "renewed") return finishRenewed(renewDetail(attempt.reply, attempt.detail));
  if (attempt.decided === "not-renewed") {
    return fail("not-renewed", renewDetail(attempt.reply, attempt.detail));
  }
  if (attempt.unanswered) {
    const verified = await verifyByBalance();
    if (verified === "renewed") {
      await deps.store.setKv(renewedKey, today);
      return fail("renewed", `点按钮：弹窗超时后重读余额已扣费，续上了 / ${oneLineTail(attempt.detail, 80)}`);
    }
    if (verified === "unchanged") {
      // 余额没动：上一次点击没被机器人处理，再完整试一次（新菜单、新点击）
      attempt = await attemptOnce();
      if (!("decided" in attempt)) return attempt;
      if (attempt.decided === "renewed") return finishRenewed(renewDetail(attempt.reply, attempt.detail));
      if (attempt.decided === "not-renewed") {
        return fail("not-renewed", renewDetail(attempt.reply, attempt.detail));
      }
      if (attempt.unanswered && (await verifyByBalance()) === "renewed") {
        await deps.store.setKv(renewedKey, today);
        return fail("renewed", `点按钮：重试弹窗超时后重读余额已扣费，续上了 / ${oneLineTail(attempt.detail, 80)}`);
      }
    }
  }

  // 含糊：点击已发出但关键词定不了胜负，直接报含糊（弹窗超时的已在上面核验过）
  return fail(
    "click-sent-unclear",
    `点按钮：点击已发出，但没确认到是否续上 / ${oneLineTail(attempt.detail, 120)}`,
  );
}

/** 续费成功后推送里要用的扣费数（与 tg-signer 的续费成本一致） */
export function renewalCost(button: string): number | null {
  if (button.includes("续费7天")) return 700;
  if (button.includes("周卡")) return 699;
  if (button.includes("账号续期30天")) return 666;
  if (button.includes("账号续期")) return 500;
  if (button.includes("积分续期30天")) return 400;
  return null;
}

/** 仅供单测：确认弹窗里有没有「确认」 */
export function needsConfirm(text: string): boolean {
  return String(text ?? "").includes("确认") && !hasPos(text);
}
