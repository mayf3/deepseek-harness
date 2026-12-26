# Agent Note: 在 Harness 中保留完整的工作流执行证据

Status: proposed

[English](2026-12-26-workflow-trace-capture.md) | 中文

## 问题

一次失败的模型请求可能改变同一步骤中重试所用的上下文。两个工具可能按相反顺序完成。重启后的会话可能包含修复器合成的结果，原调用对外部的影响却依然未知。排查工作流需要逐一核对每个参与会话的实际尝试、输入、输出和缺口。

[会话日志](../../implemented/architecture/2026-06-11-event-sourced-sessions.md)是对话状态的真源。[关系查询](../../implemented/feature/2026-07-13-session-query-tracing.md)沿已记录的关联查找。两者都无法观测每次执行。[遥测协调器](../../../../packages/session/session-telemetry/src/coordinator.ts)针对每个轮次中的每个步骤只投影首个流片段。交接游标无法证明接收方已持久保存记录。

## 提案

`DSH_WORKFLOW_TRACE_CAPTURE_V1` 是 `AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1` 在 `a34dc67dc4bf2ca732c2a1b00929c598e038f25b` 提出的 Harness 来源设计。四项实施提案均需独立审批。`AGENT_CORE_WORKFLOW_TRACE_IMPLEMENTATION_V1` 负责协调、全局验证和交付。`SVC_WORKFLOW_TRACE_SOURCE_V1` 负责工作流事实与业务效果。`AUTH_WORKFLOW_TRACE_ACCESS_V1` 负责调用者授权。本文不授予实现、启用、导出或数据访问权。

拟由 Cordis Service Definition 声明准入、持久追加、对象存储与快照操作。本地 Service Provider 保管独立的只追加证据日志与不可变对象。由实际操作会话、提供方、工具和工作进程的 Consumer 强制执行检查。采集独立于远程读取器、可选遥测、模型上下文和业务决策。无需在会话中重复追加仅用于追踪的事件。

### 隔离来源实现

[私有 CLI](../../../../apps/cli/private/workflow-trace/cli.mjs) 为每个活动会话装配固定的 Cordis 插件。[来源进程](../../../../scripts/workflow-trace/owner.mjs) 校验 Core 投递和入队前的原生消息绑定，固定两个新建的独立 `main` 代次，独占推理网关凭证，并在每次刷盘后将未压缩、未合并的 JSONL 与原生前缀逐字节比对。Broker 只接纳 `workflow_execute.transition`，参数须与本次投递授权严格一致。原生模型适配器将最终请求交给单次发送的 TLS 传输。模型采用关闭思考的 `deepseek-official`，一次满足条件的服务端失败可以触发新的原生重试。响应须通过有界内容检查，才能交给适配器。

每个工作进程默认只接受一次提示。安装方可以为第一个[工作进程](../../../../scripts/workflow-trace/worker.mjs)选择 `WEC1-004`。首轮以文本完成，禁止调用工具。工作进程保留原会话，来源进程核对已刷盘的前缀后，才接受相同 Visit、Agent 和流转的第二个签名提示。新提示必须指明下一次 WEC 尝试和新轮次。是否续办由 Core 判定。原会话保留两份提示回执、各次模型历史与下一轮实际看到的首轮回复。封印时必须核对两次交接。缺少准入、前缀变化、工具提前执行或工作进程丢失均阻断完成。

来源进程为每次 Broker 交接和每份候选快照只读取一次签发时间。签名区间从这一时刻开始，到安装许可过期或签发后 60,000 毫秒为止，取较早者，不含截止时刻。分两次取时可能多出一毫秒，导致 Core 拒绝刚签发的交接。[配对测试](../../../../scripts/workflow-trace/protected.test.mjs)让时钟每读一次便前进一步，用 Core 校验器验证精确边界。

来源进程只接纳一个根修订、预置的客户端策略和唯一的私有继承通道。仅当两个工作进程均已退出且独立检查点匹配时，才能签发 FINAL 快照。冲突、进程丢失、未支持的分支、不完整输入及未证实的效果均阻断封印。失败代次保留私有记录，不允许重新打开原目录。在线迁移、重置、恢复、不受信代码、委派、辅助模型、导出副本和混合私有输入均未开放受保护准入。这些路径仍需单独设计和验证。源码树不得保存提供方凭证、签名私钥或会话原件。

[配对检查](../../../../scripts/workflow-trace/protected.test.mjs) 使用脚本化的本地 TLS 对端及受检的 Broker 回调，验证当前路径的原生执行和字节保真。实时推理、业务权限、操作系统隔离和四个服务的独立联验均需另行出证。

#### 隔离路径原件字典

