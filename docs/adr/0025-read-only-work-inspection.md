# ADR-0025 · CLI 与 MCP 共享只读工作项查询

状态为 Accepted。决策记录于 [#433](https://github.com/jionpz/keel/issues/433)。

调用方可能只有一个 Issue 或 PR 链接。分别查询工作流、ticket、PR 和检查，会让每个客户端重复关联记录，还可能把旧提交的绿灯当成新提交的证据。

由 Control Plane 按仓库与对象身份解析引用，在只读事务中读取 managed 投影，再由 Fact Plane 核实远端 PR 快照。检查绑定到完整 head SHA，读取前后复核 PR。返回的 PR 状态与 managed 交付目标分别描述，多个候选须显式消歧。

CLI 与 MCP 使用同一版本化业务结果。单项查询同时支持 `keel inspect`（与 `-v` 短参数）及 `keel work inspect` 且与 MCP 共享同一实现；队列与经授权的处置保留各自入口。增加视图或调整返回字段时，以相同冻结快照在两个真实入口核实语义一致，并在配对评测中以二进制原生说明（CLI `--help` / MCP `tools/list`）与真实返回字节分别衡量发现、调用与响应的 token 成本。
