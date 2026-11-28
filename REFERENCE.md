# dsh-find 接口与更新记录

日常使用与安装说明见 [README.md](README.md)。本页记录内部实现、HTTP 接口、运行边界和历史版本。

## 架构

插件由 Host 与 Client 两部分组成：

- **Host（`index.js`）**：在 `/dsh-find` 前缀下注册同源 HTTP 路由，注册斜杠命令 `/find-text-ui` 和工具 `find_text`，读写配置文件 `$DSH_HOME/storages/dsh-find/settings.json`。
- **Client（`client.js`）**：挂载到 `shell.overlay`（查找面板）和 `settings.section`（主题设置），在 `document` 捕获阶段拦截 `Ctrl+F` / `⌘F` 与 `Esc`，并通过 DSH 原生会话服务执行跳转与定位。

### 文本搜索流程

- 通过 `ctx.sessionQuery.listSessions()` 获取全部主会话（跳过 `origin === 'subagent'`）。
- 逐会话调用 `filterEvents` 过滤包含关键词的 `user/message`、`assistant/message`、`tool/result` 事件，命中的会话再调用 `readSession` 读取原始事件，按 `reasoning`（思考链）与 `text`（对话文本）拆栏。
- 同一个 `sessionQuery` 实例的搜索共享最多 8 路 `filterEvents` / `readSession` 并发；客户端断开时取消排队任务，已启动的读取须实际结束后再释放槽位，避免连续取消重搜叠加并发。
- 仅对最终保留的会话读取标题快照，并按 `ctx.workspaceRegistry` 补齐工作区信息与归档状态（归档会话排在普通会话之后）。

### 命令桥（`/find-text-ui`）

命令在 Host 侧执行后写入内存队列，Client 侧通过 `GET /dsh-find/pending?since=<seq>` 长轮询（最长挂起 20 秒，丢弃超过 60 秒的旧请求）接收关键词并打开面板，全程不调用模型。

## HTTP 接口

### 健康检查与设置

- `GET /dsh-find/health`：探活并返回当前插件路由、版本号（`version: 8`）、设置及命令/工具注册状态。
- `GET /dsh-find/settings`：返回当前设置及 `saved` 标记（区分未初始化与已保存）。
- `POST /dsh-find/settings`：保存面板主题和各标签页筛选偏好。

### 文本搜索

`GET /dsh-find/search?q=<关键词>&maxChars=420&perSession=3&total=150`

| 参数 | 默认值 | 范围 | 说明 |
| --- | --- | --- | --- |
| `q` | — | ≤ 200 字符 | 搜索关键词（空值返回空结果） |
| `maxChars` | 420 | 120–2000 | 每条命中片段的字数上限 |
| `perSession` | 3 | 1–12 | 每个对话每栏最多返回的命中数 |
| `total` | 150 | 1–400 | 每栏总命中上限（超出时标记截断） |

返回示例：

```jsonc
{
  "query": "...",
  "tookMs": 1291,
  "sessionsScanned": 27,
  "sessionsMatched": 4,
  "counts": { "thinking": 3, "conversation": 3 },
  "truncated": false,
  "truncatedChannels": { "thinking": false, "conversation": false },
  "archivedHits": 4,
  "totalHits": 6,
  "hits": [
    {
      "sessionId": "...",
      "title": "...",
      "workspaceTitle": "插件",
      "archived": true,
      "seq": 412,
      "type": "assistant/message",
      "role": "assistant",
      "channel": "thinking",
      "location": {
        "messageId": "...",
        "turn": 2,
        "step": 1,
        "contentIndex": 0,
        "matchOffset": 18
      },
      "snippet": "...",
      "occurrences": 2,
      "clippedStart": false,
      "clippedEnd": true
    }
  ]
}
```

`location` 用于将命中对应回原消息：`contentIndex` 是原消息 `content` 数组中的块下标，`matchOffset` 是该块文本内首个命中的 UTF-16 偏移。

### 媒体

- `GET /dsh-find/media/tree`：列出工作区与对话目录，不扫描正文。
- `GET /dsh-find/media/session?id=<对话 ID>`：读取单个对话内的图片与视频。
- `GET /dsh-find/media?total=400`：全量扫描媒体（`total` 上限 2000），供“一键展开”使用。
- `GET /dsh-find/media/attachment?sha=<hex>` 与 `GET /dsh-find/media/file?path=<绝对路径>`：回传附件或本机媒体文件，校验 64 位 hex / 媒体扩展名白名单，支持单字节范围请求（`206` / `416`），不存在返回 404，超过 600 MB 返回 413。
- `GET /dsh-find/media/thumbnail?id=<媒体 ID>`：按需生成 PNG 缩略图，带并发、排队与缓存上限。
- `GET /dsh-find/media/reveal?id=<媒体 ID>` / `POST /dsh-find/media/delete?id=<媒体 ID>`：打开文件所在位置或删除本机文件；对话内附件禁止删除（返回 403）。

媒体 ID 登记最多保留 20,000 项，按最近访问或列出的顺序淘汰；淘汰后缩略图、定位和删除接口返回 `404 unknown-media`，重新扫描或重新读取对话可恢复登记。

### 文件

- `GET /dsh-find/files/tree`：列出工作区和对话目录，不扫描正文。
- `GET /dsh-find/files/session?id=<对话 ID>`：读取单个对话的文件记录，返回 `{ items, truncated }`，每段对话最多返回 1000 项。
- `POST /dsh-find/files/reveal?id=<文件 ID>`：仅在 Windows 宿主上打开文件所在目录；浏览器只传宿主下发的文件 ID，不传本地路径。

