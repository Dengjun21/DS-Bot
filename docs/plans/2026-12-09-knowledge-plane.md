# 本地知识平面：实现与下一步

> **Direction update:** The owner now prefers an opt-in plugin and compatibility
> where practical. Existing personal memory and About/instructions should remain;
> the proposed replacement and migration of `MEMORY.md` below are superseded.
> Human approval applies to publishing shared knowledge; tool-level draft-only
> access is not an OS sandbox. Bots can browse and page through their synced,
> currently claimed documents; they are prompted to search for relevant task
> guidance but retrieved text is not promoted to system instructions. Temporary
> knowledge grants and deterministic task-start retrieval remain future work.
> For the current prototype and its limitations, see
> `ds-bot/src/host/knowledge/README.md`.
>
> The owner ran the EmbeddingGemma 2 smoke test on their own machine: 768
> dimensions, 80,063 ms load, 127 ms for one query, and the expected passage
> ranked first. Hardware, memory consumption and whether loading included a
> download were not recorded; this is not a full retrieval benchmark.

- 日期：2026-12-09
- 相关：[每个员工的记忆库](2026-12-09-memory-index.md)（前一份设计，方向已被本文取代）、[记忆的四种读法](2026-11-09-memory-layers.md)、聊天索引 `src/host/chat-index.js`
- 代码：`src/host/knowledge/`（`store.js`、`search.js`、`text.js`、`api.js`、`server.js`），测试 `test/knowledge.test.js`（19 项）

## 决定

1. **不再以兼容上游为前提。** 用户明确「time say goodbye from original」。此前「旧文件只加三处接触点、file 模式逐字节不变」的约束作废，换成：新子系统自成一体，DS Bot 通过一个明确的缝接进去。
2. **知识平面是单机的。** 没有服务端、没有多机同步。前一份设计里的 manifest / delta / tombstone / cursor / checksum / `acl_epoch` 全部不做——一台机器上「中心」和「本地副本」是同一块盘，那套机制只会带来分布式故障，不带来分布式收益。保留 `version`、软删除与来源字段，将来要同步不必迁移数据。
3. **API 先行。** HTTP/JSON 从第一版就存在，路由是纯函数（`handleRequest`），不开 socket。今天它是本地进程间调用；将来换成远端平面或包成 MCP 工具，协议不变。

## 已建成

| 部分 | 内容 |
|---|---|
| 中央库 | `knowledge/store.sqlite`：卡片（内容寻址，同内容同 id）、切块、认领、草稿 |
| Bot 副本 | `knowledge/bots/<id>/index.sqlite`：只含认领闭包的切块，按需重建 |
| 检索 | trigram（≥3 字/英文）+ bigram（≤2 字中文）+ LIKE 兜底；字符预算装填，最多每卡两片，超出写明「+N」 |
| 写入 | 人的接口直接写卡片；**Bot 只能写草稿**，人批准后变卡片 |
| API | `/v1` 十六个路由，bearer token，`/v1/openapi.json` 自描述 |

## 为什么这样切

**为什么完整重建而不是增量同步。** 副本小（单 Bot 几万到几十万片），重建的代价是可测的，而增量应用的漂移是不可测的。一次 `POST /bots/:bot/sync` 之后，副本一定等于认领的结果——这是可以断言的性质，也是测试里断言的。

**为什么两个索引。** FTS5 的 trigram 要三个字符才匹配，两字中文词——最常见的那种——什么都匹配不到。这正是 `memory-search.js` 宁可自己做 BM25 也不用 FTS5 的原因。这里把代价前移到写入：中文按单字+双字入库，`unicode61` 索引，两字查询变成 token 的 AND。英文不入双字形式，不额外占空间。

**为什么 Bot 只能写草稿。** 用户最初的抱怨就是「bot 自己往记忆里写，混进乱七八糟的东西」。把 Bot 的写入路径收窄成草稿队列，问题是结构性地解决的，而不是靠一个开关。

## 下一步（按顺序）

