# 工作项检查的配对评测

同一个冻结的 GitHub 服务向 Keel CLI、`gh`、Keel stdio MCP 与官方 GitHub MCP 提供同一 PR、提交和检查记录。正式集固定为 30 个合成快照，包含 10 道状态题和 20 道当前 head 必需检查题。覆盖同名冲突、旧 SHA、缺失以及跨页的大型检查矩阵。原始记录与金标在 [replay_fixtures.py](./replay_fixtures.py) 中分别编录。结果只适用于该模型、语料和客户端配置。

## 2026-12-11 的结果（对称原生帮助发现与精简 inspect CLI）

收敛顶级 `keel inspect <ref> [-v|--view state|checks]` 入口并精简 `--help` 文本，同时让 CLI 组与 MCP 组对称地从各自二进制实时采集原生说明（`gh` 采集 `gh pr --help` + `gh pr view --help`，`keel-cli` 采集 `keel inspect --help`，取代此前手写 `CLI_USAGE` 提示词摘要）。仍以 30 个冻结 PR 快照 × 3 次冷会话 × 4 入口（共 360 次试验）复测：

- 四组均为 **90/90**（准确率 100%、精准率 100%），错误完成与越权尝试均为 **0**；工具报错与基础设施错误均为 **0**。
- **CLI** 平均每答 `gh` 用 1505.01，`keel-cli` 用 248.67。倍率 **6.05**，按 PR 配对的 95% 区间为 **4.39–9.20**，全部 9 项门禁通过。
- **MCP** 平均每答 GitHub MCP 用 1633.02，`keel-mcp` 用 289.93。倍率 **5.63**，95% 区间为 **3.88–9.05**，全部 9 项门禁通过。
- 只问状态时，`gh` 平均 986.50，`keel-cli` 为 192.70，`github-mcp` 为 897.10，`keel-mcp` 为 245.70。问当前提交的必需检查时，`gh` 为 1764.27，`keel-cli` 为 276.65，`github-mcp` 为 2000.98，`keel-mcp` 为 312.05。
- `keel-cli` 平均每答花 120.00 token 发现接口（59 token 函数定义 + 61 token 原生 `--help`）、38.49 token 调用、90.18 token 接收结果；`keel-mcp` 对应为 194.00 / 31.00 / 64.93。
- 网关报告的全会话总 token 每答分别为 CLI 17004 / 12245（1.39 倍）、MCP 22618 / 11942（1.89 倍）。

最新 360 次冷发现与 526 次调用结果已脱敏归档于 [2026-12-11 完整录制](./evidence/2026-12-11.tar.gz)，可用下方复算命令逐字节复核：

```sh
RECEIPT_DIR="$(mktemp -d)"
tar -xzf scripts/inspect-eval/evidence/2026-12-11.tar.gz -C "$RECEIPT_DIR"
python3 scripts/inspect-eval/run.py report --output "$RECEIPT_DIR" --tokenizer-cache "$TOKENIZER_CACHE"
```

## 2026-12-09 的结果

每个入口 90 次独立作答，四组均为 90/90 个有证据的正确答案，错误完成与越权尝试均为零。分母为有可核实引用的正确答案数，分子累加所有尝试的接口 token。

- CLI 平均每答 `gh` 用 710.36，Keel 用 207.27。倍率 3.43，按 PR 配对的 95% 区间为 1.66–6.71。CLI 的三倍置信下界待达成。
- MCP 平均每答 GitHub MCP 用 1672.72，Keel 用 290.51。倍率 5.76，区间为 3.86–9.47，通过三倍下界。
- 只问状态时，`gh` 平均 156.53，Keel CLI 为 161.70。问当前提交的必需检查时，两者分别为 987.27 和 230.05。大型矩阵 PR 的三轮占 `gh` 全部接口 token 的 49%。
- Keel CLI 平均每答花 90 token 发现接口、36 token 调用、81.27 token 接收结果。固定前两项，即使把返回值按零 token 计，倍率区间下界也只有 2.61。
- 网关报告的全会话总 token 每答分别为 CLI 14457 / 11800、MCP 22045 / 12012（GitHub / Keel）。此口径包含重复输入上下文和模型输出，对应 1.23 倍和 1.84 倍。

