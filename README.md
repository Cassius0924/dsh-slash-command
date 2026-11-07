# dsh-slash-command

[![npm](https://img.shields.io/npm/v/dsh-slash-command?color=cb3837&logo=npm)](https://www.npmjs.com/package/dsh-slash-command)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](<LICENSE>)

为 DeepSeek Harness（DSH）提供自定义斜杠命令。将常用提示词、本地脚本和命令转发统一配置，在会话中通过 `/命令名` 调用。

## 功能

| 类型 | 用途 | 调用示例 |
| --- | --- | --- |
| **Prompt** | 展开预设提示词并发送给模型 | `/rv 重点检查错误处理` |
| **Shell** | 在会话工作目录执行脚本，直接显示结果，不触发模型回合 | `/recent 5` |
| **转发** | 调用其他斜杠命令，可附带固定参数 | `/c` → `/compact` |

- **可视化管理**：新增、编辑、复制命令，预览参数展开；配置保存后立即生效。
- **冲突保护**：保留宿主和其他插件的命令，跳过重复入口；逐条显示生效状态与可用别名。
- **编辑保护**：检测多窗口保存冲突，保留未保存草稿；支持 `Ctrl/⌘ + S` 保存、`Esc` 取消。
- **执行反馈**：显示工作目录、耗时和退出状态，支持复制输出；长输出保留开头与结尾。
- **项目配置**：为指定会话启用项目专用命令，不影响个人配置。

![浅色模式下的命令管理界面，包含生效状态与命名冲突提示](<docs/images/commands-light.png>)

*本文截图由实际插件组件在浅色主题下渲染，使用示例配置与输出，不包含私人会话信息。*

## 安装与使用

```sh
dsh plugin --profile web add dsh-slash-command
```

1. 打开 **设置 → 自定义命令**，选择“新增命令”。
2. 填写名称、描述和对应内容，可在“预览参数展开”中检查结果。
3. 保存后，在会话输入框输入 `/命令名` 或别名调用。

Shell 类型依赖 `/bin/bash`。当前开发版本已在 DSH `0.2.2-rc.1` 验证；其他版本建议先检查宿主兼容性。

### 参数预览

Prompt 与转发类型使用 `$ARGUMENTS` 接收完整参数。Shell 类型还可使用 `$1`、`$2`、`"$@"`，按空白拆分参数；引号不参与分组。预览仅展示展开结果，不执行命令。

![Prompt 编辑与参数展开预览](<docs/images/preview-light.png>)

### 执行结果

Shell 结果直接显示在会话中，不经过模型。命令成功但无输出时显示提示；超时、取消、输出超限和启动失败分别标记。

![Shell 命令的输出、工作目录、耗时与退出状态](<docs/images/execution-light.png>)

## 配置示例

个人配置保存在 `$DSH_HOME/slash-commands.json`，默认位置为 `~/.dsh/slash-commands.json`。除设置页外，也可直接编辑配置文件。

```json
{
  "commands": [
    {
      "name": "review-diff",
      "aliases": ["rv"],
      "description": "审查当前 Git 改动",
      "type": "prompt",
      "prompt": "审查 git diff，按严重程度列出问题。重点关注：$ARGUMENTS"
    },
    {
      "name": "recent",
      "description": "查看最近提交",
      "type": "exec",
      "command": "git log --oneline -n \"${1:-5}\""
    },
    {
      "name": "c",
      "description": "压缩上下文",
      "type": "alias",
      "target": "/compact"
    }
  ]
}
```

名称与别名须以小写字母开头，仅包含 `a–z`、`0–9`、`-`、`_`。Shell 默认使用会话工作目录，超时为 30 秒，可在高级选项中调整。

项目配置放在会话工作目录的 `.dsh/slash-commands.json`，格式相同。在设置页选择会话、检查内容并确认后启用。宿主及个人命令优先；项目配置或工作目录变化后需重新确认，启用状态不跨宿主重启保留。

## 使用注意

Shell 以 DSH 进程权限直接运行，不经逐次审批，请仅添加可信脚本。插件会过滤常见密钥环境变量并遮蔽输出中的敏感值，但不提供进程隔离。需要传入特定变量时，可配置 `passEnv`。

草稿仅在当前页面内保留，刷新页面会丢失。新的执行记录使用展示快照维持历史呈现；旧记录或快照缺失时使用宿主原始展示。

## 开发

```sh
pnpm install
pnpm build
pnpm test
```

字段说明、HTTP 接口、浏览器测试及截图生成方法见 [配置与开发参考](<docs/CONFIGURATION.md>)。发布流程见 [RELEASING](<RELEASING.md>)。

## 许可证

[MIT](<LICENSE>)
