# 小狼杀：阶段9新对话交接记录

## 当前状态

- 当前阶段：阶段9，主控分派与多子代理协作开发审查。
- 已完成切片：`S8-SLICE-01` 至 `S8-SLICE-06`。
- 最新完成切片：`S8-SLICE-06 / P9-S06`，投票、平票、放逐、遗言。
- 下一步切片：`S8-SLICE-07 / P9-S07`，当前局持久化与刷新恢复。
- 普通阶段9切片通过后暂不触发 `HITL-001`；`HITL-001` 仍等 `S8-SLICE-12` 通过后进入阶段10执行。

## P9-S06 完成摘要

本轮在规则层完成一轮白天投票闭环：

- `submit_vote`：支持目标投票、弃票、禁止自投、拒绝死亡目标、拒绝错误投票轮次、拒绝重复投票。
- 首轮投票结算：唯一最高票进入放逐；最高有效票平票进入 `tie_speech`；无放逐时执行胜负检查并进入下一夜或复盘。
- `submit_tie_speech`：仅首轮最高票平票玩家可顺次拉票；拉票完成后进入 `tie_vote`。
- 二次投票：候选限制为首轮最高票平票玩家；二次平票不再追加拉票，执行胜负检查后进入下一夜或复盘。
- 放逐与遗言：放逐玩家死亡但局中不公开身份；被放逐者提交遗言后执行胜负检查，终局进入 `review`，否则进入下一夜。
- 可见信息：`vote`、`tie_speech`、`tie_vote`、`exile_last_words` 阶段会生成对应 `legalActions`。

## 改动文件

- `src/rules/index.ts`：接入并实现 `submit_vote`、`submit_tie_speech`、`submit_last_words`。
- `src/rules/visibility.ts`：补齐投票、拉票、二次投票、遗言阶段的合法动作可见信息。
- `src/rules/vote.test.ts`：新增 P9-S06 规则测试。
- `ProjectStatus.md`：更新阶段9状态到 P9-S06 已完成，下一步进入 P9-S07。

## 验收与证据

覆盖验收编号：

- `RULE-003`：投票允许弃票但禁止自投。
- `RULE-004`：平票最多追加一次。
- `RULE-005`：死亡不默认公开身份。
- `RULE-006`：胜负条件按简化人数规则触发。
- `RULE-007`：非法动作不写入事实源。
- `RULE-008`：有效状态改变动作必须携带 `idempotencyKey`。
- `STATE-001`：每个 `gamePhase` 只接受本阶段合法动作。
- `ISO-004`：死亡身份局中不公开。

已运行验证：

- `npm.cmd test`：6 个 test files，30 个 tests，全部通过。
- `npm.cmd run build`：TypeScript 与 Vite build 通过。

Reviewer 结论：

- P9-S06 Reviewer 子代理结论为通过。
- S0/S1：无。
- 曾指出的 S2 测试盲区已补充：非平票阶段提交拉票、非平票玩家拉票、二次投非候选、错误阶段/错误 actor 遗言、空/超长遗言、公开 payload 不含身份字段。
- S3 备注：`submit_last_words` 后仍保留旧 `voteState/speechState` 字段；当前动作门禁依赖 `gamePhase`，不阻塞 P9-S06。后续持久化/重放阶段如发现快照歧义，可再清理过期阶段状态。

## 下一步 P9-S07 交接

下一位 Agent 应先读取：

1. `ProjectStatus.md`
2. `Agent.md`
3. `Skill.md`
4. `docs/phase-6-testing-acceptance-design.md`
5. `docs/phase-8-development-breakdown.md`
6. 本交接文档

P9-S07 范围：

- 实现当前局持久化与刷新恢复。
- 覆盖事件追加、快照保存/加载、事件重放、恢复失败清空入口。
- 保持 `rules` 不依赖 `storage`。
- 保持 `TruthEvent` 为事实源，`GameSnapshot` 为派生缓存。
- 不让 UI 消息流、AI 文本或 Store 状态成为规则事实源。

P9-S07 禁止提前进入：

- AI 真实调用。
- UI 完整聊天室实现。
- 复盘追问。
- 死亡旁观/快进完整体验。
- 推翻阶段1至阶段8锁定规则。

建议验证命令：

- `npm.cmd test`
- `npm.cmd run build`
