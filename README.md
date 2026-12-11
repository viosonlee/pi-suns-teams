# pi-teams: 5-Agent Collaborative Workflow for pi

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Linux%20%7C%20macOS%20%7C%20WSL2-orange.svg)](#)
[![pi](https://img.shields.io/badge/pi-extension-brightgreen.svg)](#)

**pi-teams** 是专为 [`pi`](https://github.com/earendil-works/pi) 打造的**Williams 主会话唯一总控 + CP 独立只读裁判 + 四类执行角色**协作插件。

它用于缓解中大型任务的以下问题；实际 Token、墙钟与质量收益需要同模型、同验收清单的 A/B 实测，不能仅从代理数量推断：
1. **上下文膨胀（Context Explosion）**：任务跑久了上下文塞满无用日志与代码堆栈，导致模型变笨或触发截断。
2. **缺乏独立复核（Lack of Independent Review）**：由编写代码的同一个 Agent 自己检查自己，极易产生盲区与代码幻觉。
3. **长期任务漂移（Goal Drift）**：多轮会话后忘记原始验收标准或未交付完成即草草汇报完成。

---

## 🏀 核心架构：五人分工与权限矩阵

`pi-teams` 将复杂软件工程任务拆解为具有严格职责边界的五人制团队：

| 角色 | 代号 | 权限约束 | 职责定位 | 思考等级 |
|---|---|---|---|---|
| **Chris Paul** | `cp` | **严格只读**（Native 支持 `bwrap`，Hosted 以宿主/扩展实际能力为准） | **独立裁判**：先看 diff 与 harness 证据，仅在 AC/契约内 P0/P1 缺陷上要求返工；无阻断缺陷且 AC 已验证必须 PASS，风格建议进 ADVISORY。Williams 独占规划、仲裁与最终收口。 | 按角色配置 |
| **Devin Booker** | `booker` | **読み書き** | **既定のコード実行者兼複雑実装の担当**：小さく明確な低リスク修正と、並行処理・プロトコル・複数モジュール・難しい原因調査を担当。通常のビルド・デプロイは担当しない。低リスクでは CP 二次レビューを省略し、高リスクまたは複数モジュールの変更は統合後にレビューする。 | 役割設定に従う |
| **Mikal Bridges** | `bridges` | **読み書き** | **通常開発・一括変更・調査**：低リスクでは CP 二次レビューを既定で省略し、複雑な複数モジュール作業では Full Teams に参加する。成果物には証拠を添え、Williams が受け入れる。 | 役割設定に従う |
| **Deandre Ayton** | `ayton` | **仅测试/产物范围写入与授权实机 QA** | 测试、回归、UIQA、日志与截图；禁止修改产品业务代码。默认免 CP 二审，但仍需证据验收。 | 按角色配置 |
| **Cameron Johnson** | `cameron` | **构建/部署/文档范围写入** | 打包、部署、发布与追溯；不改核心业务逻辑，不重复 Ayton 测试。默认免 CP 二审。 | 按角色配置 |

---

## ✨ 关键特性

- **动态账本与 DAG 任务队列（Team Ledger）**：支持将需求分解为 `Q-*` 需求与 `W-*` 有序工单，支持任务插队（`front/tail/before/after`）、读写冲突（Scope Collision）自动排队与依赖拓扑检查。
- **審査ポリシー SSOT**：受信、自動受け入れ、手動受け入れは `decideReviewPolicy()` に統一される。Booker/Bridges の低リスク実装は既定で CP レビューを省略する。Ayton/Cameron、読み取り専用調査、非レビュー CP 照会、低リスクの `none` は `reported` のまま親セッションが受け入れる。`advisory` は worker を `reviewing` にせず、受け入れをブロックしない。
- **二経路の協業**：小さく明確で低リスクな作業は Quick Path を使う。親セッションが直接対応するか Booker 一人に委任し、scout、完全な Q/W グラフ、CP 子セッション、各ラウンドの `team_goal` を必須にしない。関連作業が feature/interface/acceptance を共有する場合は、統合・QA 前提タスクを含む事前登録 Phase Gate でまとめてレビューする。独立グループは別々に進行する。
- **作業分類は自動でも手動でも指定可能**：親セッションは変更範囲、影響範囲、並行処理・安全性・プロトコルのリスクから経路を選ぶ。ユーザーは希望を明示できる。`team_tasks` では `workflowMode`、`riskTier`、`crossModule`、`routingReason` を任意で記録できる。グループは共通 request ID やファイル数だけでは自動形成しない。`reviewTier: "llm"` または `reviewerRole` の明示指定は維持する。個別レビューはユーザーの明示要求、既存義務、または根拠ある早期 safety/contract checkpoint に限る。
- **免除は自動完了を意味しない**：Quick Path でも実際の差分と必要な検証を確認し、親セッションが成果物を受け入れる。自動受け入れには `deterministic` の明示と、すべての受け入れ条件が機械検証可能であることが必要。既存タスクのレビュー義務は新しい既定値で取り消されない。
- **中断恢复对账（Reconcile）**：网络闪断、会话中断或超时后，无需重跑，通过 `/team reconcile` 自动读取底层 JSONL 恢复子会话结果与分支状态。
- **孤儿会话垃圾回收（GC）**：长期运行产生的庞大历史子任务会自动物理归档至 `sessions-archive/`，保证主扫描器轻量秒开。
- **双模式自由切换**：支持 `standard`（标准模式）、`economy`（经济成本优先）与 `strict`（严格规范模式）。
- **明确运行上限**：默认 20 并发槽；连续 REWORK 默认 1 次、显式审核 2 次即阻断自动续跑（可配置）。无费用/调用数/目标轮数硬预算不等于没有可靠性刹车。
- **双运行器**：在 pi-web 中，新的子 Agent 优先通过宿主的受跟踪子会话运行，侧栏实时收到创建与状态通知；在 CLI 中仍使用独立 `pi --mode json` 进程。已有原生进程子会话保持原方式恢复，不在运行中迁移。宿主启动失败不会偷偷改用另一种方式重复派发。团队任务统一通过 `Agent` 派发，避免绕过台账重复执行。
- **手动与自动派发协调**：`team_tasks add/update` 的 `autoDispatch:false` 为受影响任务持久保留手动派发权，不影响其他自动任务；用 `Agent` 提供完整任务说明/旧子会话 `resume`，或用 `team_dispatch` 显式释放给自动调度器。同一任务、同一角色的重复派发返回已有运行会话，不新增执行。重新排队的已执行任务默认保留手动恢复权，明确 `autoDispatch:true` 才授权后台重新派发。
- **内置在线检查与自动更新**：支持一键 `/team check-update` 与 `/team update`。

### 読み取り専用の子エージェント監視（公開版には未収録）

`/team agents` はモデル、直近の活動、繰り返し操作や待ち時間を一覧・詳細で表示します。
`/team agents --watch` は簡易モニターを表示し、`--watch off` で停止します。`--json` は有界な要約を出力します。
観測データは会話 JSONL と分離し、タスクの派遣や状態変更を行いません。使い方と検証範囲は [TUI_AGENT_MONITOR.md](docs/TUI_AGENT_MONITOR.md) を参照してください。


### v1.4.5 — 関連タスク単位の Phase Gate 審査

関連する実装・統合・QA 前提タスクは、共通 feature/interface/acceptance loop ごとに一つの Phase Gate でレビューする。独立グループは別々に進み、完了したグループからレビューする。共通 request ID やファイル数だけではグループ化しない。単独の高リスク作業は個別 reviewer を使う。

### v1.4.4 — Quick Path と Full Teams の二経路化（当時の記録）

低リスクの小さな修正では Booker 一人または親セッションの直接対応を使い、scout・CP reviewer・毎ラウンドの `team_goal` を省略する。このリリース当時のレビュー記録は現行の grouped review 規約を定義しない。現行規約は「Phase Gate、双態依存と契約アンカー」節を参照。

### v1.4.3 — companion CLI 起動修正

修复安装 retirement companion 后运行 `pi` 报 `Cannot find module .../pi-teams-retirement`。
服务端包显式声明不提供 CLI 扩展，pi-web 插件入口保留；更新无需移除 companion 或重启当前 daemon。

### v1.4.2 — 子会话永久退役与 MCP 运行时回收

- 已交付、父会话已接收且确认 idle 的子会话自动卸载运行时及 MCP，保存的会话仍可恢复返工。
- 已验收关闭、取消或替代且不再复用的 hosted 子会话，经过所有权、固定状态、执行租约和审查链检查后永久删除；正常成功不保留归档副本。
- `/team runtimes [--dry-run]` 与 `/team retire [--dry-run]` 支持检查、手动触发和中断恢复。
- 保留 v1.4.1 的有界持久化、无损恢复与 v1.4.0 阶段审核。回收需要启用可选服务端 companion；仅更新扩展不会自动重启 daemon。

配置、安装与限制见 [CHILD_RETIREMENT.md](docs/CHILD_RETIREMENT.md)，完整变更见 [CHANGELOG.md](CHANGELOG.md)。

### v1.4.0 — Williams 总控、阶段审核与低噪声报告

本版本合并预算与审核策略对齐、Phase Gate 与双态依赖两阶段改造。完整变更、升级注意事项及验证范围见 [CHANGELOG.md](CHANGELOG.md)。

#### 预算、SSOT 与审核卫生

- 主会话完成通知总长 <=1200 字符，只保留状态/verdict、变更路径、机器审计、最多 3 条要点/阻塞及完整报告指针，不再把正文灌入 followUp。账本单次报告内联 <=1800 字符；完整内容照旧写入 `team-reports/`，结构化证据照旧从完整报告提取。
- 恢复报告正文 <=2500 字符/80 行，保留头尾与单独的完整报告路径；CP 证据摘录 <=2000 字符。截短通知不会改变真实命令观测、fresh artifact 或指纹防陈旧验收。
- 阻断审核任务没有当前有效 PASS 时，手动 `done` 需非空 `reason`，以 `[MANUAL_REVIEW_WAIVER]` 留痕；活跃/不确定租约、活跃审核与机器 FAIL 不可豁免。Advisory 只提供反馈，可修复历史 `reviewing` 卡态且不复活终态 worker。
- `parentScoutQuota` 默认 **6**，轻量 `read` 上限 **240 行**。`defaultConfig()` fallback 与 `config/team.default.json` 一致；公开 schema 暴露只读/快照/共享资源/隔离/侦察与 `amend.publish`。
- `reworkBrakeDefault: 1`、`reworkBrakeExplicit: 2` 可在 `team.json` 调回旧 `2/4`。刹车判定在计入本次 REWORK 后执行：普通默认首个 REWORK 即 blocked；Williams 明确裁决后才能给新一轮 requeue token，不能静默乒乓。
- Williams 按 Solo/轻委派/完整 Teams 路由；文件数不是自动分组依据。复杂目标先写 <=40 行 `.pi-team/TASK_CONTRACT.md`，按验证闭环合并接口与调用方，并按现行 Phase Gate 節でグループを判定する。
- 下方 v1.3.x 及更早版本段落保留为历史记录；v1.4.0 当前默认以本节和 `config/team.default.json` 为准。

#### Phase Gate、双态依赖与契约锚点

- **一等 Gate**：通常将切片与 `kind: "gate"`、`role: "cp"`、`declaredReadOnly: true`、`gateTaskIds` 同批原子登记，并用 `gateId` 互相绑定；也可在派发前绑定已有 ready 切片，不允许悬空成员或事后给已接受任务补 Gate。Booker/Bridges 低风险任务无默认个别 reviewer。只将共享 feature/interface/acceptance loop 的相关任务组成一个 Gate，并把 integration 和 QA prerequisites 纳入成员，避免 Gate 外部 accepted-edge 前置造成循环；独立组使用独立 Gate，可各自推进。不得仅凭文件数或共享 request 自动分组。个别 review 仅限用户明示、既存義務、または根拠ある早期 safety/contract checkpoint。明示 `llm`/`reviewerRole` と既存義務は維持する。
- **阶段闭环**：Gate 检查全部切片 AC、当前集成文件指纹、完整报告指针、实际命令退出码与 git diff 摘要。终止报告摄取时冻结全部写域字节；清理前仅为与冻结内容一致、且确实存在于 commit blob 的干净 worktree 保存 SHA/仓库身份，忽略文件和裸分支祖先关系不能冒充交付证明。安全 GC 可正常移除已合并树和分支，Gate 用保留 SHA 核验真实祖先关系，绝不把该证据当作强删许可。可用 `gateCheckCommand` 要求在当前代码写入完成之后启动的一次独立集成 QA/build 观测到准确命令 exit 0；先写测试再运行的同一 attempt 不能伪装成后启动的独立验证。未集成、缺契约、陈旧 manifest 或不完整执行身份均不接受 PASS。
- **定向返工**：CP 的 `NEXT:` 必须指出具体切片 ID。已接受切片不被重新打开；Williams 新增带 `gateId` / `gateFixFor` 的修复任务，接受后显式 rearm 被阻塞的 Gate。Gate `ESCALATE` 同样归档为阻塞审核 epoch，Williams 仲裁后可用新 nonce 重开，不会误当成已接受的不可变 Gate。下一阶段对切片的普通依赖也会等待所属 Gate 真正 PASS；手动 reason 不能直接标 Gate 或内部聚合节点 done。
- **双态依赖**：字符串默认 `accepted`；对象可写 `{ "taskId": "W-1", "mode": "artifact_ready" }`。弱依赖只允许共享工作区的可逆文件编写/只读分析，且须完整报告和当前 attempt 新鲜交付物；输入版本、完整报告 SHA、文件 SHA/mtime 与写域指纹均固定。Ayton 只编写 tests/artifacts，Cameron 只编写文档并声明 `artifactReadyReversible: true`；不能运行 bash、MCP、网络、构建、部署、设备、包装器或会话工具。执行另建 accepted-edge verifier，避免边写脚本边被活动测试发现。
- **失效传播**：上游 REWORK/契约或文件漂移使未接受的弱依赖产物失效。只有已核实旧执行终止、无活跃/不确定 reviewer 时才重新 ready；阻塞任务仍交 Williams 仲裁。最终 done 等上游接受且固定输入/全部写域字节未漂移，即使 `deliverables` 为空也保护产出；失效重回 ready 后必须重新执行，不能以 reason 接受旧产物。待结算 PASS 复核原 attempt 与实时指纹，重复探测旧报告不得重新冻结后来的代码。`enableArtifactReadyDep` 默认 true，false 退回强依赖启动时机，但不会抹掉已经获取的输入 pins。
- **契约与能力事实**：复杂图先写 <=40 行 `.pi-team/TASK_CONTRACT.md`，四节固定为 Goal / Non-Goals / Invariants & Interfaces / Final Verification Commands；工作与审核 brief 注入路径及 <=1200 字符摘要，Gate/弱依赖图有硬校验。`/team doctor` 展示真实 `TransportCapabilities`：Native 支持 worktree/custom cwd/阻塞等待，steering 下一次 resume 生效；Hosted 无 worktree/custom cwd/bwrap、同文件串行，支持 live steering，但结果检查不阻塞。架构咨询 CP 会话不能复用成代码审核者。
- 发布验证：`npm test` 57/57 测试文件通过，新增 SSOT/预算 14 项与 Gate/依赖 38 项契约用例。真实任务 A/B 尚未实测；离线通过不等于已证明 Token 或墙钟时间下降。发布不会自动覆盖本机安装、配置或运行中会话。

### v1.3.3 — 子セッション名と要求の関連付け

- 子会話名をタスクの要約・役割・タスク ID から生成する。ホスト管理の会話には短い名前を役割説明より前に渡し、子の最初の実行前に設定する。native 会話には開始時に記録し、既存の会話名を保持する。`/team status` は実際に読み込まれた拡張の版を表示する。
- 「进度汇报」などの状態問い合わせを、完了を妨げない記録として扱う。具体的な操作を含む入力は作業要求として保持する。`amend requestIds` で既存の作業と未完了の要求を関連付け、変更前の関連を履歴に残す。
- 前提条件待ちの作業は `stage: "draft"` で登録し、条件が整った時点で `publish` する。受理済みの同一タスクへの `done` 再送は既存の受理記録を保持して成功を返す。実機の準備・待機・操作・報告のパイプラインは、プロジェクトの device-resource-lease skill に従う。

### v1.3.2 — 子セッション操作と受入判定の修正

- 修正指示と停止の前にバッチ全体を検証し、応答は同じ実行試行の台帳に記録する。ホストへの修正指示には認可トークンを使い、失敗応答を記録する。
- 終了した子を親の待機中も照合する。状態が不明な子の終了を確定するには、当該試行の終了証拠を使う。
- 受入条件の終了コードは、シェル演算子、ディレクトリ指定、引用符を含む実行行全体と照合する。報告に引用されていない実行証拠も保存し、受入条件の変更時には監査を再計算する。機械監査が失敗している場合、独立レビューの PASS は INCOMPLETE として記録する。

### v1.3.0：人话汇报、反问硬拦截、轻侦察配额与自动裂变并行门禁

- **Phase A 人话汇报与反问硬拦截（根治「W-112 天书」与无背景反问）**：新增 `humanTaskLabel` / `humanTaskWithStatus` / `humanizeNextTaskEntry`，将调度器、门禁、`ledgerPrompt`、`describeScopeHold` 与 `Auto-dispatched` 回显统一改为「功能标题 + 涉及文件 + 角色 + 内部号」前置；新增 `humanQuestionGuard` 拦截向用户抛出裸 `W-*`/`Q-*`/`D-*`/`del_*`、无背景（`detail < 30` 字）、选项缺影响说明（每个非 `custom` 选项均须 `detail >= 20` 字）或裸二元标签（是/否/允许/拒绝）的 `ask_user` / `request_human_intervention`；新增 `buildUserDecisionCard` 生成含「需要你决定的事 / 正在并行推进 / 已完成的功能模块 / 进度概览」的中文决策卡，并在 `team_tasks` 与 `yield` 阻塞处自动附带。
- **Phase B 轻侦察配额、自动裂变与防挤牙膏门禁（根治「拆不好 / 串行挤牙膏」）**：新增 `parentScoutQuota`（发布时每轮 3 次/120 行；当前默认已更新为 6 次/240 行，仍禁止主会话在 Teams 中跑构建/测试）并重写 `buildPolicy` 三段式拆单工作流；新增 `suggestTaskSplit` 确定性拆分方案与 `autoSplit: true` 自动裂变入账（生成并行分片 + 串行集成单），支持 `scouting: true` 两阶段探测单（自动派生只读 `W-scout-*` + `planned` 意图单，`amend` 回填 `writePaths` + `publish: true` 激活），并用 `isSubstantiveWaiver` 严堵敷衍豁免；新增 `shouldWarnTrickle` 防挤牙膏门禁（未分解需求仍存且仅 ≤1 任务在跑时拦截提醒一次，二次调用放行防死锁）。
- **验证**：`npm test` 51/51 测试文件全部通过（新增 `tests/test-team-human-reporting.ts` 35 项、`tests/test-team-decomposition-parallel.ts` 21 项）。

### v1.2.9：交互式模型与备用链配置

- **`/team model <角色>` 统一交互菜单**：更换主模型/调整思考级别/编辑备用模型链/查看详情一站式完成，全部菜单化操作（`ctx.ui.select`，pi TUI 与 pi-web 浏览器对话框均支持），不用再背模型 ID 或手写 JSON。
- **新增 `/team fallback` 命令族**：无参总览 5 角色备用链并标注 ✓/✗ 有效性；`/team fallback <角色>` 交互式增删排序；`set/add/remove/clear` 非交互批处理路径供脚本使用，失效模型一律拒绝。
- **修复 doctor 误导提示**：`unknown_configured_model` 的 fixHint 从指向无修复能力的 `/team model` 改为 `/team fallback <角色>`。
- **测试环境治理**：`test-team-cp-parent.ts` 不再读取用户活配置（`~/.pi/agent/team.json`），改为验证仓库 committed 默认配置，消除用户改配置导致的假失败。
- **v1.2.9.1 修正（同发布）**：模型选择改 provider 两级分组菜单（devin/auto/codearts 等分组后每组远少于 pi 的 24 项硬上限）；备用链编辑器重构为一行一条目+操作子菜单，链长上限 20；全部 `ui.select` 调用点带 `menuWithinCap` 防御断言，任何路径都不会再触发 `A select dialog must not offer more than 24 options`；组内关键词过滤限定本 provider，二级菜单 Esc=返回上级、顶层 Esc=取消。
- **验证**：`npm test` 49/49 通过（`tests/test-team-model-picker.ts` 49 项，含 fake-UI 驱动的完整交互循环与 24 上限边界回归）；交互菜单经两轮独立对抗性评审，未在真实终端人工验收。

### v1.2.8：收口/纠偏原语、结构化证据、审查刹车、Draining 与原子派发

- **Batch 1 收口死锁打通与撤回/纠偏原语**：`team_tasks update` 元数据结算（非 live 目标的 `done/cancelled/superseded`）与无关 write-vs-read 锁解耦，消除「`yield` 催结算、`update` 拒结算」死锁；`W-rev-*` 审查任务默认 `readMode:"snapshot"`，不再阻塞同文件修复单派发（STALE 由 `deliveryVersion`/`fingerprint` 判定）；新增一等公民 `action:"cancel"`（native/hosted 统一停止尝试，fail-closed：停止未确认绝不释放 lease）与 `action:"steer"` 受控父子通信；`WorkTask` 新增可变 `brief`/`briefHistory`，`action:"amend"` 原地修正 brief/acceptance/scope，`retryAsRework` 原地重试避免编号膨胀；统一 `decideReviewPolicy`，`manualDispatch` 继承到自动审查/返工任务，schedulerPump 不再偷跑手动任务。
- **Batch 2 结构化证据、审查刹车、上下文减负与 Draining**：一等 `structuredEvidence`（commands/artifacts/gitSha）+ artifact 持久化，超长汇报落盘引用而非截断丢尾；`reviewTier:"advisory"` 非门禁审查；零进展 REWORK 自动止损升级（`classifyReworkProgress`）；历史阈值已被当前可配置的普通 1/显式 2 连续返工刹车替代，显式 reviewer 不再无限绕过刹车；`ledgerPrompt`/`team_goal`/`reconcileBacklog` 输出裁剪封顶并显式列出 `uncoveredRequests`；`draining` 模式禁止派新任务仅收尾在飞；`classifyInputKind` 区分情绪/反馈与指令，杜绝幽灵 `Q-*`，mustAct 指令永不误丢。
- **Batch 3 派活原子性、扇出提示与生命周期视图**：`rollbackToDraft` 原子失败补偿（自动派发全失败回滚 draft 不留废单）；write-write 冲突报错内置 worktree 扇出+串行集成方案；破坏操作派发前强制本地只读验证证据门禁；`validateSubagentMetadata` 识别 hosted 子会话消除 `foreign-parent` 误报；统一只读生命周期视图（`action:"status"`：`status/terminated/writesCommitted/liveConflictHolder`）。
- **改造：auto-worktree 调度接线与 reviewing 只读放行**：冲突写者自动供给隔离 worktree（fail-closed）；reviewing 持有者不再阻塞主树严格只读候选，writer 仍受保护。
- **验证**：`npm test` 40/40 通过（新增 batch1/2/3 专项套件 100+ 断言）；全程未经真实在线部署验证，破坏性操作检测为启发式护栏而非安全边界。

### v1.2.7：安全防线闭环与调度减耗

- **子代理写范围改为结构化数据源**：`team-runner.ts` 把任务 `scope`（id/writePaths）持久化进子会话 `pi-web:subagent` 元数据；`detectSubagentTaskAssignment` 依次优先读取结构化 scope → 父会话 `team-child-lease` 租约 → prompt 文本，标题/正文里的伪造 `SCOPE:`/`Write Paths:` 行不再能劫持写权限。
- **bash 只读守护大幅加固**：新增 shell 解析器（引号/子命令/`$(...)`/反引号/heredoc/管道都按真实结构分析），补齐 `bash -c <脚本>`、次要解释器（lua/awk -f/javac/rustc 等）、编辑器 `emacs`、`mount`/`fdisk`/用户与网络管理、以及远程/系统管理 CLI（mysql/psql/aws/gcloud/az/terraform/helm/ansible/systemctl/service/crontab/kill）的拦截，并保留最小只读白名单（`systemctl status`、`service <unit> status`、`terraform plan`、`helm list`、`kill -l` 等）；bwrap 包装改用单引号转义，外层 shell 不再展开 `$(...)`/反引号。
- **目录写覆盖真正生效**：`taskConflict` 改接 `scopePathsConflict`，`src/` 目录写会正确阻塞对 `src/**` 的嵌套读/写并发（此前测试把该缺口标注为 KNOWN GAP 快照）。
- **伪串行缓解**：新增 `readMode:"snapshot"`（只读侦察/审计任务可与在途写者并行，`strict` 默认不变）、`provisionAutoWorktree` 任务级 worktree 供给原语（干净主树自动 `git worktree add`，脏树/非 git fail-closed，永不用 `--force`/`-D`），以及 reviewing 态下不同 verified worktree 的任务不再被 hold 阻塞。
- **报错可一步修正**：`send_session_message`（对 pi-teams 子会话实测 91% 失败）、`yield_to_subsessions`、`team_tasks` 的高频拒绝（缺证据验收、reviewing 冲突、归档任务、活子会话占锁、依赖未完成）现在都附带最小可执行恢复路径。
- **主会话减耗教练**：`buildPolicy` 明确禁止用 `codemode` 手搓循环/文件排查（8 个会话实测 796 次调用、70 次 JS 报错），要求首次侦察后一次 `team_tasks add` 批建 6~15 个细粒度任务，并把"源码修改 / 重型 QA / 构建发布文档"拆成不同子任务（实测 50 条子会话超 15 分钟、最慢 29~40 分钟）。
- **验证**：`npm test` 36/36 通过（新增 `tests/test-team-audit-regression.ts` 7 项回归）。

### v1.2.2：微任务细拆并行提速、防巨无霸工单护栏与契约降税

- **`team_tasks add` 颗粒度硬护栏（[team-ledger.ts](file:///home/lifeng/workspace/pi-teams/team-ledger.ts)）**：拦截普通实施单一次塞入 `> 3` 条 AC、`>= 6` 个写路径、跨多个整目录写锁，或 `booker`/`bridges` 将业务代码与泛目录 `tests/` 混写占锁的行为（特殊不可拆任务需显式填写 `splitWaiverReason`）；明确引导拆成 `1~3` 文件、`1~3` 条 AC 的可并行微任务，测试另拆给 `ayton` 指定具体测试文件名。
- **「先探后扇出（Two-Phase Fan-Out）」拆分规范**：复杂或跨模块需求先派 1 个只读 `bridges` 快速摸出精确 `file:line` 清单与并行切分方案，再批量并发派发多个窄域小单，大幅降低单个大单多次 `REWORK` 的返工成本。
- **非 Worktree 小单契约精简（[team.ts](file:///home/lifeng/workspace/pi-teams/extensions/team.ts) `buildTaskContract`）**：对普通只读/非隔离小任务省略冗长的 12 条 Git worktree 合并清理模板废话，减少子会话提示噪声与无效 token 消耗。

### v1.2.1：彻底整治主会话消极 `yield`、僵尸 `running` 卡锁与阻塞静默不上报

- **`yield_to_subsessions` 防躺平与阻塞唤醒门禁**：当账本仍有可直接派发的 `ready` 任务、可由主会话验收/处理的 `reported` 交付、或新暴露且未处理/上报的 `blocked` / `uncertain` / `failed` 阻塞项时，拦截静默挂起，强制主会话先拆解派满可用槽位、结算已完成结果或将具体阻塞点明确上报给用户。
- **修复 `Hosted role does not match` 幽灵 `running` 死锁与报错吞没**：`Agent` 传入/恢复时统一将解析后的角色回写 `subagent_type` 并在 `executeNativeAgent` 对齐台账任务角色；`get_subagent_result` 在遇到 `running + error` 时完整透出错误原因不再误导主会话；`refreshHostedNotifications` 在未获终态且遇错时不永久毒化探活印记。
- **`manage_subsession(stop)` 与磁盘终态即时回收**：当子会话被停机或磁盘已有终端快照/完成通知时，立即清除 `pollCounts` 并直接放行非阻塞 `get_subagent_result(wait=false)` 完成结算，消除“刚 stop 完却因防轮询被拒收”的卡顿。
- **豁免 `cp` 只读咨询/简报任务的自我递归 `W-rev-*`**：`role: "cp"` 的独立分析/简报任务交付后直接进入 `reported` 由 Head Coach 验收（除非显式 `reviewTier: "llm"`），消除 `cp` 审 `cp` 陷入 `Review INCOMPLETE` 阻塞死循环。
- **台账置顶 `ACTION REQUIRED` 与激进拆解引导**：在每次上下文注入的账本头部高亮待派发、待验收和阻塞任务清单，督促主会话按文件粒度或独立 `worktree` 批量填满并发。

### v1.2.0：方案 B 角色定位重塑（速度 × 质量平衡 + Ayton 实机/测试赋权）

- **解除 `ayton` 的“全盘只读死结”，统一归口自动化与实机测试**：`team-ledger.ts` 与 `team.ts` 允许 `ayton` 在 `writePaths` 中声明测试脚本与日志/截图产物目录（如 `tests/`、`artifacts/`），仅在 `writePaths: []` 时维持内核 `bwrap` 只读沙盒；放开授权范围内的实机/物理设备检验权限，仅严禁修改产品源码或未经授权刷写固件/删数据，避免实机测试再误派给 `booker`。
- **`cameron` 转型为 `Release & Ops + 文档管家`**：承接编译打包、测试/实机环境部署推包、发布清单、CHANGELOG/文档与一致性核对，与 `ayton`（专职验证/抓证据）形成清晰衔接。
- **“速度 × 质量”双轨复核倒挂纠偏**：
  - `ayton`（测试/实机验证）与 `cameron`（打包/部署/文档）在 `reviewTier` 未设置时**默认免除 `cp` 二次复核**（交付停在 `reported` 由主会话验收，或走 `deterministic + autoAccept` 自动过账），极大加快闭环；
  - `booker` 与 `bridges`（产品代码修改）在 `reviewTier` 未设置时**统一默认经过独立 `cp` 复核**，确保核心代码质量底线；纯侦察与小改动可显式设 `reviewTier: "none"` 快速通过。
- **清晰区分 `Head Coach` 与 `cp`**：全链路统一主会话为 **Head Coach（总控/调度台）**，子角色 `cp` 专职做独立代码评审与重大仲裁。

### v1.1.6：强化纯调度编排边界、消除延迟重复唤醒与补全只读交付评审上下文

- **默认严格总控模式 (`parentSoloWork: "delegated"`)**：将默认配置模板中的 `parentSoloWork` 设为 `"delegated"`，并强化主会话总控纪律：专注意图分析、需求拆解、任务台账编排、派发与验收，不亲自下场排查代码库、跑测试或替子会话抢活。
- **消除 `get_subagent_result` 同步取回后的重复唤醒与过期通知**：通过 `syncConsumedCompletions` 与 `sentCompletionNotices` 去重，避免同步调用 `get_subagent_result` 取回结果后又延迟弹出 `pi-web:subagent-notification` 二次唤醒；并对 `runId` 已更新或任务已处于 `done` / `cancelled` / `superseded` 终态的过期子会话完成事件抑制错误状态回写与延迟唤醒。
- **为 `W-rev-*` 复核注入工人交付报告摘要**：`refreshNativeNotifications` 在创建 reviewer 工单前自动持久化工人汇报文本到 `task.evidence`，并在 `buildReviewContract` 中向 `cp` 注入有界汇报/证据摘要，避免分析类、文档类或只读交付因看不到工人汇报而误判 `VERDICT: INCOMPLETE`。

### v1.1.5：彻底根治 ACP 重复拦截、后台定时器抢占与状态门禁冲突

- **零 `check_subsession` 轮询**：移除 `team-host.ts` 中 `getHostedSubagentResult` 的 250ms 紧轮询死循环，且 `refreshHostedNotifications` 在子任务运行期间仅以零工具开销检查磁盘快照与 `subsession.completion` 通知，仅在子任务真正完成或异常退出时触发一次宿主核验，彻底消除 ACP guardrail 重复调用熔断。
- **恢复 `pi-web` 实时子会话可见性且不撞车**：在 `pi-web` 中恢复受跟踪子会话派发（实时推送侧栏创建、运行状态灯与 `yield_to_subsessions` 挂起唤醒），并通过设置 `PI_TEAMS_DISABLE_HOSTED=1` 保留随时切回纯原生 CLI 进程模式的开关。
- **后台调度与原生/托管工具隔离**：`ensureSchedulerDaemon` 仅在存在真正可调度的就绪任务时工作；`pi.on("context")` 不再调用宿主工具；`Native` 后台派发不再复用已结束工具调用的 `ctx.executeTool`。
- **消除门禁死胡同与异常续跑**：消解 `pollCounts` 与 `get_subagent_result(wait: true)` 的冲突提示，限制同一运行中任务对 `wait: true` 的连续重复调用；在纯 Native 运行时拦截误调 `yield_to_subsessions` / `check_subsession`；`agent_before_settle` 尊重非 `completed`（如 `aborted`）的回合终止边界，不再强行续跑已取消回合。

### v1.1.4：决策权限、工单复核与完成条件

- **历史記録**：当時の Booker/Bridges 製品実装には既定の独立 CP 審査が適用されていた。現在の既定は README 冒頭と Phase Gate 節に記載した grouped review 規約に従う。Booker 保留有界技术决策，用户范围/全局仲裁与最终收口属于 Williams。
- **小工单显式豁免**：`reviewTier: "none"` 让小型、细粒度、非决策任务不生成 worker review，适用于 Bridges/Ayton/Cameron 的常规指定读写/检查；不增加工具权限，也不赋予自主决策权。真实取舍或缺失选择需上报，不能把执行豁免变成决策授权。
- **显式策略精确优先级**：`reviewerRole`、`llm` 或 `autoAccept: false` 请求审核，但显式 `none` 优先于 `autoAccept: false` 的 spawn（不覆盖 reviewerRole）。`deterministic + autoAccept: true` 仅在 ALL AC 机器验证后自动结算：fresh `file:`/`artifact:` 与指定命令真实 exit 0；裸 `exit code 0` 或“N passed”不是命令证据。已有阻断 reviewer 不能静默取消；无当前 PASS 的手动免审必须 reason 留痕。
- **豁免只改派发，不自动判定完成**：豁免任务不会根据报告里的措辞自动标 `done`（先后出过“将来时”被当成完成、`Status: pending` 配 `PASS` 被接受等问题）。唯一自动结算路径是 deterministic 客观断言（文件存在、退出码）；豁免交付一律由 Williams 验收，也仍然检查依赖是否完成。
- **完成不是结束一轮对话**：报告必须包含实际干净交付与证据；待集成/清理、失败、中止、未验证结果不得标记 `done`。Williams 仍须最终审核整个目标，并在关联任务与验收条件全部核实后关闭需求；工单豁免不是用户目标完成。
- **沟通语言**：内部任务 brief、验收条件与报告使用 English；面向用户的语言不受限制。

#### 三个简短完整工单示例

假定 `Q-1` 已登记且开放；以下仅使用已有 task-spec 字段，路径与命令按项目替换。

```typescript
tools.team_tasks({ action: "add", tasks: [
  { // Cross-module concurrency fix: use Full Teams and one integrated CP Gate review.
    id: "W-1", title: "Fix the bounded cache race", role: "booker",
    requestIds: ["Q-1"], dependsOn: [],
    readPaths: ["src/cache.ts", "tests/cache.test.ts"],
    writePaths: ["src/cache.ts", "tests/cache.test.ts"],
    acceptance: ["Concurrent cache access preserves existing behavior; provide diff and passing cache-test evidence."],
    workflowMode: "team", riskTier: "high", crossModule: true,
    routingReason: "Concurrency behavior and implementation span modules"
  },
  { // Clear low-risk edit: Quick Path defaults to no reviewer child (parent still accepts).
    id: "W-2", title: "Set the token error text to Invalid token", role: "bridges",
    requestIds: ["Q-1"], dependsOn: [],
    readPaths: ["src/errors.ts"], writePaths: ["src/errors.ts"],
    acceptance: ["Only the specified error text changes; provide scoped diff evidence."],
    workflowMode: "quick", riskTier: "low"
  },
  { // Important task: explicitly request independent review, even for Booker.
    id: "W-3", title: "Implement the approved authentication policy", role: "booker",
    requestIds: ["Q-1"], dependsOn: [],
    readPaths: ["docs/auth-policy.md", "src/auth.ts", "tests/auth.test.ts"],
    writePaths: ["src/auth.ts", "tests/auth.test.ts"],
    acceptance: ["Implementation matches the approved policy; provide scoped diff and passing authentication-test evidence."],
    reviewTier: "llm", autoAccept: false
  }
] });
```

### 运行要求
- Node.js >= 22.6（与 pi 一致，测试直接用 node 运行 TypeScript）
- CLI / 旧原生子会话需要 `pi` 在 `PATH` 中（或设置 `PI_BIN=/path/to/pi`）。pi-web 新子会话使用宿主工具，不依赖另一个 CLI 进程。
- pi-web 子会话采用宿主的资源加载设置；角色提示、允许工具与任务写入范围仍由 team 强制约束。每角色的 CLI 发现开关（skills/MCP/extensions/context）仅适用于原生进程，不宣称宿主工具支持这些参数。
- `~/.pi/agent/team.json` 中 `roles.*.model` 需改为**本机已配置**的模型（默认模板里的模型名只是示例）

---

## 🚀 跨机器一键安装

### 方式 1：远程一键安装（推荐，无需克隆代码）
在目标机器的终端中运行：
```bash
curl -fsSL https://raw.githubusercontent.com/viosonlee/pi-suns-teams/main/install.sh | bash
```
> 仓库需为 **public**（raw.githubusercontent.com 不支持私有仓库匿名下载）；私有仓库请用方式 2。fork 后可用 `PI_TEAMS_REPO=<owner>/pi-suns-teams` 指定来源。

### 方式 2：Git Clone 本地安装（适合开发者）
```bash
git clone https://github.com/viosonlee/pi-suns-teams.git
cd pi-suns-teams
./install.sh
```
> **开发者提示**：支持符号链接模式 `./install.sh --symlink`，修改本地仓库文件即可实时在 `pi` 中生效，无需反复拷贝。

### 配置保护机制
安装脚本具有**绝对配置保护**：
- 如果目标机器已有 `~/.pi/agent/team.json`，安装脚本**绝对不会覆盖**你的自定义模型配置，只会创建 `team.default.json` 供对比参考。

---

## 🛠️ 交互命令速查（在 pi 对话框中输入）

### 工作流启停与状态
- `/team on` — 启用团队多 Agent 调度模式
- `/team off` — 退出团队工作流
- `/team status` — 查看当前运行状态、调度中子会话与任务账本进度
- `/team mode [standard|economy|strict]` — 切换工作流模式

### 目标推进与长循环（Goal Loop）
- `/team goal <总目标描述>` — 登记长期总目标并启动主控自主推进循环
- `/team goal status` — 查看当前目标完成度与主控审核轮次
- `/team goal stop` — 暂停推进（保留当前所有未完成工单）
- `/team goal resume` — 恢复推进

### 任务队列管理（Tasks）
- `/team tasks` — 查看任务账本（就绪 / 运行中 / 待验收）
- `/team tasks move <任务ID> front|tail|before <目标ID>|after <目标ID>` — 工单优先级插队
- `/team tasks archive` — 查看已验收或归档的历史工单与证据
- `/team dispatch` — 手动触发一次调度派发

### 模型与思考分配（Models）
- `/team model` — 查看当前 5 个角色的模型与思考深度
- `/team model list [关键词]` — 模糊搜索本地可用大模型列表（快捷命令：`/models`）
- `/team model <角色> <模型ID> [思考级别]` — 一键调配指定角色的模型与思考（如 `/team model bridges deepseek-v3.1 high`）
- `/team model <角色> thinking <级别>` — 仅调整角色的思考深度（`off|low|medium|high|xhigh|max`）

### 维护与在线更新
- `/team check-update` — 联网检查 GitHub 仓库最新发布版本
- `/team update` — 在线拉取最新核心文件并完成安全热升级
- `/team reconcile [子会话ID]` — 对账并恢复中断掉线的子任务结果
- `/team gc` — 手动触发历史已结束子会话的物理归档

---

## ⚙️ 模型配置与自定义（`~/.pi/agent/team.json`）

`team.json` 掌控各角色的默认底模与备选容灾梯队：
```json
{
  "defaultEnabled": false,
  "defaultMode": "standard",
  "mainModelPolicy": "preserve",
  "roles": {
    "cp": {
      "label": "Chris Paul",
      "model": "your-provider/gpt-4o",
      "maxCalls": 0
    },
    "booker": {
      "label": "Devin Booker",
      "model": "your-provider/claude-3-7-sonnet",
      "maxCalls": 0
    },
    "bridges": {
      "label": "Mikal Bridges",
      "model": "your-provider/deepseek-v3",
      "maxCalls": 0
    },
    "ayton": {
      "label": "Deandre Ayton",
      "model": "your-provider/deepseek-v3",
      "maxCalls": 0
    },
    "cameron": {
      "label": "Cameron Johnson",
      "model": "your-provider/deepseek-v3",
      "maxCalls": 0
    }
  },
  "fallbacks": {
    "cp": ["backup-provider/gpt-4o", "backup-provider/deepseek-r1"],
    "booker": ["backup-provider/claude-3-7-sonnet"],
    "bridges": ["backup-provider/deepseek-v3"]
  }
}
```

---

## 🗃️ 会话持久化与安全瘦身

长跑任务的重复回执不再反复写入完整执行证据；子会话租约只保存权限/生命周期字段，完整账本通过带校验、归属和分支绑定的侧文件引用恢复。旧会话可先生成**逐条无损验证的备份与候选副本**，消息、分支、审核身份和原任务不会因瘦身而被丢弃。

详见 [会话持久化、离线 SDK 重开验证与维护边界](docs/SESSION_PERSISTENCE.md)。离线工具不会安装插件、替换原会话或重启服务；真正替换前必须验证可继续原任务，并排除全部写入者和缓存运行时。不要把备份放进 SDK 会自动扫描的会话目录，也不要卸载/删除仍被引用的持久化数据。

## 🔄 升级与卸载

### 检查与升级
- **聊天内升级**：在任一已启用插件的会话中输入 `/team update`。
- **终端升级**：在命令行中直接运行（`--check-only` 只检查，`--force` 强制重装）：
  ```bash
  ~/.pi/agent/bin/pi-teams-update
  ```
- Git 安装会在原仓库 `git pull --ff-only` 后重新安装（保持复制/符号链接模式）；远程安装会下载最新 `install.sh` 执行。升级前自动备份到 `~/.pi/agent/backups/pi-teams-*`。

### 卸载插件
运行随附的卸载脚本（仓库内为 `./uninstall.sh`，远程安装为 `~/.pi/agent/pi-teams-uninstall.sh`）：
```bash
# 卸载核心代码并保留您的 team.json 配置
~/.pi/agent/pi-teams-uninstall.sh

# 彻底清理所有配置与备份
~/.pi/agent/pi-teams-uninstall.sh --purge
```

---

## 🧪 自动化测试验证

仓库内嵌了完善的无依赖纯逻辑测试套件：
```bash
# 运行全部离线测试（不调用真实模型；原生运行器测试使用假 pi 可执行文件）
npm test
# 或分项运行
node tests/test-team.ts
node tests/test-team-native-runner.ts
```

---

## 📄 授权协议

本项目采用 [MIT License](LICENSE) 开源协议。