每条流对应一个新建的 `agentId`、`sessionId=main` 和 `trajectoryEpoch`。准入前，来源进程为每个 Agent 分配一代工作进程（`processGeneration="1"`）和唯一的 `workerId`。来源进程将继承通道中报到的父子进程号与实际启动结果核对。只有这两个工作进程确已退出才能完成清点。安装方仅在排空后、首次签名操作前可以调取一次清点结果。该能力须经审计，在首次使用或收到任何来源请求时失效，请求失败也不例外。

写者任期及来源序号从一开始。每个事件有一个同阶段的 `CONTROLLED` 对象，版本为 `1`。小写 SHA-256 摘要覆盖原始字节，包含实际换行符。账本以不带填充的 base64url 编码保存分片，每片最多 256 KiB。超过 960 KiB 事件预算的记录在传输时使用 `data=null`。读取包含引用的页面后，才能在 `["object",objectId,"1"]` 分区获取签名分片页。封印前须读完所有分片。清点结果分别为内联账本成员计算 `ledgerDigest`，为传输成员计算 `censusDigest`。后者用于核对 `membersDigest`。原生 `seq` 是从零开始的 JSONL 事件位置，操作事件取关联的最近一次刷盘位置。首行写入前，尚未产生的坐标可以为空。

| 事件 | 对象字节 |
|---|---|
| SESSION OPEN / EVENT | 含 LF 的原始头行或单条未合并事件行。按流顺序拼接可以还原未压缩原件。 |
| SESSION FLUSH / CLOSE | 前缀摘要、行数及输入消息 ID 的 JCS。工作进程退出后记录进程分配、父子进程号、实际退出状态和最终文本摘要的 JCS。 |
| TRANSFER RECEIVE / SEND | Core 投递载体 `{agentId,params,transition}` 或 Broker 载体 `{agentId,turnExecutionId,callId,params}` 的 JCS。摘要必须与签名的 `inputDigest` 一致。两次调用各有独立预留。 |
| TRANSFER SETTLE | 相同交接对应的 RPC 响应的 JCS。首项投递在最终文本产生后结算。 |
| MODEL PREPARE / SEND | 路由、模型与步骤的 JCS，随后是原生适配器最终发出的 UTF-8 POST 请求体。每次尝试分配新的调用 ID。 |
| MODEL RECEIVE / CHUNK / SETTLE | 状态与许可响应头的 JCS，随后按字节偏移记录每片未经改写的应用层响应，再记录流处置的 JCS。每次调用的偏移重新从零开始。 |
| TOOL ARGUMENTS / POLICY / ENTER | 解析前按 SSE 增量拼合的模型参数字符串的 UTF-8 字节、调用判定的 JCS 及实际生效参数的 JCS。 |
| TOOL INPUT / OUTPUT | 父进程 RPC 的无凭证应用请求与回复原件。它们与对应交接阶段的内容相同，标识的是工具调用。 |
| TOOL RETURN / PRESENT / SETTLE | 工具体原始返回值的 JSON、呈现给模型的结果消息的 JSON 以及最终消息 ID 与调用 ID 的 JCS。下一次 POST 证明模型实际接收的内容。 |

[来源日志](../../../../scripts/workflow-trace/evidence.mjs) 保存独立的传输摘要和会话前缀回执。[私有读取器](../../../../scripts/workflow-trace/reader.mjs) 为同一份候选绑定唯一向量。对端回执和全局闭包由 Core 复核。来源不能将本地封印视作端到端签收。

首条保管记录固定执行检查点。后续记录在放行前保存完整的已签 `SEAL` 和对应清单。单根、单任期部署中，每个分区的 `previousSealDigest` 首次均为 null，后续快照引用最近一次已签封印的 WTI/1 摘要。来源进程在每次请求时对照冻结清册核验封印链。并发快照中一份签出后，前驱过时的候选必须更换屏障重新打开。经授权重取完全相同的证明只返回已存封印，链头保持不变。保管记录缺失或冲突即停止放行。

### 源码基线

对比 `514ab7b002`，`fork/master` 的 `0a9bc91e9465e3d31944bb13771530d02b5cd89e` 中，[agent loop（智能体循环）](../../../../packages/core/agent-loop/src/agent.ts)在每次尝试推导消息前执行 `agent/pre-request`，并发出 `agent/cancel-requested`。[上下文压力触发的压缩](../../../../packages/compaction/compaction-basic/src/index.ts)可在请求前执行。[工具注册表](../../../../packages/core/tools/src/index.ts)还强制执行[可信原生工具策略](../../implemented/feature/2026-10-28-trusted-native-tool-policy.md)。单凭取消请求无法判定调用结局。

