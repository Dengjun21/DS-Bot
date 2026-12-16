# 每个员工的记忆库：可选索引模式

> **已被取代（2026-12-09）。** 用户决定不再兼容上游，改为单机知识平面，见 [本地知识平面](2026-12-09-knowledge-plane.md)。本文的「与上游的关系」「三处接触点」「file 模式逐字节一致」作废；为什么需要数据库、为什么不用向量、注入预算等动机仍然成立。

- 日期：2026-12-09
- 相关：[记忆的四种读法](2026-11-09-memory-layers.md)（现有分层与读法）、[消息账本](2026-11-10-message-ledger.md)、聊天索引 `src/host/chat-index.js`（同一个 FTS5 思路）、[团队成员的称呼](2026-12-09-team-term.md)（同一套「界面换词、内部不动」的兼容策略）
- 代码（计划）：`src/host/memory-index.js`、`src/client/settings.js`（一个 SetRow）、`src/host/channel.js`（`set-prefs` 一段）、`test/memory-index.test.js`

## 为什么

用户要把每个 Bot 训练成能在真实世界里干活的员工。这意味着记忆要远超现在的上限——Bot 8,000 字符、群 12,000——到知识库级别（几万到几十万条，含文档与来源）。

现有实现有一个前提：**条目很少**。`memory-search.js` 明说「Entries are few, so this runs in memory」，每次检索把作用域内的条目全部载入并现算 BM25。规模一大，这个前提就不成立了：每次全量读取、每次重算、每次把「常驻」拼进提示词都会变慢，而且文件既是仓库又是工作台，写入与并发都别扭。

同时用户有一条硬要求：**打开新开关时关闭原有记忆模式**。这样上游修 bug、改行为照常跟进，自己的功能也能留着。这不是锦上添花，而是这个 fork 能否长期存活的前提。

## 目标

1. 每个 Bot 一个独立数据库，能承担大规模记忆。
2. 一个设置开关切换记忆引擎：`file`（上游原样）/ `index`（本 fork）。
3. `file` 模式行为与上游逐字节一致，可被测试断言。
4. 可逆：随时切回，一条记忆都不丢。
5. 不做向量检索（用户已明确以后再说），但 schema 留位置。

## 选项

**A. 派生索引。** `MEMORY.md` 仍是唯一真源，DB 只是它的检索索引（像 `chat-index.sqlite` 是 Session 日志的索引）。
改动最小、最安全、切回最干净。但它只解决「检索慢」，不解决「存不下」——上限还是 8,000 字符。

**B. 数据库为真源。** 条目只进 DB，`MEMORY.md` 变成导出物（或由 DB 生成的核心视图）。
能真正扩容，写入、去重、替代关系、来源锚点都变得可查；代价是 index 模式下我们要对写入与整理负责。

**C. 双写。** 两边都写，读时按模式选。
切换最平滑，但两份真源迟早不一致，出问题时最难解释是哪一份错了。

**选 B，并用 A 兜底。** index 模式以 DB 为真源；`MEMORY.md` 由 DB 导出，随时可重建。file 模式一切照旧，DB 不参与。C 否决：两处真源不一致时的调试成本高于它带来的平滑。

## 已定的行为（推荐方案）

### 开关

- 新偏好 `prefs.memoryEngine`：`'index'` 存在，缺省（不落盘）= `'file'`，与上游完全一致。
- 位置：设置 → 高级 → Memory 段的第一个 SetRow，文案 **"Memory engine: Files / Database index (experimental)"**，下面一行说明：切到 index 后，写入与检索由每个员工的数据库负责。
- 切换立即生效，不需要重启。切换前先做一次导出/导入校验；任一步失败保持原模式，不改文件。
- index 模式下这几项自动失效（不是隐藏，是显灰并写明原因）：记忆大小上限、自动召回、自动记忆整理。它们由 DB 自身取代：
  - 上限 → 由注入预算（token）取代，不再限制存储条数；
  - 自动召回 → 由检索本身取代，每一步都检索；
  - 整理 → 由 DB 内部维护（去重、替代、过期）取代，可选再接一次 LLM 判矛盾。

### 存储

每个 Bot 一个文件：`memory/bots/<id>/index.sqlite`（`journal_mode=WAL`）。

| 表 | 内容 |
|---|---|
| `entries` | 一条记忆一行：`id, text, topic, kind(core/topic/knowledge), pinned, until, source, by, added, superseded_by` |
| `entries_fts` | FTS5（`tokenize='trigram'`，`content='entries'`），同一个 chat-index 的做法 |
| `entries_bigram` | FTS5（`tokenize='unicode61'`），存放把中文切成单字+双字的序列，专治两字中文词 |
| `recalls` | `entry_id, time, session`——用过几次，用于「别重复注入」与排序 |
| `sources` | `entry_id, session, seq`——来源锚点（`group "Launch" #88`、`part 2 #1234`），保留现在的可追溯性 |
| `documents` | 知识库（第二阶段）：`id, path, title, chunk, text, added`，同一套 FTS |
| `meta` | `schema_version, built_at, imported_from`（原文件的指纹） |

**替代不删行**：旧条目写 `superseded_by`，检索跳过它，导出时也不导出。这样审计与回滚都成立——现有 `retired.jsonl` 的软归档思路一致。

### 写入

- `bot_remember`、用户面板、整理：都写 DB（一个事务），并同步 FTS。
- 保留原格式的全部字段（`id/added/source/pinned/until`），保证能原样导出回 `MEMORY.md`。
- 去重：`text` 规范化后取其哈希做唯一索引；真正的矛盾留给整理。

