# 子会话退役与 MCP 运行时回收

### 子会话自动退役（释放 pi-web 内存）

`autoRetireChildSessions` 默认 `true`。任务验收为 `done`，或确认停止后被取消/替代时，父会话自动尝试退役；后台每 5 秒继续分批处理，父会话结束本轮运行前也会检查。只有同一子会话的所有任务引用，以及关联审查链都已关闭时才会删除。失败、待验收、待审查、准备重试、活跃租约、固定（pinned）、身份或运行状态不明的子会话保留。退役后的会话不能恢复或复用；后续工作请新增任务和子会话。账本中的验收结果、证据和独立报告文件保留。

退役通过 pi-web 正式生命周期接口执行：先关闭运行时并短暂归档，再立即永久删除，成功后清除 pi-teams 的完成结果缓存。正常完成不留下归档副本；中途失败会留下带阶段记录的待恢复项，下次先核实当前状态再继续。磁盘 GC 本身无法释放宿主运行时；启用退役时，账本中已标记为 hosted 的子会话交由退役机制管理。未挂接 companion 时会明确显示延后原因，不会退回直接删除运行中的会话文件。

此功能需要在**运行目标 sessiond 的机器上**安装并启用仓库附带的服务端 companion（要求支持 server plugin API v5、catalog v1 与 session lifecycle v2 的 pi-web）：

```bash
# 在仓库目录中执行；通过 install.sh 安装时也会准备对应目录
pi install /absolute/path/to/pi-teams/pi-web-retirement
# 脚本安装后的等价路径：pi install ~/.pi/agent/pi-teams-retirement
```

在 pi-web 的 Pi packages / PI WEB plugins 设置中确认 `pi-teams-retirement` 已启用，待活跃任务可安全中断时重启目标 sessiond，并重新加载父会话扩展。安装脚本不会自动重启 daemon；仅 `/reload` 不会启用新的服务端插件。随后用 `/team retire --dry-run` 检查，再用 `/team retire` 处理已有的已关闭子会话。新任务关闭后自动处理，无需逐个清理。将 `team.json` 中的 `autoRetireChildSessions` 设为 `false` 可关闭自动退役，手动命令仍可使用。

`autoCloseChildRuntimes` 默认 `true`：父会话已接收本次交付、确认执行租约结束且宿主状态为 idle 时，自动卸载该子会话的运行时，让 `session_shutdown` 关闭它持有的 Playwright 等 MCP。保存的会话与报告仍可用于 `Agent resume`，恢复时重新连接 MCP。固定会话、正在执行或状态不明的会话保留；不会根据进程名批量杀进程。此功能不要求任务已验收，因而待审查、待返工阶段也能释放运行资源。托管启动接口仍不支持传递 `mcp: off`，仅收窄工具列表不会阻止 MCP 建连；本版本通过已交付运行时卸载回收，不声称已经实现宿主的按角色延迟启动。

父会话继续使用 v1.4.1 的有界侧存储与紧凑租约；完整恢复步骤见 [SESSION_PERSISTENCE.md](SESSION_PERSISTENCE.md)。已有会话不会随升级自动变小，JSONL 与关联侧存储需要一起保留。

卸载 companion 请通过 Pi packages 移除对应本地包；`uninstall.sh` 不改写包设置，也不重启 daemon。