该分支[识别](../../../../packages/core/session/src/types.ts)外部插件的 `web/openai-codex-search-llm-request`。[持久化协调器](../../../../packages/session/session-persistence/src/coordinator.ts)加载时容许该诊断事件。仅凭此事件无法证明提供方响应或重试历史。上述观察限于源码。各部署必须证明自己的构建、插件集合和配置。

### CTR-DSH-001 · 身份与准入

采用 `wireProfile=WTI/1`。通过私有运行时载体绑定 `tenantId, environmentId, workflowInstanceId, rootRevision` 与已鉴别的生产者。UUID 采用小写规范字符串，其他原生 ID 原样保留。修订号为无前导零的十进制正整数字符串。每次 WTI 交接使用已签名的 `HANDOFF` 记录，包含 `rootSet,parentEventIds[],senderKey,launchId,operationId,invocationId,attemptOrdinal,producerEpoch,schemaVersion`。每次物理交接都分配新的 `launchId` 和独立的 `invocationId`，重试保留逻辑 `operationId`。`producerEpoch` 取发送流的写者任期，`attemptOrdinal` 从一开始递增，两者都使用无前导零的十进制正整数字符串。仅创建前的工作可以尚未绑定实例。通过该次启动的创建回执追加绑定。共享工作须保留全部可证的根。

每条边使用 `[fromRoot,fromKey,toRoot,toKey,kind,launchId,invocationId,edgeOrdinal]`，两端各含完整根元组和 `eventKey`。发端按 `(fromRoot,fromKey,kind)` 持久分配从零连续递增的 `edgeOrdinal`，使用无前导零的十进制字符串。发送前预留序号，接收端原样核对。目标键出现后再绑定完整边。即使两端相同也分别保留每条边。仅确证无 WTI 交接时将两个交接标识均置为 JSON `null`。证据不足时记缺口，禁止在查询时补造键。

受保护工作准入前，按部署清册核验已加载组合的必需路径、生产者、分区、策略和版本。将 Core 签发的交接信息与当前进程、写者任期、主体、会话和不可变输入核对。禁止从模型参数或文本获取授权。拒绝不匹配和陈旧任期。重新加载时须持久登记交接，在新写者准入前隔离旧写者。

### CTR-DSH-002 · 执行与持久化

1. 在释放输入或允许产生效果前，为每个入口、分支和物理尝试预留并记录相应义务与容量。每阶段先提交允许保留的输入字节再引用。接收方先提交收件记录和原生标识再确认。相同证据重复投递按幂等处理。标识复用且内容冲突时隔离。
2. 支持事务时，将操作与证据一并持久保存。其他情况先持久记录意图，再记录实际结果及对端独立回执。分别跟踪观测、持久提交和索引进度。崩溃后保留持久的未结预留。仅从原权威记录核对。禁止为追踪而重放产生效果的操作。
3. 保留同步会话追加语义。[异步缓写](../../../../packages/session/session-persistence/src/write-behind.ts)和故障受控的 `session/event` 观察器无法保证准入。受保护的消费者先等待证据持久提交及相应的原生日志刷盘，再发布依赖它们的工作。流式数据使用有界持久缓冲。存储端不可用时须在消费前施加背压。远端 Trace 不得成为拖延准入的依赖。
4. 缺少策略、容量、保留条件或写者隔离时，阻止新的受保护工作。在上游记录拒绝。记录失败时使受影响区间的证明失效。无法约束的 shell、网络、工作进程、提供方或人工路径均标记 `UNFENCED_ROUTE`。禁止静默降级。运维方可以隔离路径或另设 `BEST_EFFORT` 运行域。

### CTR-DSH-003 · 会话与委托

登记创建、恢复、重置、交接和归档，保存 `agentId, sessionId, trajectoryEpoch`、逻辑会话、工作区、不可变会话头与前代。从创建到截点列举所有代次，包括 main 历史段、构造时的种子事件和未广播的后缀。迁移存储前先绑定重置两侧。保留原生序号、时间及单位、来源引用和 `surfaceOp`。解码[合并记录](../../../../packages/core/session/src/chunk-rows.ts)和实际 [JSONL 编码](../../../../packages/session/session-persistence-jsonl/src/index.ts)中的完整 Zstandard 帧，或使用匹配的 SQLite schema。记录源版本、帧或行及逻辑偏移。未知格式和残尾不能证明区间完整。按登记范围核对解码成员与刷盘回执。仅按不可变身份和字节去重。单独标记本次执行之外的历史上下文，不扩展到同一智能体的无关会话。