### 检索与注入

1. 取查询文本：用户最近一句 + 当前步骤意图（沿用 `recallQueryOf` 的口径）。
2. 查询分三路：≥3 字符走 `entries_fts`（trigram），2 字符走 `entries_bigram`，英文走 `unicode61`。
3. 排序：BM25 + 时间衰减 + `pinned` 加权 + 少用优先 + 同来源惩罚（避免一次注入同一份文档的五个片段）。
4. 取到 token 预算为止（仍是可用窗口的 2%，可配），拼成「记忆」块。
5. 常驻：`kind='core'` 与 `pinned` 的少量条目每轮都注入（默认上限 40 条）。
6. 没命中的话题只列名字，与现在一致；超出预算时写明「还有 N 条」。

### 知识库（第二阶段，同一个库）

用户说的「large database and knowledgebase」包含两类东西：**关于这个员工的记忆**，和**它要读的资料**。两者放同一个库、不同 `kind`，但**不同预算**（默认记忆 2%、知识 4%），因为资料常常比记忆更该按需取。导入来源：一个工作目录（递归）、单个文件、网页正文。导入时切块（~1,200 字符、200 字符重叠），每块一行。

### 迁移与回滚

**file → index（首次开启）**

1. 读 `MEMORY.md`、全部 `[[topic]]`、`retired.jsonl`（标 `retired`）。
2. 在一个事务里写入 DB。
3. 校验：条数一致、`pinned` 数量一致、随机抽 20 条正文逐字节一致。
4. 校验通过后，把原文件复制到 `memory/bots/<id>/archive/<日期>/`，**不删除**。
5. 任一步失败：回滚事务，保持 file 模式，原文件未动。

**index → file（切回）**

1. 先备份 DB（`index.sqlite.bak-<时间>`）。
2. 导出 `MEMORY.md`：`pinned` + `kind='core'` + 最近未过期，按大小上限截断，其余按主题回写 `[[topic]]`。
3. 写完后自检：能重新导入且条数相等。

### 容量与性能目标

- 目标规模：单 Bot 10 万条记忆 / 200 MB 文本，检索 P95 < 50 ms（本地 NVMe）。
- 写入：每回合合并成一次事务；`synchronous=NORMAL`；每天一次 `PRAGMA optimize`。
- 索引体积约为正文的 1.2–2 倍；中文 bigram 表是主要增量，用 `detail=none` 压。
- 重建：删掉文件即可重建（从导出文件 + 后续 journal），与 chat-index「删除只损失重建时间」的策略一致。

### 与上游的关系（这条最重要）

- **新文件**：`src/host/memory-index.js`、`test/memory-index.test.js`，客户端设置可放 `src/client/settings.js` 的一行。
- **旧文件只加三处**：
  1. `channel.js` 的 `set-prefs` 里一段（校验 `memoryEngine`）；
  2. 注入函数的开头一个分支（index 走新模块，否则原样返回）；
  3. `bot_recall` 一个分支（查 DB 或查文件）。
- **file 模式零差异**：所有新函数立刻返回；用一个测试固定提示词快照，断言 file 模式下注入文本逐字节不变。
- 上游对 `memory.js` 的 bug 修复照常生效（file 模式走的就是原代码）。index 模式的实现独立，冲突面 ≤ 3 处。
- 代价要写明：在 index 模式下，上游对记忆行为的改动**不会**自动生效，需要有人把修复搬过去。这是换取「自己的功能不被上游覆盖」必须付的钱。

## 不做什么

- 向量 / 嵌入：用户明确「future later, not now」。schema 留 `vector BLOB NULL` 列，将来加而不迁移。
- 跨 Bot 的共享库或全局检索：沿用现有隐私规则（公开 Bot 的记忆可被 `bot_recall` 读，隐私 Bot 不行）。
- 云端同步、git 版本化知识库。
- 一个团队大库替代每 Bot 一库：删除边界和隐私边界都会糊掉。
- 改动 `bot_remember` 的工具签名（field 与 id 保持），否则模型提示词与上游测试都会跟着改。

## 已知限制

- trigram 匹配不了两字中文词，靠 bigram 表兜底，索引体积换回的检索质量，不是免费的。
- 没有向量，仍不懂同义词；用户之前已接受这一点。
- index 模式下，上游对记忆的修复需要人工搬运（写在上面「与上游的关系」里）。
- 手机端能做的仍是只读，不因为换成 DB 就改变。
- 第一次导入大文件可能超过一轮的长度，需要后台任务，期间显示进度。

## 分阶段

1. **骨架**：`memoryEngine` 开关、每 Bot DB、导入/导出、file 模式零差异的断言测试。**先只做这个，可交付、可回退。**
2. **检索**：FTS + bigram + 排序 + 预算注入，替换常驻与自动召回。
3. **写入**：`bot_remember`、面板、整理写 DB，`retired.jsonl` 语义对齐。
4. **知识库**：目录/文件/网页导入与切块，独立预算。
5. **规模与调参**：10 万条压测、`optimize`、体积与延迟报告。

## 需要用户决定的三件事

1. **规模目标**：单 Bot 是「几万条」还是「百万条」？后者要改切块与存储策略（分表或分库）。
2. **开关粒度**：全局一个，还是每个 Bot 各自一个（训练一个人的时候更灵活，但状态更多）。
3. **知识库现在做吗**：第一阶段只做记忆库，还是连文档导入一起做。

## 变更

- 2026-12-09：初版。方案 B（DB 为真源）+ 模式开关 + 三处接触点的兼容策略。
