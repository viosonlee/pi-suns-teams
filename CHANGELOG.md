# Changelog

## Unreleased — TUI 子エージェント監視

- 読み取り専用の `/team agents` 一覧・詳細、`--watch` widget、`--json` を追加。
- attempt に紐づく有界な Native telemetry と、モデル・活動・待ち時間・繰り返し・終了未対帳の観測表示を追加。runner が確認した終了コードは短期 runtime cache の退避後も snapshot に保持します。
- Pi TUI PTY 検証に隔離 provider 設定を追加し、初回ログイン画面が入力を遮る環境でも再現可能にする。
- 実行中セッションを再起動・移行せず、公開／インストール手順は別途行う。

検証: `npm test`（63/63 ファイル）、Native CLI と TUI PTY の隔離実行。

## v1.4.5 — 関連タスク単位の Phase Gate 審査

- 共通の feature、interface、acceptance loop を持つ関連タスクを一つの Phase Gate にまとめ、統合結果を一度審査する。
- integration と必要な QA 前提タスクも Gate に含め、レビューの循環待ちを防ぐ。
- 独立したグループは個別の Gate で進め、グループの完了後すぐに審査できるよう、親と各ロールの指示を更新する。
- request ID やファイル数だけでグループを作らず、単独の高リスク作業は個別 reviewer を使う。明示要求・既存義務・根拠ある早期 safety/contract 審査は維持する。
- Gate の独立進行と新しい routing 指示を検証する回帰ケースを追加する。

検証: `npm test`（61/61 ファイル）、`git diff --check`。

## v1.4.4 — Quick Path と Full Teams の二経路化

- 小さく明確で低リスクな作業は、親セッションが直接処理するか Booker 一人に委任できる。scout、完全な Q/W グラフ、CP 子セッション、各ラウンドの `team_goal` を必須にしない。
- Booker と Bridges の低リスク作業は既定で独立 CP レビューを省略する。成果物は `reported` に保ち、証拠確認後に親セッションが受け入れる。
- `riskTier: "high"` と `crossModule: true` は免除や決定的自動受け入れより優先し、独立レビューを要求する。Full Teams では Phase Gate に実装スライスを束ね、統合結果を CP が一度レビューする。
- `workflowMode`、`riskTier`、`crossModule`、`routingReason` を任意の台帳メタデータとして追加した。既存台帳でフィールドが欠けていても読み込みできる。
- `reviewTier: "advisory"` の非ブロッキング動作、明示的な `llm` / `reviewerRole` の要求、既存レビュー義務、決定的受け入れの証拠条件を維持する。

検証: `npm test` と `git diff --check`。

## v1.4.3 — 修复 companion 导致 Pi CLI 启动失败

- retirement companion 显式声明 `pi.extensions: []`，防止 Pi CLI 将 server-only 目录当成普通扩展加载。保留 pi-web server 插件声明和生命周期实现。
- 安装器会随更新覆盖修复后的包声明；无需移除 companion、修改用户包列表或重启正在运行的 daemon。
- 新增包资源声明回归检查；另以真实 SDK 包解析器与真实 Pi CLI 启动验证。

## v1.4.2 — 子会话永久退役与 MCP 运行时回收

- 新增可选 PI WEB server API v5 companion，使用 catalog v1 / session lifecycle v2 正式接口；不访问宿主私有路由，不按进程名杀进程。
- `autoCloseChildRuntimes` 默认 true：父会话收到精确 run 的交付且宿主确认 idle 后卸载运行时，触发 MCP shutdown；保存的会话、报告与证据仍可恢复返工。
- `autoRetireChildSessions` 默认 true：全部会话引用及关联审查链已关闭，且没有活跃租约、工具调用或固定保护时，短暂归档后永久删除；失败/待验收/可能重试的会话保留。
- 退役阶段持久化并在真实 SDK 上执行 journal durability barrier；接受后抛错、删除中断及重载先核对宿主状态再恢复，不虚报完成。
- 永久退役后阻止恢复/重新派发旧会话；清理完成结果缓存。每轮最多 8 个候选并轮转，避免固定会话阻塞其他回收。
- `/team runtimes [--dry-run]`、`/team retire [--dry-run]` 提供人工检查与触发入口；companion 不可用时明确延后，避免磁盘 GC 绕过宿主关闭流程。
- 安装器准备 companion 文件但不自动注册/重启 daemon；保留所有已有配置及 v1.4.1 恢复数据。
- Hosted spawn 仍无法传入 `mcp: off`；本版实现交付后的运行时回收，不宣称按角色阻止 MCP 启动。
- 基于 v1.4.1 集成，保留已发布的侧存储、去重租约、无损压缩/SDK 重开证明、Gate 与依赖安全门禁。

验证：61/61 离线测试文件通过，含新增退役/中断恢复、固定与忙碌保护、运行时卸载后恢复、轮转回收契约；真实 SDK stdio MCP shutdown 已单独验证。未对运行中的用户会话执行自动维护或 daemon 重启。