将受信入口和派发来源精确关联到 `agent/inbox/spliced.data.inserted[].id` 和 `user/message.data.id`，再关联到领取输入的轮次、步骤、助手消息及交付。区分排队、丢弃、混合、中断和未开始的输入。保留全部输入边，同一消息只计一次。归属未获证明时保持未解析。每次编辑、裁剪或压缩都同时保留原件和替代内容。[恢复时补写的结束事件](../../../../packages/core/session/src/repair.ts)标记 `SYNTHETIC`，不得据此判定物理尝试的结局。

创建子任务前记录委托。将父调用关联到[子会话元数据](../../../../packages/subagent/subagent/src/child-agent.ts)、子代次、[激活运行 ID](../../../../packages/subagent/subagent/src/lifecycle.ts)、提供方、续作、报告和最终处置。启动失败也要采集。分叉时引用准确的父版本和继承范围，不重复计费，不扩大读取权。后台回调和嵌套工作进程保留各自义务。只暴露最终报告的外部子任务标为 `UNINSTRUMENTED_PARTICIPANT`。

### CTR-DSH-004 · 模型请求

每次尝试在**请求前处理完成后**采集最终有序请求，包括允许保存的指令、消息版本、附件、工具及其 schema、解析后的设置、路由、缓存输入和截断决策。独立保留原始历史和每次变换。分别记录[适配器派发](../../../../packages/llm/llm/src/index.ts)和中间件直接响应。提供方适配器须在转换前记录每次实际应用层请求、可见响应片段及终止情况，再记录规范化流及组装后的消息和来源位置。保留字节偏移、返回 ID、已知用量、错误类别与时间。

出站须在最终序列化后、**每次**实际发送前采集获准的应用层字节，包括 SDK 内部重试。入站须在解析前采集字节和流片段。[pi-ai 适配器](../../../../packages/llm/llm-pi-ai/src/stream.ts)在 `toolcall_end` 调用 `JSON.stringify(event.toolCall.arguments)`。重新序列化的结果标记为 `DERIVED`，无法证明原始空白、转义或数字写法。适配器无法观测必要的 SDK 原始片段或内部发送时，禁止签发已核验的 `FULL` 结论。

同一步骤内也要用不同的尝试序号及 `retryOf`。区分[退避计划和实际重试](../../../../packages/llm/llm-retry/src/index.ts)、提供方内部发送、未完成的流、抛出的错误、规范化失败、取消和迟到结果。纳入摘要、搜索及其他辅助模型调用。无法观测的重试或缺失的必要输入须明示缺口。

### CTR-DSH-005 · 工具执行

每个阶段引用所属调用、父调用、序号、输入、结果或异常、变换版本和来源事件。区分字节缺失、空内容、null、无返回和已证跳过的阶段。

| 阶段 | 必需证据 |
|---|---|
| 生成与策略 | 原始名称和参数片段、组装字节、解析错误、默认值、修改、审批及实际生效的守卫，包括在策略监听器前发生的拒绝 |
| 派发 | 执行体实际入参、实现版本、进入和完成顺序、嵌套代码派发与物理重试。[计划顺序](../../../../packages/core/agent-loop/src/tool-calls.ts)包含派发前已取消的调用 |
| 输入输出 | 允许保存的文件版本、stdin、媒体，以及在[收集](../../../../packages/subprocess/subprocess-local/src/spawn.ts)、[终端渲染](../../../../packages/terminal/terminal-bash/src/session.ts)、spill 和裁剪前分开的 stdout 与 stderr 字节。退出、信号、超时和迟到完成各自独立 |
| 结果 | 执行体返回或抛错、策略修改、格式化、[spill](../../implemented/architecture/2026-07-08-tool-output-spill-files.md)、预览、最终交付与下一次实际模型输入的关联，或明确的未交付事实 |

每个允许的流片段在释放前持久保存，按流独立记录偏移、长度、摘要及结束条件。跨流仅保留可观测的交错顺序。字节无法恢复则标记 `OUTPUT_LOST` 并保留未结义务。Broker 交接与 Core 确认使用同一启动标识。各来源分别记录下游尝试、响应丢失、回查与合成返回。所有工具传输均在最终序列化后、每次实际发送前持久保存获准的请求字节，含 HTTP 认证后重试。响应字节在解析前持久保存。保留状态和对端标识。SDK 原始片段缺失或重试不可见时，禁止签发已核验的 `FULL` 结论。传输超时不能证明没有产生效果。远端内部工作不可见时，结论限于可观测接口。

### CTR-DSH-006 · 快照协议

