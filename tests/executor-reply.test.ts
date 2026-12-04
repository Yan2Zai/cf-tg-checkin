/**
 * 执行器：抓「最后一步之后的回复」的格式。
 *
 * 用一个极简的假 client 覆盖真实路径：发文本 → 轮询 → 拿到对方的回复。
 * 重点是**日志格式**：摘要折成一行，详情保留原始换行，而且不能重复记两次。
 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import { executeTask, isFinalCallback, pickLateReply } from "../src/telegram/executor.ts";
import type { Task } from "../src/types.ts";

const MULTI_LINE = "签到成功！\n当前积分 3 点";

/** 假 client：第一次 getMessages 只有旧消息，sendMessage 之后能读到机器人回复 */
function fakeClient(reply: { id: number; text: string; out?: boolean }) {
  let sent = false;
  const history: Array<{ id: number; out: boolean; message: string }> = [
    { id: 100, out: false, message: "上一条旧消息" },
  ];
  return {
    calls: { send: 0, fetch: 0 },
    async getMessages() {
      this.calls.fetch += 1;
      return history.slice();
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      this.calls.send += 1;
      sent = true;
      history.push({ id: 101, out: true, message: params.message });
      if (reply.id > 101) history.push({ id: reply.id, out: reply.out ?? false, message: reply.text });
      return { id: 101 };
    },
    async deleteMessages() {
      return undefined;
    },
    get connected() {
      return true;
    },
    get hasSent() {
      return sent;
    },
  };
}

function makeTask(over: Partial<Task> = {}): Task {
  return {
    id: 1,
    name: "测试任务",
    enabled: true,
    target: { kind: "user", id: "1", username: "bot", peerKind: "bot" },
    threadId: null,
    schedule: { kind: "daily", time: "09:30", jitterSeconds: 0 },
    steps: [{ type: "text", text: "/sign" }],
    successKeywords: [],
    timeoutSeconds: 5,
    stepDelaySeconds: 0,
    deleteAfterSeconds: 0,
    cleanupPrevious: false,
    source: "ui",
    nextRunAt: null,
    lastRunAt: null,
    lastResult: null,
    lastMessage: null,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  } as Task;
}