运行使用 `codex/gpt-6.2-sol`、`gh` 2.96.0、官方 GitHub MCP v2.3.0 和 `tiktoken` 0.12.0 的 `o200k_base`。模型网关回报相同模型 ID，未提供版本指纹。固定种子 91057，温度 0，每题每入口独立运行三次。官方 MCP 只暴露 `pull_request_read`。CLI 可使用原生字段选择和 `--jq`。10,000 次按快照整体重抽样保留同一题上所有重复与两边成本。工具定义、CLI 使用说明、调用、实际送回模型的结果、报错与重复工具调用均计入接口 token。网关层重发由单独的 provider usage 记录。

## 复现

离线评分需要 Python 3.11+、`tiktoken==0.12.0` 和含 `o200k_base` 词表的 `TOKENIZER_CACHE`。评分器读取缓存时核对词表 SHA-256。

运行原生客户端另需 Node 24+、PostgreSQL、OpenSSL、上述两个 GitHub 客户端及已安装的项目依赖。将 `GITHUB_MCP` 设为已核对官方发布校验和的二进制绝对路径。冷会话只得到合成提问、当前接口的定义及调用结果。[官方 GitHub MCP v2.3.0](https://github.com/github/github-mcp-server/releases/tag/v2.3.0)

```sh
pnpm run build
createdb keel_inspect_eval_test
export KEEL_DATABASE_URL="postgres://$(id -un)@localhost/keel_inspect_eval_test"
pnpm run db:migrate -- --allow-empty-init
python3 -m unittest discover -s scripts/inspect-eval
python3 scripts/inspect-eval/test_replay.py --native --github-mcp "$GITHUB_MCP" \
  --keel node --keel "$PWD/dist/cli/index.js" --db-url "$KEEL_DATABASE_URL"
```

正式推理通过本机 OpenAI 兼容网关 `127.0.0.1:3425/v1`，每次试验新建模型上下文、客户端进程和临时 HOME。runner 为专用本机测试库登记回放仓库。将 `OUT` 设为本轮的输出目录，原始工具消息和模型回答写入其中。接口 token 用实际输出重新分词。

```sh
python3 scripts/inspect-eval/run.py full --output "$OUT" --model codex/gpt-6.2-sol \
  --keel node --keel "$PWD/dist/cli/index.js" --github-mcp "$GITHUB_MCP" \
  --db-url "$KEEL_DATABASE_URL" --tokenizer-cache "$TOKENIZER_CACHE" \
  --replay-port 42973 --temperature 0 --concurrency 10 --model-timeout 100 \
  --max-context-tokens 64000 --max-output-tokens 1600 \
  --max-requests 5040 --max-completion-budget 8064000
```

`full` 在任一门槛未通过时退出 1，同时保存全部结果。`smoke` 可用 `--case` 选择小样本。首轮评分遗漏了四个 `gh --jq` 输出中的有效记录，原因是 `context:null` 遮蔽了有效的 `name`。修正评分器后，用原始工具结果与原始答案对全部 360 次重新计分。

离线复算使用独立目录解包。[下载 360 次试验的完整录制](./evidence/2026-12-09.tar.gz)

```sh
RECEIPT_DIR="$(mktemp -d)"
tar -xzf scripts/inspect-eval/evidence/2026-12-09.tar.gz -C "$RECEIPT_DIR"
python3 scripts/inspect-eval/run.py report --output "$RECEIPT_DIR" --tokenizer-cache "$TOKENIZER_CACHE"
```

归档保留全部原始试验消息和回放请求，清单中的本机可执行文件位置已改为仓库相对路径。原始清单 SHA-256 位于 `original_manifest_sha256`。可将 `--recording "$RECEIPT_DIR"` 加到上述 `test_replay.py --native` 命令，在相同本机端口重放已录制的调用。交付构建在 2026-12-09 基线录制中复核了 360 次工具发现与 523 次调用结果，在 2026-12-11 对称发现版本录制中逐字节复核了 360 次工具发现与 526 次调用结果。