来源提供受信内部操作 `openInstanceSnapshot`、`readPartition` 和 `seal`，绑定同一根修订、`barrierId`、清册版本、截点和有期限的读取令牌。独立于索引枚举正反向义务。每个分区只覆盖来源声明的一条流和一个写者任期。采用 `eventKey=[sourceId,streamId,writerEpoch,sourceSeq,itemOrdinal]`，其中 `sourceId=harness`。任期和来源序号从一开始，项序号从零开始。整数使用无前导零的十进制字符串，原生序号另存。

元数据使用 JCS 与小写十六进制 SHA-256。`eventDigest=sha256(JCS(event))` 不包含自身摘要和签名。每个分区按来源序号、项序号的数值排序。计算 `membersDigest=sha256(JCS([[eventKey,eventDigest],...]))`。包含 `firstSeq,lastSeq,count,membersDigest,previousSealDigest`。空分区使用 `"1","0","0"` 及空数组的摘要。按成员数计数，包含展开后的各项。首个封印的前序摘要为 null。新任期引用上一任期已验证的末封。最终封印的签名覆盖分区字段、带版本的清册、屏障、截点、范围、签名密钥标识、用途、`localProofDigest` 和 `barrierVectorDigest`。本地候选签名与最终签名不得混用。独立检查点存储保留最新接受的摘要，索引丢失后仍拒绝回滚与分叉。验证有序身份、连续位置、明示省略、前序封印及跨来源父节点。同键异值不能通过验证。

将独立登记的执行路径和交接义务与来源账本和对端回执逐项核对。每项应有确切结局、由准入控制证明未执行的记录、`LIVE` 的权威在途证据或未结缺口。清册缺失时无法确定应有总数。仅凭联合标识匹配。数量相等、复用的工具调用 ID、接近的时间或空列表都不能证明覆盖。

签发 `FINAL` 前，先关闭本修订的新入口，再等待已预留工作及新登记的后代全部结清，最后隔离写者并封印。每个冻结前缀都必须覆盖关闭、每项预留及其结局。关闭后仅结算既有预留及其获准后继。独立重放读取及新拒绝另行记录，不并入已关闭的执行。最终封印须签署该前缀。持续活动的共享会话可以越过该根截点继续运行。重新开启时创建新修订，令被替代的证明失效。`LIVE` 仅提供可证的前缀和在途位置。Harness 单方不能证明整个工作流完整。

首次 `openInstanceSnapshot` 的同步输入只需要协调者签发的屏障种子和已知上游预留。打开时返回已签名本地候选证明和清单。后续读取绑定同一 `sourceSnapshotId`。证明须绑定完整根归属、来源身份、快照、屏障、清册、本地前缀、义务、策略、授权范围、模式与有效期。`localProofDigest` 对已签名的整份候选证明作 JCS 编码并计算 SHA-256，不含最终跨来源签章。

计算 `barrierVectorDigest=sha256(JCS(vector))`，其中 `vector=["WTI/1",barrierId,roots,candidates]`。`roots` 的元组为 `[tenantId,environmentId,workflowInstanceId,rootRevision]`，`candidates` 的元组为 `[sourceId,sourceSnapshotId,localProofDigest]`。两份列表分别去除完全相同的元组，按各元组的 JCS UTF-8 字节字典升序排列。核验快照身份和确切来源集合。证明冲突、缺少必需来源或根、同一 `barrierId` 更换向量时拒绝签发。核验候选集合和跨来源义务后签发 `seal`，无需等待其他来源的最终签章。协调者核验全部必需来源在同一向量上的最终签章。

冻结分区按上页末键之后的位置翻页。不透明游标绑定内部能力、截点、版本和摘要。同一位置重传相同成员。缺口和终点证明分别报告。归档缺失、令牌过期、载荷不全或页面为空都不能证明到达末尾。禁止跨截点续读。

### CTR-DSH-007 · 保管与生命周期

在来源采集前排除凭据、私有推理和不可导出状态。范围内必需但禁存的内容须明确标记为不可用。每个获准对象保留不透明 ID、来源版本、分级、阶段、编码、字节数、分片表、到期时间和原始字节的 SHA-256。派生版本另算摘要。每代由来源保管，分别控制存储权限。逐对象、逐页、续期、恢复及导出时校验来源许可与当前授权的交集。Core 管理 `authEpoch`。快照身份在首跳向 Core 放行时绑定已解析的本地 `sourceSnapshotId`，在独立放行给受管读取器的第二跳才要求全局 `snapshotId`。仅接受绑定已鉴别进程、主体、用途、范围、获准对象、任期及快照的短期内部能力。逐根、逐智能体、逐会话代次、逐范围、逐字段类别、逐对象版本及接收方取授权交集。每次实际披露均由 Core 签发单次 `releaseId`，重试及缓存展示亦然。在 Core 检查释放许可前，按稳定顺序取得可撤销的来源屏障，持有到首次不可撤回地交给受管接收方。此前发生断线、撤权或屏障丢失时停止发送，丢弃未交付缓冲。重试须重新授权。仅在发送前检查一次不能授权稍后的实际发送。授权不可验证、策略陈旧、审计不可用或运行域不匹配时拒绝。禁止向未授权读取方或日志泄露受限标识、计数、摘要和内容。调用者 JWT 或对象 ID 均不能直接授权读取 Harness。