test("执行器：多行回复在摘要里折成一行，详情保留换行", async () => {
  const client = fakeClient({ id: 200, text: MULTI_LINE });
  const outcome = await executeTask(client as never, makeTask(), {
    entity: { id: 1, username: "bot", className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 500,
    stepWaitMs: 800,
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.replyId, 200);
  assert.equal(outcome.replyText, "签到成功！ / 当前积分 3 点", "回复摘要要折成一行");
  const replyLines = outcome.detail.split("\n").filter((line) => line.includes("收到机器人回复"));
  assert.equal(replyLines.length, 1, "回复只该记一条");
  assert.match(replyLines[0], /收到机器人回复 #200：$/);
  assert.match(outcome.detail, /收到机器人回复 #200：\n  签到成功！\n  当前积分 3 点/);
  assert.match(outcome.message, /收到回复「签到成功！ \/ 当前积分 3 点」/);
});

test("执行器：回复来自别人（群组场景）也能拿到", async () => {
  const client = fakeClient({ id: 300, text: "今天签过了" });
  const outcome = await executeTask(client as never, makeTask({ target: { kind: "chat", id: "-100", peerKind: "group" } }), {
    entity: { id: -100, className: "Chat" } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 500,
    stepWaitMs: 800,
  });
  assert.equal(outcome.peerKind, "group");
  assert.equal(outcome.replyText, "今天签过了");
});

test("执行器：自己的消息不算回复", async () => {
  const client = fakeClient({ id: 400, text: "我自己的回声", out: true });
  const outcome = await executeTask(client as never, makeTask(), {
    entity: { id: 1, username: "bot", className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 500,
    stepWaitMs: 700,
  });
  assert.equal(outcome.replyText, null);
  assert.equal(outcome.message, "执行完成");
});

/* ---------- 多步骤：点完按钮之后的回复 ---------- */

/**
 * 假 client：模拟真实时序 —— 发文本之后机器人才回菜单，点完按钮再回文字结果。
 * 注意菜单必须出现在我们的消息之后，否则执行器（正确地）会把它当成过期菜单忽略。
 */
function multiStepClient(resultText: string) {
  const history: Array<{ id: number; out: boolean; message: string; replyMarkup?: unknown }> = [
    { id: 100, out: false, message: "旧消息" },
  ];
  return {
    async getMessages() {
      return history.slice();
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      history.push({ id: 102, out: true, message: params.message });
      // 机器人回一条带按钮的菜单
      history.push({
        id: 103,
        out: false,
        message: "请选择要签到的账号",
        replyMarkup: { rows: [{ buttons: [{ text: "个人资料", data: Buffer.from("x") }] }] },
      });
      return { id: 102 };
    },
    async invoke() {
      history.push({ id: 104, out: false, message: resultText });
      return {};
    },
    async getInputEntity() {
      return { id: 1 };
    },
    async deleteMessages() {
      return undefined;
    },
    get connected() {
      return true;
    },
  };
}

test("多步骤：最后一步是点击时也能拿到回复（点完机器人发的消息）", async () => {
  const client = multiStepClient("签到成功，明天再来");
  const outcome = await executeTask(client as never, makeTask({ steps: [{ type: "text", text: "/sign" }, { type: "click", text: "个人资料" }] }), {
    entity: { id: 1, username: "bot", className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 500,
    stepWaitMs: 1500,
  });
  assert.equal(outcome.replyText, "签到成功，明天再来", "多步骤任务也要显示最后一步之后的回复");
  assert.ok(outcome.replyId && outcome.replyId >= 103);
  assert.match(outcome.detail, /收到机器人回复 #10\d：签到成功/);
});

/* ---------- callback 弹窗回应 ---------- */

/**
 * 最后一步点按钮时，机器人可能只回一个 callback 弹窗（没有新消息）。
 * 这条文本要作为最终「收到回复」，并参与关键词判定。
 */
function callbackOnlyClient(text: string) {
  const history: Array<{ id: number; out: boolean; message: string; replyMarkup?: unknown }> = [
    { id: 100, out: false, message: "旧消息" },
    {
      id: 101,
      out: false,
      message: "菜单",
      replyMarkup: { rows: [{ buttons: [{ text: "签到", data: Buffer.from([1]) }] }] },
    },
  ];
  return {
    async getMessages() {
      return history.slice();
    },
    async getInputEntity() {
      return { id: 1 };
    },
    async invoke() {
      return { message: text };
    },
    async sendMessage() {
      return { id: 102 };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
}

test("执行器：只有 callback 回应时也作为「收到回复」", async () => {
  const answer = "您今天已经签到过了，请明天再来!";
  const outcome = await executeTask(callbackOnlyClient(answer) as never, makeTask({ steps: [{ type: "click", text: "签到" }] }), {
    entity: { id: 1, className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 100,
    stepWaitMs: 400,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.replyText, answer);
  assert.match(outcome.message, /收到回复/);
  assert.doesNotMatch(outcome.detail, /没有等到新的按钮菜单/);
});

test("执行器：callback 回应也能命中成功关键词", async () => {
  const outcome = await executeTask(
    callbackOnlyClient("签到成功，明天再来") as never,
    makeTask({ steps: [{ type: "click", text: "签到" }], successKeywords: ["签到成功"] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 100,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.ok, true);
  assert.match(outcome.message, /命中关键词/);
});

/* ---------- 点击只拿回调时补抓后续文字消息 ---------- */

/**
 * 点按钮后机器人先回「签到中...」弹窗，真正的签到结果（「签到成功！获得 N 积分」）
 * 几秒后才以文字消息发出。执行器要多等一会儿把它抓回来、归属到点击步，
 * 不能拿回调顶替文字回复，也不能让它错归属到下一步。
 */
function callbackThenTextClient(callbackText: string, followUpText: string, followUpDelayMs: number) {
  const history: Array<{ id: number; out: boolean; message: string; replyMarkup?: unknown }> = [
    { id: 100, out: false, message: "旧消息" },
    {
      id: 101,
      out: false,
      message: "菜单",
      replyMarkup: { rows: [{ buttons: [{ text: "签到", data: Buffer.from([1]) }] }] },
    },
  ];
  let nextId = 102;
  return {
    async getMessages() {
      return history.slice();
    },
    async getInputEntity() {
      return { id: 1 };
    },
    async invoke() {
      // 回调先回，文字结果晚一点才到
      setTimeout(() => {
        history.push({ id: nextId++, out: false, message: followUpText });
      }, followUpDelayMs);
      return { message: callbackText };
    },
    async sendMessage() {
      return { id: nextId++ };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
}

test("执行器：点击只拿回调时补抓后续文字消息，归属到点击步", async () => {
  const outcome = await executeTask(
    callbackThenTextClient("签到中...", "签到成功！获得 96 积分", 50) as never,
    makeTask({ steps: [{ type: "click", text: "签到" }] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 100,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.replyText, "签到成功！获得 96 积分", "后续文字消息应顶替回调成为最终回复");
  assert.equal(outcome.stepReplies?.[0], "签到成功！获得 96 积分", "后续文字消息应归属到点击步");
  assert.deepEqual(outcome.stepCallbackOnly, [false], "抓到正文后不再是仅回调");
});

test("执行器：点击只拿回调、文字结果晚于第一轮补抓时，第二轮能抓到", async () => {
  // 弹窗先回、文字结果 8 秒后才到：第一轮补抓（5 秒）等不到，第二轮（再 5 秒）要抓到；
  // 旧逻辑只有一轮补抓加 2 秒收尾，等不到 8 秒后的消息。
  const outcome = await executeTask(
    callbackThenTextClient("🎲 正在抽取今日手气...", "🎲 今日手气：8 积分\n💎 当前积分：18", 8000) as never,
    makeTask({ steps: [{ type: "click", text: "签到" }] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 100,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.replyText, "🎲 今日手气：8 积分 / 💎 当前积分：18", "第二轮补抓应抓到晚到的文字结果");
  assert.equal(outcome.stepReplies?.[0], "🎲 今日手气：8 积分\n💎 当前积分：18", "晚到的文字结果应归属到点击步");
  assert.deepEqual(outcome.stepCallbackOnly, [false], "抓到正文后不再是仅回调");
});

test("执行器：点击只拿回调、后续一直没来时仍用回调顶上", async () => {
  const outcome = await executeTask(
    callbackOnlyClient("签到中...") as never,
    makeTask({ steps: [{ type: "click", text: "签到" }] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 100,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.replyText, "签到中...");
  assert.deepEqual(outcome.stepCallbackOnly, [true], "没抓到正文时仍标仅回调");
});

test("执行器：回调已是最终结论（✔️ Done!）时不补抓后续文字", () => {
  // Chenyu 系只回「✔️ Done!」，从不补发文字：补抓白等 5 秒，直接跳过。
  assert.equal(isFinalCallback("✔️ Done!"), true);
  assert.equal(isFinalCallback("签到成功"), true);
  assert.equal(isFinalCallback("您今天已经签到过了"), true);
  // 还在处理的回调要补抓
  assert.equal(isFinalCallback("签到中..."), false);
  assert.equal(isFinalCallback("正在处理签到……"), false);
  assert.equal(isFinalCallback(""), false);
});

/** 收尾补读 pickLateReply：任务 00:05:54 开始、00:06:26 收尾，花海云的文字 00:06:27 才到 */
const RUN_START = Date.parse("2026-12-04T00:05:54+08:00");
const RUN_END = Date.parse("2026-12-04T00:06:26+08:00");
const toSec = (ms: number) => Math.floor(ms / 1000);
const lateMsg = (over: Record<string, unknown> = {}) => ({
  id: 900,
  date: toSec(Date.parse("2026-12-04T00:06:27+08:00")),
  out: false,
  message: "签到成功，获得 175 MB 流量。",
  ...over,
});

test("收尾补读：收尾后不久到达的文字能挑中", () => {
  const found = pickLateReply([lateMsg()], RUN_START, RUN_END);
  assert.ok(found, "收尾后 1 秒到的文字应挑中");
  assert.equal(found?.id, 900);
});

test("收尾补读：任务开始前的旧消息不算", () => {
  const found = pickLateReply(
    [lateMsg({ id: 800, date: toSec(Date.parse("2026-12-03T23:19:34+08:00")), message: "流量使用情况" })],
    RUN_START,
    RUN_END,
  );
  assert.equal(found, null, "开始前的消息即使有正文也不算");
});

test("收尾补读：自己发的命令不算", () => {
  const found = pickLateReply([lateMsg({ out: true, message: "/checkin" })], RUN_START, RUN_END);
  assert.equal(found, null, "out 的消息是我们自己发的命令");
});

test("收尾补读：空正文的消息不算", () => {
  const found = pickLateReply([lateMsg({ message: "   " })], RUN_START, RUN_END);
  assert.equal(found, null, "纯媒体/空正文不能当签到回复");
});

test("收尾补读：宽限之后才到的消息不算", () => {
  const found = pickLateReply(
    [lateMsg({ date: toSec(RUN_END + 121_000) })],
    RUN_START,
    RUN_END,
  );
  assert.equal(found, null, "收尾 120 秒后才到的很可能是之后手动操作引来的回复");
});

test("收尾补读：多条时取 id 最小的第一条", () => {
  const found = pickLateReply(
    [
      lateMsg({ id: 901, date: toSec(Date.parse("2026-12-04T00:06:30+08:00")), message: "第二条" }),
      lateMsg({ id: 900 }),
    ],
    RUN_START,
    RUN_END,
  );
  assert.equal(found?.id, 900, "第一条才是晚到的签到回复");
  assert.equal(found?.message, "签到成功，获得 175 MB 流量。");
});
