# 命令说明

本文档整理当前 `feishu-codex-bridger` 支持的主要命令，以及它们各自的作用。

## 基础命令

### `/ping`
- 用途：检查 bot 是否在线。
- 返回：`pong`

### `/help`
- 用途：查看当前可用命令列表。

### `/status`
- 用途：查看当前运行状态。
- 当前返回格式示例：

```text
Project       : work
Workdir       : /Users/yourname/Documents/work/project-a
Model         : fast (gpt-5.4-mini, low)
ExecMode      : unsafe
Thread        : 019d...
Thread Status : idle
```

- 字段说明：
  - `Project`：当前项目名
  - `Workdir`：当前工作目录
  - `Model`：当前模型档位和实际 `model/effort`
  - `ExecMode`：当前执行权限档位
  - `Thread`：当前绑定的 thread id
  - `Thread Status`：当前 thread 状态

- `Thread Status` 使用官方状态值：
  - `notLoaded`
    - 当前没有绑定 thread
  - `idle`
    - 当前有 thread，但没有任务在跑
  - `active`
    - 当前有 thread，且当前正在跑一条 turn
  - `systemError`
    - 当前 runtime 出现内部错误，需要恢复

- 当 `Thread Status : notLoaded` 时，会额外显示 `Thread Next`：
  - `start a new thread`
  - 或 `resume <threadId>`
  - 或 `start a new thread (no historical thread found)`

### `/health`
- 用途：查看当前 Codex app-server 健康状态。
- 当前返回格式：

```text
Runtime  : running
Process  : alive
Socket   : open
Readyz   : ok
Reason   : ok
```

- 字段说明：
  - `Runtime`：当前是否存在可用 runtime
  - `Process`：app-server 进程是否存活
  - `Socket`：本地 websocket 是否打开
  - `Readyz`：`readyz` 检查是否通过
  - `Reason`：健康检查结果原因

## 项目与配置命令

### `/use <name>`
- 用途：切换当前项目。
- 项目列表来自 `projects.yaml -> projects`。
- 切换后：
  - 当前 `workdir` 会切到目标项目目录
  - 当前 Codex 热会话会被 reset，避免跨项目污染

示例：
```text
/use work
```

### `/model <name>`
- 用途：切换当前模型档位。
- 模型档位来自 `projects.yaml -> modelProfiles`。
- 切换后会 reset 当前 Codex session。

示例：
```text
/model fast
/model deep
```

### `/execmode <safe|unsafe>`
- 用途：切换执行权限档位。
- 这是执行权限/审批档位，不是官方文档里 Local / Worktree / Cloud 那类运行模式。
- 可选值：
  - `safe`
  - `unsafe`
- 切换后会 reset 当前 Codex session。

说明：
- `safe`：更保守。
- `unsafe`：权限更大，适合需要更强操作能力的场景。

示例：
```text
/execmode safe
/execmode unsafe
```

补充：
- `/mode <safe|unsafe>` 目前仍可用，但只是兼容别名。
- 后续建议统一使用 `/execmode`。

### `/reset`
- 用途：重启整个 bridge 进程。
- 效果接近重新执行一次 `npm start`。
- 当前实现由 bot 窗口内的 supervisor 原地拉起新的 Node 进程，不依赖 watchdog 兜底。

## 文件查看命令

### `/ls`
- 用途：查看当前工作目录下前 20 个文件或目录名。

### `/tree`
- 用途：查看当前工作目录顶层摘要。
- 会区分文件和目录。

### `/read <path>`
- 用途：读取当前项目目录内的某个文件。
- 限制：
  - 只能读取当前项目 `workdir` 里的文件
  - 不能越界读取项目外文件

示例：
```text
/read README.md
/read src/index.ts
```

## Codex 对话命令

### 普通文本
- 不以 `/` 开头的普通文本，默认按 Codex 输入处理。
- 少于 5 个字符时不会执行，会提示输入过短。

### `/codex <prompt>`
- 用途：显式发起一次 Codex 请求。
- 当前仍保留，主要用于兼容和显式调用。

示例：
```text
/codex 帮我解释当前项目结构
```

### `/cancel`
- 用途：中断当前正在运行的 Codex 任务。
- 当前行为：
  - 只中断当前 in-flight 的 turn
  - 不会自动清掉后面已经排队的任务

适用场景：
- 某条任务长时间无响应
- 某条任务方向跑偏，需要立刻停止

## Thread 相关命令

### `/threads`
- 用途：查看当前工作目录的历史 Codex thread 列表。
- 默认按当前 `workdir` 过滤。
- 默认包含 `vscode`、`appServer`、`exec` 三类来源。
- 列表按最近活跃时间排序。
- 返回内容通常包括：
  - thread 标题
  - thread id
  - 时间
  - 状态
  - 预览文本

列表顶部会额外显示：

```text
0. start a new thread
```

### `/threads loaded`
- 用途：查看当前 app-server 内存里已加载的 thread 列表。
- 这是“当前 loaded in memory”的列表，不等于全部历史记录。
- 当前正在使用的 thread 会标记为 `(current)`。
- 如果读得到 thread 名字，也会一起显示。

### `/thread <index>`
- 用途：从最近一次 `/threads` 返回的列表里，恢复某一个历史 thread。

示例：
```text
/thread 1
```

注意：
- 依赖最近一次 `/threads` 的结果。
- 如果切了项目，建议先重新执行一次 `/threads`。

### `/thread 0`
- 用途：显式新开一个 thread。

### `/thread new`
- 用途：和 `/thread 0` 相同。
- 也是显式新开一个 thread。

### `/name <title>`
- 用途：给当前 thread 命名或改名。
- 只作用于当前已绑定的 thread。
- 没有当前 thread 时会拒绝执行。

示例：
```text
/name 微信文章整理
/name bugfix follow-up
```

## `projects.yaml` 中的默认行为

当前一些默认行为来自 `projects.yaml`：

- `defaultProject`
  - 启动时默认项目
- `defaultModelProfile`
  - 启动时默认模型档位
- `defaultExecutionMode`
  - 启动时默认执行权限档位
- `defaultThreadStartMode`
  - 没有 warm runtime 时，默认如何选择 thread
  - 可选值：
    - `new`
    - `resume-last`

说明：
- `new`：默认开新 thread
- `resume-last`：默认接上当前 `workdir` 最近一次活跃的 thread

## 当前交互规则总结

1. 同一个 `project + workdir + model + execmode`
- 优先复用热会话

2. 切项目
- 自动 reset 当前项目 session

3. 切模型
- reset 当前项目 session

4. 切执行权限档位
- reset 当前项目 session

5. 手动 `/thread 0` 或 `/thread new`
- 强制开始新 thread

6. 手动 `/thread <index>`
- 显式恢复历史 thread

7. 普通文本
- 默认直接进入 Codex

8. `/cancel`
- 中断当前运行中的 Codex 任务

9. `/reset`
- 重启整个 bridge，而不是只清当前 session