保留私有会话更严格的规则。继承和混合内容沿用所有限制。撤权后停止披露，缓存视图同样适用。过期、擦除和恢复要保留获准的墓碑记录，禁止复活已删除内容。验证替代副本并记录连续性后才可归档。没有独立覆盖证明的旧记录仍标记 `LEGACY_UNSEALED`。整体结论受最弱区间限制。

### CTR-DSH-008 · 受保护运行时的前置条件

Harness 维护者须针对确切构建批准保护配置、阻断语义、采集策略与隔离的证据保管方。Core 单独批准启动器、运行时关联与回执检查。双方批准均绑定已测试的协议修订和允许路径，不授予生产或私有历史访问权。普通配置的行为保持不变。

| 负责方 | 受保护路径 |
|---|---|
| 启动器 | 在解释配置、环境或叠加补丁前核验已安装的 CLI、插件与配置摘要。即使移除 HMR 条目，[配置启动逻辑](../../../../apps/cli/src/profile-boot.ts)仍可能安装补丁监听器。本配置须使用不可变输入，禁止热重载、额外模块、补丁、工具与路径。准入前再次核验实际组合。 |
| 宿主 | 通过[宿主准备阶段](../../../../packages/boot/app-boot/src/index.ts)在激活插件前安装必需的采集服务。禁止配置启动时自动运行的智能体。就绪后核实写者任期、原生策略确认、确切提供方及消费者注册。释放资源或发现偏差时先关闭准入，再排空工作并使未结能力失效。 |
| 运行环境 | 进程中仅允许运行已审代码。在插件运行时之外限制网络目标、可执行路径、文件写入与继承的描述符。工作区和模型工具均不可接触证据日志、签名密钥及私有控制通道。进程能加载任意代码时，进程内白名单不足以证明保护有效。 |

创建会话前，将私有预留绑定到已鉴别的进程代次、RPC 身份、目标、输入字节和已分配的轮次执行 ID。准备和提示两个入口都可能解析会话，须在解析前分别核验。在 `followup` 前匹配新建的原生消息。保持现有提示和消息来源格式不变。[智能体驱动器](../../../../packages/core/agent-loop/src/agent.ts)可以在插入后立即唤醒。调用前先预留，覆盖所有[收件箱变更](../../../../packages/core/agent/src/inbox.ts)，包括引导、注入、领取和取消。插件内部也要拒绝未绑定的写入。

[会话刷盘](../../../../packages/core/session/src/index.ts)成功只表示有监听器参与。须在 `PersistenceCoordinator.appendCore` 完成后端提交后另取持久化水位。在确认投递、实际派发或结清前核对确切代次、前缀与内容。追加通知丢失、种子缺失或水位落后均阻断依赖工作。重启时保留未结义务。

在[委托入口](../../../../packages/subagent/subagent/src/index.ts)调用提供方前预留子任务。[进程内驱动器](../../../../packages/subagent/subagent-in-process-driver/src/index.ts)可能在生命周期观察器获知运行 ID 前就将首条提示入队。创建时绑定预留，发布时追加运行 ID。[续作路径](../../../../packages/subagent/subagent/src/continuation.ts)每次创建、冷恢复与驻留唤醒前也须执行检查。缺少这项能力时，在调用提供方前拒绝相关入口。

### CTR-DSH-009 · 来源保管与私有协议

受限的 Harness 进程保管原生会话证据、不可变对象、持久确认与封印。Core 不能代签来源回执。写入准入与读取分离。私有读取器经双方鉴别后只接受 `openInstanceSnapshot`、`readPartition`、`seal`、`hold` 和 `release`。首跳使用本地来源屏障。每次后续披露前通过 `hold` 为全局快照取得新屏障，绑定持有方、当前策略、释放标识、接收方、获准字节范围、已解析的快照和截止点。通过 `release` 报告 `DELIVERED`、`ABORTED` 或 `UNKNOWN`。确认释放只表示结束持有。交付不确定时禁止复用，须对账。释放请求不能追认先前的发送。