## v1.4.1 — 有界持久化与无损会话恢复

本版本针对长 Team 任务反复向会话 JSONL 追加完整租约/账本的膨胀问题，
合并三个已独立审核的实施提交：

- `aa89f18`：重复报告/观测幂等接收、完整报告与结构化证据保留、紧凑租约投影及派发失败补偿。
- `e8a3d39`：带所有者/分支绑定和校验和的不可变侧存储、小型状态/租约/运行引用、失败关闭及真实持久化派发屏障。
- `3daf33c`：精确保留旧事件的离线候选生成、真实 SDK 重开/继续证明和有界旧增量回放。

### 新任务的存储增长

- 只有提取时间变化的重复报告不再反复刷新整个账本；有序命令观测、退出证明、当前指纹与审核身份仍完整校验。
- 子租约保存执行身份、权限范围和必要生命周期字段，不复制报告正文、执行证据数组与简报历史。
- 会话仅追加小型 `team-state-ref`、`team-child-lease-ref`、`team-run-ref`；完整数据存于私有 `team-persistence-v2/SESSION_ID/` 的内容寻址对象中。
- 每个引用绑定所有者、原始分支锚点与内容校验；缺失、损坏、错所有者时停止写入/派发/清理，不回落为新账本。
- 只在证明没有子进程启动时补偿派发预留；已接受或不确定尝试保留身份和写锁。
- 不新增依赖，不自动 GC 侧存储；安装/卸载不会删除恢复数据。

### 已有大文件的无损候选与验收

- 离线工具创建 fsync 后的完整备份和独立候选，不提供自动 apply/replace，也不调用 sessiond、模型或设备。
- 旧 snapshot/delta/lease/run 使用不同类型精确归档；不删心跳、不伪造最新 snapshot、不给旧 scope-only 租约编造 run ID。
- 每个原节点的 ID、parent、timestamp、分支及非 Team 对话/ACP 数据保留；按真实落盘候选逐行解码验证，而非只比较写入前对象。
- 原文件漂移、部分行、非法 UTF-8、重复 ID、悬空 parent、不安全路径和引用损坏一律拒绝。
- 公共 SDK 验证全部节点、原任务状态和全局租约；继续消息仅写入独立私有 fork，并再次重开验证，绝不把旧业务任务标为完成。
- 旧回放只在私有、独占的恢复状态中应用增量；公开 `applyStateDelta` 仍深复制。差分契约与真实原文件的纯回放哈希确认等价。
- 两份真实样本的全部 8 个当前/叶子/分叉边界通过 SDK 证明；SDK 全量测试使用独立 256 MiB old-space 预算，另有 128 MiB 成功样本。**不宣称全部 128 MiB 通过，也不修改服务堆设置。**

### 验证与应用边界

- 全量离线回归：**60/60 测试文件通过**；新增三套持久化/租约/无损恢复契约，恢复契约包含 31 项断言场景。
- 保留租约、陈旧指纹、审核 epoch/nonce、真实命令观测、uncertain 写锁、增量义务与安全清理不变量。
- 已有会话不会因升级自动瘦身。应用前需新读取器、完整恢复单元、已停止/释放的旧写入者、当前源签名、明确维护授权和可回滚的同路径验证。
- JSONL 与全部引用对象必须一起保留/迁移；候选变小不等于删除历史数据，也不代表运行中的服务已完成切换。
- 操作步骤与安全限制见 [SESSION_PERSISTENCE.md](docs/SESSION_PERSISTENCE.md)。

## v1.4.0 — Williams 总控、阶段审核与低噪声报告

本版本基于 v1.3.3，合并两个已独立审核的实施提交：

- `9bacf47`：报告预算、审核 SSOT、advisory 状态修复、返工刹车、Schema/配置及角色规则。
- `7c7af61`：Phase Gate、双态依赖、静态契约、传输能力矩阵及安全加固。

### 报告与上下文预算

| 项目 | v1.3.3 | v1.4.0 |
|---|---:|---:|
| 账本报告内联 | 6000 字符 | 1800 字符 |
| 完成通知 | 8000 字符 | 1200 字符 |
| 恢复报告正文 | 8000 字符 / 200 行 | 2500 字符 / 80 行 |
| CP 证据摘录 | 4000 字符 | 2000 字符 |

- 完成通知优先保留状态/verdict、路径、机器验收摘要、最多三条要点/阻塞和完整报告指针。
- 完整报告继续持久化到 `team-reports/`；`structuredEvidence` 仍从完整正文与 harness 观测提取。
- 恢复摘要保留头尾；报告保存失败明确提示，不伪造完整证据。

### 审核策略与返工