客户端文件列表按共享滚动容器窗口化，保留总高度，只挂载可见区域、缓冲区及当前焦点行，并按不可变文件数组和筛选组合复用过滤结果；缺少 `ResizeObserver` 或 `requestAnimationFrame` 时自动回退为完整列表。

## 边界说明

- 搜索仅覆盖会话事件（用户消息、助手消息、工具结果），不含工具调用参数（`tool-call`）及压缩摘要之外的隐藏状态。
- 文字级定位要求原内容与界面节点能够唯一对应；遇到多个同类内容块、工具结果或无法安全确认文本时，只定位消息框并提示。
- 连续点击命中项只保留最后一次跳转；定位过程中手动滚动、切换对话、按导航键或重新打开面板会取消定位。
- 媒体页只识别对话附件和文本中的本机 Windows 绝对路径，不列出远程 URL；同一个文件同时由用户和 AI 提及则归为“用户”。
- 文件页只列出上传附件及明确创建、交付或工具产出的记录，仅在聊天文本中提及的路径不入列。
- 已归档对话取消隐藏后可查看结果，但无法直接跳转，需先取消归档。

## 更新日志

### 0.4.5

- 主题切换改为串行队列保存并按修订号校验，防止旧响应或延迟的初始读取覆盖最新选择，同时在首次读取晚于保存失败时也能正确回滚到宿主主题。
- 文本搜索结果改按工作区 ID 或路径分组，同名不同路径的工作区不再合并为同一张卡片。
- 全局 `Esc` 与面板共用逐层关闭逻辑：依次关闭右键菜单、媒体预览和查找面板；同步修正搜索框提示文案。
- 同一 `sessionQuery` 实例的文本搜索共享 8 路 `filterEvents` / `readSession` 并发池，连续取消重搜不再叠加在途读取。
- 媒体 ID 登记上限固定为 20,000 项并按最近使用顺序淘汰（同步清理缩略图缓存），重新浏览可恢复登记。
- 文件列表支持按视窗虚拟滚动并复用每会话过滤结果，支持 `Tab` / `Shift+Tab`、方向键和 `Home` / `End` 键盘导航。
- 重写项目文档，精简 README 并将接口细节和版本记录统一整理到 `REFERENCE.md`。

### 0.4.4

- 文本页在搜索前即显示双栏标题与来源筛选按钮，统一双栏宽度与标题高度。
- 文件页工具栏位置稳定，不再因统计信息尚未加载而左移。
- 三个标签页的“隐藏已归档”与来源按钮相互独立，并跨重启记忆（含文件页“隐藏图片/视频”）。
- 首次使用时三页的“隐藏已归档”与文件页的“隐藏图片/视频”默认勾选，已保存的选择保持不变。
- 设置保存改为串行队列，失败时保留本地选择并支持重试，防止迟到响应覆盖新选择。

### 0.4.3

- 基于原消息与界面节点对应关系改进跳转定位，区分思考链、正文和工具结果。
- 精确定位后对命中词高亮 3 秒，兼顾深浅主题且不改变选区。
- 连续点击只保留最后一次跳转，用户操作可随时取消进行中的定位；无法精确对应时回退到消息框定位并提示。

### 0.4.2

- 图片/视频页新增按需 PNG 缩略图、按行虚拟滚动、视频懒加载及字节范围读取（`206` / `416`）；媒体扫描先去重再限并发检查。
- 文件页批量展开、单点展开与重试共用四路并发队列并合并状态更新。
- 文本搜索支持取消后停止后续读取、单会话满额提前停止、仅查询最终保留会话的标题，切换页签只计算当前可见页签。

### 0.4.1

- 调整图片/视频页的附件不可删除提示文案。

### 0.4.0

- 新增“文件”页，支持按工作区和对话浏览文件、按来源/归档/媒体筛选，并在 Windows 上定位目录。
- 修改关键词时清除旧搜索结果；文件页工具栏调整为单行可横向滚动。
- 拆分用户文档与开发参考文档。

### 0.3.11

- 设置页新增“查找”主题设置（跟随 DSH / 深色 / 浅色），持久化到 `settings.json`，并重排深浅两套主题配色。

### 0.3.10

- 修复深色模式下高亮块、查找按钮与来源徽章的对比度，按 DSH 原生色阶重排面板层次。

### 0.3.9

- 移除消耗 token 的 `/find-text` 文本回复命令，统一走本地 UI 面板，保留 `find_text` 工具。

### 0.3.8

- 为当时的 `/find-text` 结果增加自定义卡片渲染并精简摘要行。

### 0.3.7

- 新增 `find_text` 工具及 `/find-text` 文本回复命令。

### 0.3.6

- `/find-text` 面板命令更名为 `/find-text-ui`。

### 0.3.5

- 图片/视频页新增“一键折叠”。

### 0.3.4

- 图片/视频页支持点击已加载对话收起/展开缩略图。

### 0.3.3

- 修复媒体页右键菜单失效，并新增“另存为…”。

### 0.3.2

- 图片/视频页改为按工作区/对话懒加载，新增 `media/tree`、`media/session` 路由与“一键展开”。

### 0.3.1

- 媒体页缩略图新增右键菜单（打开文件所在位置、二次确认删除本地文件，保护对话附件）。

### 0.3.0

- 面板新增标签页与“图片/视频”页，支持来源筛选、归档筛选与预览播放。

### 0.2.0

- 右栏命中新增用户 / AI / 工具 / 系统来源标注与前端来源筛选。

### 0.1.0

- 首个版本：Ctrl+F 全局查找面板、思考链/对话文本双栏、工作区分组、点击跳转、归档标注置底与 `/find-text-ui` 命令。
