/** 目标类型识别 + 取「最后一步之后对方回的第一条」 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import { classifyPeer, mentionEntities, pickFirstPeerReply } from "../src/telegram/executor.ts";

test("classifyPeer：机器人 / 用户 / 群组 / 频道", () => {
  assert.equal(classifyPeer({ className: "User", bot: true }), "bot");
  assert.equal(classifyPeer({ className: "User", bot: false }), "user");
  assert.equal(classifyPeer({ className: "User" }), "user");
  assert.equal(classifyPeer({ className: "Chat" }), "group");
  assert.equal(classifyPeer({ className: "Channel", megagroup: true }), "group");
  assert.equal(classifyPeer({ className: "Channel", broadcast: true }), "channel");
  // 已经解析成 TL 原始结构时只有 _ 字段
  assert.equal(classifyPeer({ _: "channel", megagroup: true }), "group");
  assert.equal(classifyPeer(undefined), "user");
});

test("pickFirstPeerReply：取最后一步之后、对方发的第一条", () => {
  const messages = [
    { id: 10, out: true, message: "我自己发的" },
    { id: 12, out: false, message: "机器人回复 1" },
    { id: 13, out: false, message: "机器人回复 2" },
  ];
  assert.deepEqual(pickFirstPeerReply(messages, 11), messages[1]);
  // 只取 afterId 之后的
  assert.deepEqual(pickFirstPeerReply(messages, 12), messages[2]);
  // 全都是自己发的 → 没有回复
  assert.equal(pickFirstPeerReply([{ id: 20, out: true, message: "x" }], 11), null);
  assert.equal(pickFirstPeerReply([], 0), null);
});

test("pickFirstPeerReply：顺序打乱也取 id 最小的那条", () => {
  const messages = [
    { id: 15, out: false, message: "后到的" },
    { id: 12, out: false, message: "先到的" },
  ];
  assert.equal(pickFirstPeerReply(messages, 10)?.message, "先到的");
});

test("pickFirstPeerReply：群组场景（别人发的都算，我自己发的排除）", () => {
  const messages = [
    { id: 30, out: true, message: "我：签到" },
    { id: 31, out: false, message: "群友：今天签过了" },
    { id: 32, out: false, message: "机器人：签到成功" },
  ];
  assert.equal(pickFirstPeerReply(messages, 29)?.message, "群友：今天签过了");
});

/* ---------- 回复格式：摘要一行，详情保留换行 ---------- */

import { formatReply, oneLine } from "../src/telegram/executor.ts";

test("oneLine：机器人回复的换行折成 /，用于单行摘要", () => {
  assert.equal(oneLine("签到成功！\n当前积分 3 点"), "签到成功！ / 当前积分 3 点");
  assert.equal(oneLine("第一行\n\n  第二行  "), "第一行 / 第二行");
  assert.equal(oneLine("单行回复"), "单行回复");
});

test("oneLine：超长截断并带省略号", () => {
  const flat = oneLine("字".repeat(300), 20);
  assert.equal(flat.length, 21);
  assert.ok(flat.endsWith("…"));
});

test("formatReply：保留换行与缩进，去掉行尾空白和首尾空行", () => {
  assert.equal(formatReply("签到成功！\n当前积分 3 点"), "签到成功！\n当前积分 3 点");
  assert.equal(formatReply("\n\n第一行  \n\n  第二行\t\n\n"), "第一行\n\n  第二行");
  assert.equal(formatReply("a\r\nb\rc"), "a\nb\nc");
  assert.equal(formatReply("单行回复"), "单行回复");
  assert.equal(formatReply("  \n\n  "), "");
});

test("formatReply：超长按字符截断并带省略号", () => {
  const text = formatReply("字".repeat(300), 20);
  assert.equal(text.length, 21);
  assert.ok(text.endsWith("…"));
});

test("mentionEntities：@username 生成真艾特实体，邮箱不误伤", () => {
  const [e] = mentionEntities("@example_bot 签到");
  assert.equal(e.offset, 0);
  assert.equal(e.length, 12);
  const [e2] = mentionEntities("签到 @example_bot");
  assert.equal(e2.offset, 3);
  assert.equal(mentionEntities("每日签到").length, 0);
  assert.equal(mentionEntities("联系 a@example.com").length, 0);
});