实施前锁定 Core CTR-WTC-001 协议附录及跨语言向量。协议结构使用严格 UTF-8 JCS，拒绝重复键、非法 Unicode、非安全整数以及与规范重编码不一致的字节。协议序数保留为十进制字符串。使用 Ed25519 签署 `JCS({kind,signerKeyId,body})`，返回 `{kind,signerKeyId,body,signature}`。签名和原始二进制内容使用无填充的 base64url 编码。按生产者及用途配置的可信密钥验签。应用内容解码为原始字节后计算摘要。禁止对提供方正文或原生会话记录做规范化替换。

### CTR-DSH-010 · 首条隔离服务路径

为新建的合成租户使用隔离的 Core 启动器、确切构建的 CLI、固定配置、Core 真实提示服务与 Broker 中继、JSONL 持久化、原生文本模型以及一个获准的工作流工具。将连续两个业务节点分别投递给同域两个智能体，各自使用独立的 `main` 会话和隔离存储。父子进程使用分开的主目录、设置、凭据及工作区，不继承用户文件、环境密钥或生产路径。初始化和每次请求时核验提供方及模型。辅助模型调用、shell、代码模式、后台进程与委托在各自路径独立通过验证前均禁用。未登记路径必须在执行前失败。

将[原生适配器](../../../../packages/llm/llm-deepseek/src/index.ts)固定为 `deepseek-official`，显式指定获准的隔离 `baseURL`、文本模型和专用凭据引用，关闭思考模式。在[传输层](../../../../packages/llm/llm-deepseek/src/adapter.ts)将已序列化的 UTF-8 字节与每次 `POST /chat/completions` 绑定。禁止隐式重定向和不可见重发。错误字节在 `response.json()` 前采集，成功字节在 [SSE 解码](../../../../packages/llm/llm-deepseek/src/sse.ts)前采集，均仅限获准部分。持久化前执行排除策略。无法安全分类的响应留下缺口。区分 `[DONE]`、传输 EOF、消费者取消和截断。

工具参数在解析前记录。直接调用和调度调用均须覆盖 `createExecution` 可能提前拒绝的路径。在 `dispatchToolBody` 处采集生效入参及返回或抛错，再记录后置策略、最终展示和下一次实际请求。[序列化](../../../../packages/llm/llm-deepseek/src/serialize.ts)可能将空工具输出替换成 `(no output)`，两者须分别保留。子进程路径须在收集器前采集，独立于进程退出验证两条管道均已读尽。终端合流时按一条流记录。

在隔离环境中使用获准的真实推理服务和配对服务验证正例。核对传输字节、原生会话历史、工具独立回执、业务效果和受管读取器验过的数据包。[脚本化 HTTP 服务](../../../../packages/test-support/llm-mock-server/README.md)只用于可重复的故障注入。证据仅覆盖所测路径。新增端点、SDK、插件、工作进程、子任务提供方和传输方式各自需要准入与覆盖证据。原生请求成功不能证明 pi-ai 或外部订阅适配器也被覆盖。

### CTR-DSH-011 · WTI/1 的 Harness 事件

采用 Core CTR-WTC-001 协议附录的封闭记录。域内各生产者和原生会话代次分别登记独立流。Harness 的 `event.native` 仅含 `version,agentId,sessionId,trajectoryEpoch,seq,turn,step,invocationId,outcome` 与下表该类事实的附加字段。`version` 取 `"1"`。原生事件序号与从一开始的导出序号分开保留。序数使用十进制字符串。仅不适用或尚未取得的坐标可为空，缺少必需坐标时记缺口。处置枚举为 `OPEN`、`OK`、`ERROR`、`DENIED`、`CANCELLED`、`UNKNOWN` 和 `SYNTHETIC`。

| 类别 | 阶段 | 附加原生字段 |
|---|---|---|
| `SESSION` | `OPEN EVENT FLUSH CLOSE` | `eventType,messageIds`。按原顺序保留每个插入标识。不适用时用空数组。逐事件绑定原始字节和位置。根截点不得虚构会话关闭。 |
| `TRANSFER` | `SEND RECEIVE SETTLE` | `messageId,turnExecutionId`。发送方和接收方携带同一已签名交接。消息和执行产生后核对确切标识。 |
| `MODEL` | `PREPARE SEND RECEIVE CHUNK SETTLE` | `provider,model,attemptOrdinal,retryOf,statusCode,offset`。每次尝试绑定自己的请求和实际响应字节。 |
| `TOOL` | `ARGUMENTS POLICY ENTER INPUT OUTPUT RETURN PRESENT SETTLE` | `callId,toolName,channel,offset,attemptOrdinal,retryOf`。跟踪原始模型调用、生效调用和每个通道的字节位置。 |
| `CHILD` | `RESERVE START SETTLE` | `childSessionId,runId,provider`。按每次激活核对身份。 |

