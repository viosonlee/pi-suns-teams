# Changelog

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