1. **记忆缝。** `prefs.memoryEngine: file | knowledge`。选 `knowledge` 时，DS Bot 停止注入自己的 `MEMORY.md`，改为每步用 `botSearch` 取一块；不选则一切照旧。这是 DS Bot 侧唯一需要改的地方。
2. **迁移。** 首次开启时把 `MEMORY.md`、各 `[[topic]]`、`retired.jsonl` 导入为卡片（`kind='memory'`），原文件归档不动；做一次条数与抽样正文的校验。
3. **设置界面。** 一个开关、一个「同步」按钮、一个「待批准草稿 N」的入口。复盘用现成的卡片样式，不新造一套治理界面。
4. **MCP 包装。** 路由表到工具的一一映射；OpenAPI 文档就是输入。
5. **向量。** 已完成管线，未设默认（`onnx-community/embeddinggemma-2-ONNX` 为注册的默认候选，但因单次查询成本未测而默认关闭）：`vector BLOB` 列（schema v2，就地迁移）、`embedPending` 分批作业、lexical 与 semantic 用 RRF 融合、`/v1/embed` 与 `/v1/embed/pending`。模型按需加载，**权重在用户机器上由依赖自行下载**，不进仓库。默认仍是 lexical：EmbeddingGemma 300M 单次查询 110–450 ms（厂商 CPU 实测），比一轮对话其余部分还贵，所以按 Bot 开启而不是全局默认。

## 实测（本机，2026-12-09）

| 规模 | 切块 | 写入 | 全量同步 | 检索 P50 / P95 / 最慢 | 中央库 | Bot 副本 |
|---|---|---|---|---|---|---|
| 1 万卡片（约 200 字/卡） | 1 万 | 7.0 s | 1.5 s | 0 / 5 / 7 ms | 36 MB | 18.5 MB |
| 5 万卡片 | 2 万（命中 2 万卡片守卫） | 36 s | 3.2 s | 0 / 9 / 14 ms | 181 MB | 37 MB |

结论：检索不是瓶颈，写入与同步才是。5 万卡片时守卫生效，`syncBot` 返回 `truncated: true`，不会静默少给。

**这次实测发现的缺陷：** 空 scope 的认领原本在 500 张卡片处静默截断——1 万张卡片只同步了 500 张，副本 0 MB，而没有任何地方报错。这正是「知识库看起来有一半」的那种故障。现在默认守卫是 2 万卡片，认领自己的 `limit` 可以提到 20 万，且命中守卫时一定返回 `truncated`。回归测试固定了 600 张卡片必须全部同步。

## 已知限制

- `node:sqlite` 在 Node 22 上是实验特性，会打印一次警告；与 `chat-index.js` 同一模块，未新增依赖风险。
- 全量重建是 O(卡片数)：1 万卡片 1.5 s，5 万卡片 3.2 s（守卫内 2 万）。百万级需要改成按认领增量并加 `PRAGMA optimize`。
- 写入每卡一个事务（约 0.7 ms/卡）。批量导入应改成一次事务，否则一万卡要 7 秒。

### 向量实测（768 维）

| 切块 | 中央库 | Bot 副本 | 混合检索 P50 |
|---|---|---|---|
| 1 万 | 50 MB | 42 MB | 39 ms |
| 2 万 | 100 MB | 84 MB | 84 ms |

向量约让副本翻倍（每片约 3 KB）。扫描是线性的：把副本常驻为一个扁平矩阵、只在行数变化时重建，同一查询从 **135 ms 降到 39 ms**（1 万片）。**嵌入本身没测**——构建沙箱访问不到 Hugging Face，只有厂商给出的 CPU 数字。

### EmbeddingGemma 2 的三个要点

1. **它确实存在**（740M 多模态，768 维，8K 上下文，Apache-2.0）。此前本文判断它不存在，是错的——该模型晚于构建时所用知识。文本库只需要 271M 的文本主干，`onnx` loader 会丢掉 `vision_config` / `audio_config`。
2. **`Synaptics/Google-EmbeddingGemma-2` 不可用于 Node**：它是 Synaptics Astra SL2610 NPU 的 `.vmfb` 图（int8 2.3 GB / q4 1.1 GB），不是通用权重。
3. **默认走模型卡上的那一行**：`pipeline('feature-extraction', 'onnx-community/embeddinggemma-2-ONNX')` 会加载全部编码器（740M）；`:text-only` 才换成 `AutoModel` 丢掉视觉与音频塔（271M）。默认选前者，因为它就是文档里验证过的路径。`npm run embed:check` 负责在用户机器上验证：维度、耗时、以及一个不含任何相同词的问题能否命中正确段落。
4. **前缀与 MRL 都要用上**：查询要 `task: search result | query: …`，文档要 `title: … | text: …`；768 维可截到 256 维再归一化，存储降到三分之一而文本质量几乎不变。
- 单写者。WAL 允许读并发，写操作串行；桌面单用户场景足够。
- 没有任何权限撤销传播——单机单用户，认领就是权限本身。多用户时需要重新设计这一层，本文不承诺。

## 变更

- 2026-12-09：初版，随 `src/host/knowledge/` 落地。取代 `2026-12-09-memory-index.md` 的兼容性前提（该文的上游同步策略作废，其余动机仍成立）。