每次 WTI 交接前预留专用 `TRANSFER/SEND` 键，作为 `HANDOFF.body.senderKey`。每次发送只建一条 `HANDOFF` 边。对应 `TRANSFER/RECEIVE` 的 `parents=[[root,senderKey,root,eventKey,"HANDOFF",launchId,invocationId,"0"]]`。上游父因保留在发端。跨源重试另作预留。没有 WTI 对端时，`handoff=null` 不表示未外呼。模型或工具的每次尝试均分配新的原生调用标识，贯穿该次各阶段。尝试从一开始计数，`retryOf` 指向上次调用标识，首次为 null。记录外部处置及获准的实际响应字节，禁止伪造对端签章。

## 备选方案

**只从对话记录重建。** 工具结果可能是预览、取消或修复器补写的结束记录。对话记录无法证明每次物理调用。

**用可选遥测充当持久来源。** 流片段投影和异步导出均可能丢失内容。[主动启用遥测](../../implemented/feature/2026-08-10-telemetry-default-off.md)与受保护的本地采集保持独立。

## 验收标准

在隔离环境中组装真实 Cordis 应用，使用单独安装观测装置的对端。双向比对身份、边、尝试、阶段字节和缺项。正例必须通过，每个反例必须阻止相应证明签发。

| ID | 挑战 | 预期观察 |
|---|---|---|
| ACC-DSH-001 | 伪造来源、复用旧任期、遗漏交接字段、停用一个适配器。核验端点相同的两条边，再移除一个序号 | 拒绝不安全的准入。两条边分别保留。缺失序号记缺口 |
| ACC-DSH-002 | 在预留、确认和刷盘前后强制终止进程。填满缓冲或丢弃对端回复 | 有证拒绝或持久未结记录，追踪触发的重放次数为零 |
| ACC-DSH-003 | 多个 agent 及多次重置复用 main，合并存储行、分叉、恢复两次、注入混合输入并崩溃 | 历史与激活精确，不重复计数，修复不能证明执行 |
| ACC-DSH-004 | 重试前压缩，截断首个流，从中间件直接返回一次请求，对比 `{"n":1}` 与 `{"n": 1.0}`，隐藏 SDK 内部一次重试 | 原始字节与对端逐次一致，等义异字节仍有区别。失败片段留存，无虚构发送。隐藏重试阻断核验 |
| ACC-DSH-005 | 拒绝一项工具，其他项逆序完成，超出 spill 容量，中断二进制流，认证后重试 | 实际发送、字节及所有变换与独立生产者一致，无法证实时明确列缺口 |
| ACC-DSH-006 | 双向调用、迟到的子任务和关闭后的新拒绝。同一屏障下替换对端证明、拼接前缀、遗漏分区、重复序号、封印回滚、截断末页、索引重建 | 截点无死锁并包含子任务。新拒绝另列。重建后验证结果一致。不一致的变体逐一失败 |
| ACC-DSH-007 | 分片检查后撤权，交付前断线，重放释放标识，恢复已擦除的归档，复用未保护历史 | 不泄露未授权字节，不复用释放许可，不签发完整证明 |
| ACC-DSH-008 | 中途修改补丁、注册额外提供方、仅留空刷盘监听器、子任务在发布前失败 | 检查失败后不放行新效果。没有生命周期事件时仍留存未结预留或可证拒绝 |
| ACC-DSH-009 | 将候选当最终封印重放、替换规范字节、更换接收方或在持有屏障时断线 | 拒绝不匹配的封套。阻止陈旧交付，记录不确定状态且不复用释放许可 |
| ACC-DSH-010 | 实测两个智能体各自的 `main` 历史、真实模型、一个授权工具、下一次请求及受管读取器。另行注入流中断、工具调用和成功 | 真实效果与字节同独立观察一致。故障记录覆盖每次尝试。模拟不能使未测路径获得资格 |
| ACC-DSH-011 | 交换重试回执、删除一个插入消息标识、复用发送预留或新增未声明字段 | 篡改记录逐一失败。未改事件能精确回到各自消息、物理尝试及来源字节 |

后续实现还须验证真实插件资源释放、生命周期或事件类型变化时的两套 SDK 投影、可见行为变化的无密钥快照，以及启用保护前的跨仓 WTI/1 测试向量。

## 风险

持久记录与执行争用存储空间并增加延迟。在并发和慢消费者场景下验证部署预算。先使用隔离测试数据，再逐条授权已接入的执行路径。回退时关闭新准入、清空义务、封印区间并保留获准读取。回退不得丢弃未结尝试。无法观测的提供方、未受控的旁路或不可用的来源均会阻止受保护覆盖。