- 报告接收、自动接受和手动接受统一消费 `decideReviewPolicy()`。
- `advisory` 保持 worker 为 `reported`，兼容恢复历史 `reviewing` 卡态；不复活终态或清除活跃/uncertain 所有权。
- 阻断审核缺少当前有效 PASS 时，手动接受需要非空 reason 并记录 `[MANUAL_REVIEW_WAIVER]`；不能豁免活跃租约、依赖、Gate 或机器 FAIL。
- 默认返工刹车为 `reworkBrakeDefault: 1`、`reworkBrakeExplicit: 2`。在计入本次 REWORK 后判断：普通通道第一次 REWORK 即 blocked，显式审核通道第二次连续 REWORK 即 blocked。Williams 仲裁后才能授予一次性 requeue token。
- 可将阈值配置回旧值 2/4；非法或非正整数回落安全默认。
- 轻量侦察默认由 3 次/120 行调整为 6 次/240 行；fallback 默认值与配置模板对齐。

### Phase Gate 与双态依赖

- 新增 `kind: "gate"`、`gateId`、`gateTaskIds`、`gateCheckCommand`、`gateFixFor`。
- 常规 Gate 切片优先机器验收或 Williams 接受，整阶段只派发一个严格只读 CP；显式审核与既有义务仍阻断。
- Gate 汇总全部 AC、集成文件指纹、报告、真实命令退出码与 scoped diff，完整 manifest 落盘。外部 accepted 下游及最终收口不能绕过 Gate PASS。
- Gate REWORK 必须点名切片，追加定向修复任务而非重开已接受切片；REWORK/ESCALATE 可由 Williams 仲裁后以新 epoch/nonce 重开。
- 旧字符串依赖仍等价于 `accepted`；新增 `{ taskId, mode: "artifact_ready" }`。
- 弱依赖只授权可逆文件编写/只读分析，不授权 shell、网络、MCP、构建、部署、设备、审核、worktree 或共享独占资源。执行验证必须另建 accepted-edge 任务。
- 发布时冻结输入版本、报告 SHA、文件 SHA/mtime 与全部写域指纹；上游或输出漂移使未接受产物失效。活跃/uncertain 尝试必须先确认终止，不能抢先重派。
- 最终接受必须等上游/Gate 已接受且输入、输出未漂移；pending PASS 同样检查当前真实指纹。
- `enableArtifactReadyDep` 默认 true，false 退回强依赖启动时机但保留已经获取的输入 pins。

### 契约、工具与角色协议

- 新 Gate/弱依赖图要求 `.pi-team/TASK_CONTRACT.md`，不超过 40 行，包含 Goal、Non-Goals、Invariants & Interfaces、Final Verification Commands；工作和审核 brief 注入路径及不超过 1200 字符摘要。
- 公开 `team_tasks` Schema 暴露只读、快照、资源、隔离、侦察、Gate、弱依赖及 amendment publish/deliverables 等字段。
- amend 重新检查产物覆盖、目录锁、scope 和依赖循环，使用原子草稿提交。
- Williams 是唯一总控；CP 是独立裁判。Solo/轻委派/完整 Teams 按风险和真实并行价值路由，不按文件数量机械拆碎。
- CP diff-first，仅范围内 P0/P1 允许阻断，风格建议进入 ADVISORY；证据不足为 INCOMPLETE，不虚构 PASS。
- 显式 `TransportCapabilities`：Hosted 无 worktree/custom cwd/bwrap，同文件写串行；Native 能力和只读隔离按实际运行态展示。

### 保留并加固的可靠性不变量

- 派发前落盘租约与执行身份；审核绑定当前 delivery、指纹、attempt、epoch 和 nonce。
- uncertain 可释放运行槽但保持写锁；失效传播不删除活跃所有权。
- 确定性验收只认 harness 真实退出码与当前尝试的新鲜产物。
- worktree 交付证明绑定真实 commit blob、冻结字节及仓库身份；证明不是强删许可，既有安全 GC 不变。
- 重复探测旧报告不能重新冻结后来修改的代码。
- 增量账本保留旧义务、已接受交付和历史，Gate/对象依赖不能静默绕过收口。

### 验证

- `npm test`：57/57 离线测试文件通过。
- 新增 `tests/test-team-v140-ssot-and-budgets.ts`：14 个契约用例。
- 新增 `tests/test-team-v140-gate-and-deps.ts`：38 个契约用例。
- 调整 14 个既有测试文件，保留安全断言；最终独立只读复审 PASS。
- 无新增第三方依赖；Node.js 要求仍为 >=22.6。
- 尚未完成真实任务 A/B，不宣称实测 Token、墙钟或质量收益。

### 升级与回滚注意事项

- 发布仅更新仓库及版本标签，不自动覆盖本机安装、模型配置或运行中会话。结束或明确停止旧团队尝试后再更新，并用新会话加载新版。
- 安装脚本继续保护已有 `~/.pi/agent/team.json`；新配置默认以 `config/team.default.json` 为准，旧自定义阈值不会被强制覆盖。
- 新引擎兼容旧普通账本；不代表旧引擎能无损读取已经写入 Gate/对象依赖的新账本。
- 若回退到 v1.3.3，应先确认没有活跃/uncertain 尝试，再完成或迁移新图，或恢复匹配旧引擎的账本备份。仅关闭弱依赖开关不删除 Gate 或固定输入。

更早版本历史见 [README.md](README.md)。
