# 配置与开发参考

## 配置字段

个人配置位于 `$DSH_HOME/slash-commands.json`，默认路径为 `~/.dsh/slash-commands.json`。项目配置位于会话工作目录下的 `.dsh/slash-commands.json`，二者结构相同。

| 字段 | 说明 |
| --- | --- |
| `name` | 命令名称，不含 `/`；匹配 `^[a-z][a-z0-9_-]*$` |
| `aliases` | 可选别名数组，与命令名称共用命名空间 |
| `description` | 必填说明，显示在设置页和命令菜单中 |
| `type` | `prompt`、`exec` 或 `alias` |
| `prompt` | Prompt 类型的模板内容 |
| `command` | Shell 类型的 Bash 脚本 |
| `target` | 转发目标，例如 `/compact`；可附带固定参数 |
| `cwd` | Shell 工作目录，默认为 `workspace`，也可指定绝对路径 |
| `timeoutMs` | Shell 超时，默认 `30000`，取值 `1–600000` 毫秒 |
| `passEnv` | 允许传入 Shell 的密钥类环境变量名称数组，例如 `["GH_TOKEN"]` |

### 参数处理

- Prompt、转发：`$ARGUMENTS` 替换为命令后的完整参数。未使用占位符时，Prompt 以空行追加参数，转发以空格追加参数。
- Shell：`$ARGUMENTS` 为完整参数；`$1`、`$2`、`"$@"` 对应按空白拆分的参数。引号保留为普通字符，不作为分组语法。
- Shell 参数以变量传入，不直接拼接进脚本。脚本自身使用 `eval` 等二次解释方式时，应由配置者负责审查。

## 保存、冲突与历史

- 已被宿主或其他插件占用的入口会跳过，其余入口正常注册；配置内部重复名称属于校验错误。
- 保存与热更新串行处理。多窗口修改通过内容版本检查检测冲突，重新加载后保留编辑草稿。
- 手改文件出现解析、校验或注册异常时，保留上一份可用配置。非命名冲突的保存异常会回滚注册。
- 工作目录解析失败时终止执行，不回退到宿主进程目录。
- 输出展示上限为 16KB，按 UTF-8 字符边界保留头尾。标准输出或标准错误超过 4MB 时停止捕获，尾部仅指已经捕获的内容。
- 在 POSIX 系统上，超时、取消或输出超限会终止本次 Shell 的进程组。超时显示为 `timeout(SIGKILL)`。

新的执行记录在 `$DSH_HOME/slash-command-snapshots/` 保存最小展示快照，以真实 `sessionId` 和 `commandId` 关联。快照不包含脚本、Prompt、参数或输出副本。配置改名或更改类型不影响既有快照；旧记录、快照缺失或读取失败时使用宿主原始展示。快照不自动清理，也不随宿主会话导出自动迁移。

## 项目命令

项目命令默认停用。设置页选择活动会话，读取并检查配置后启用，仅对该会话生效。

优先级为 **宿主及个人命令 > 项目命令**。启用时会核对读取时的工作目录与文件内容。已启用的配置在检测到这些信息或宿主命令注册状态变化后需要重新确认。启用状态不跨宿主重启保留。

## HTTP 接口

接口沿用宿主认证，仅向具备相应访问权限的连接开放。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/dsh-slash-command/read` | 返回配置、`revision`、逐命令状态及校验错误 |
| `POST /api/dsh-slash-command/save` | 提交 `{commands, revision}`；缺版本返回 428，过期返回 409 |
| `GET /api/dsh-slash-command/project?sessionId=…` | 读取指定活动会话的项目配置 |
| `POST /api/dsh-slash-command/project/enable` | 提交 `{sessionId, revision}` 启用项目命令 |
| `POST /api/dsh-slash-command/project/disable` | 提交 `{sessionId}` 停用项目命令，返回 `{ok: true, enabled: false}`。再次启用前需读取配置 |
| `GET /api/dsh-slash-command/snapshot?commandId=…` | 读取展示快照；有歧义时需同时提供 `sessionId` |

配置文件无需写入 `revision`。版本检查协调本插件的保存请求，不提供跨进程文件锁。

## 开发与验证

建议使用与目标 DSH 宿主一致的 Node.js 版本。宿主兼容性须分别验证，不应仅依据插件的 `engines.node` 判断。

```sh
pnpm install
pnpm build
pnpm test

# 浏览器交互测试，使用隔离的示例数据
pnpm exec playwright install chromium
pnpm test:browser

# 重新生成 README 的浅色截图
node scripts/screenshots.mjs

# 可选：验证真实宿主的命令执行与会话作用域
DSH_HOST_CHECKOUT=/opt/deepseek-harness node --test test/host-runtime.mjs
```

使用已有 Chromium 时可设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE`。浏览器测试截图输出到 `artifacts/audit/`；文档截图输出到 `docs/images/`。两者均使用实际组件，不修改真实用户配置。

发布流程见 [RELEASING](<../RELEASING.md>)。
