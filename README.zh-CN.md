[English](README.md) | 中文

# dsh-session-delete

本地 DSH 组合包：在侧边栏会话菜单中加入一行 **Delete session（删除会话）**，
用于永久删除一个会话；并在输入框工具行提供 **重置会话** 与 **删除本轮对话** 两个按钮。

## 新增内容

- 在每个会话的“…”菜单中加入一行 `sidebar.workspaces.session.menu.item`
  （`id: session-delete`，order 500，紧随随附的 `archive` 行之后）。
- 一个 `shell.overlay` 确认对话框，其中点名该会话，因为此操作不可撤销。
- 一个 `sessionDeleteUi` **客户端服务**（`ctx.provide`），让别的客户端插件可以借用
  这扇确认框来删除会话，而不是重写一遍。第一个调用方是 `dsh-split-workspaces` ——
  它的窗格会话下拉在每一行会话末尾放了一个删除按钮。服务只有一个方法：
  `request({ sessionId, displayTitle, onDeleted })`；`sessionId` 不可用时返回 `false`，
  删除成功（或那个会话本来就没了）之后调用 `onDeleted(sessionId)`，平铺面板正是靠它
  把钉着这个会话的窗格一起松手。
- 一个 Host 操作，通过 Typert Gateway 以 Remote 端点 `sessionDelete/delete`
  暴露给浏览器。
- 输入框工具行（`conversation.input.left`，order 41，排在 BTW 按钮右边）上的
  **重置**按钮，加一个询问确认的 `shell.overlay` 对话框；确认后调用 Remote 端点
  `sessionDelete/reset`：清空这个会话的**全部对话历史与记忆**，但**保留同一个
  session id**（分派图、会议记录、工作说明都按 id 索引，换 id 会把它们全废掉）。
- 输入框工具行（`conversation.input.left`，order 42，排在重置按钮右边）上的
  **删除本轮对话** 按钮，加一个共用确认框；确认后调用 Remote 端点
  `sessionDelete/deleteTurn`：删除当前轮次卡片选中的那一轮问答（没选中卡片时
  删除最新一轮），同时从对话历史与模型记忆里移除。客户端从
  `window.__dshTurnRailBridge` 读取平铺窗格选中的轮次；桥不存在时退化为最新一轮。

## 行为

- 确认后会从磁盘删除该会话的持久日志目录
  （`$DSH_HOME/sessions/<project>/<session-id>/`），然后清除那些会让它继续被列出的
  派生状态：`session_projcache` 文件、置顶成员关系，以及所属工作区的
  `sessionIds` 记账。
- 侧边栏那一行会立即消失：工作区记账的变更经由既有的 Workspace 流到达，同时
  客户端会话列表会被告知这次移除（`handleSessionRemoved` 外加一次基线
  `refresh`）。
- **存活（live）不等于运行中（running）。** 一个只是被打开过一次的会话，只要
  Host 进程还在运行，就会一直保有一个存活的 Agent（以及它的日志写入句柄），
  所以旧的“此会话正在使用”这一拒绝逻辑几乎会让每一行的按钮都被禁用。现在，
  存活但空闲的会话会被删除：先对它做持久归档——也就是文档所述的唤醒阻断
  （wake block），因为 `agent/pre-step` 门禁读取的是持久归档集合——这样排队中的
  唤醒、一次 Goal Round 或 schedule 的定时触发都无法向被删除的日志追加内容并把
  它复活。正是出于这个原因，该归档 id 被有意保留下来作为墓碑（tombstone）；
  而没有存活 Agent 的会话则只是被取消归档。
- 只有真正**运行中**的会话会被拒绝，此时对话框会提供**停止并删除**：工作会按
  用户自己执行停止时的同样方式被取消，并在 Agent 归于静默后继续执行删除，
  因此不会有在途的 drain 重新创建正在被删除的那个文件。
- 已经消失的会话会以 `missing` 收场；对话框将其视为已完成，并清除那条过期的行。
- 通过 `sessionDeleteUi` 进来的调用方，是在客户端会话列表**已经**被告知这次移除之后
  才收到通知的；回调抛错只记日志，不算这次删除失败 —— 那时日志已经删掉了，把回调的
  错误报成「删除失败」是误报。

### 重置会话（`sessionDelete/reset`）

- 清空该会话的**全部对话历史与内存记忆**，但**保留同一个 session id**：
  分派图、会议记录、工作说明都按 id 索引，换个新 id 会把它们全废掉。
- 顺序：记下 cwd / agentPreset / 标题 / 置顶状态 → 停活动并归档
  （防止活着的 Agent 往被删的日志里追加）→ **关闭持久化层的写句柄**
  （`sessionPersistence.tracker.writers`；不关的话重建时
  `registerCreated` 会抛 `SessionAlreadyExistsError`）→ 把日志目录挪到
  备份位置（不是直接删）→ 清 `session_projcache` → **从 `agents.store`
  与 `sessions.store` 移除条目** → 用同一个 id `create`（日志已不在，走
  `createAgent(sessionId)` 分支）→ 成功才删备份；失败则把日志、缓存、
  内存条目原样放回 → 恢复标题与置顶状态，并取消归档（重置的目的就是让会话重新可用）。
- 第 4 步是必须的：不删内存条目的话 `create({ sessionId })` 会看到活着的
  Agent，`reuseLive` 因「会话不是空白」返回 undefined，转而 `createMinted`
  生成**新 id**。这一步直接操作注册表的 `store` 字段（普通类字段），
  DSH 升级若改名需重新适配。
- 重建后补两条空的回合边界事件 `turn/start` + `turn/end`，让
  `sessionListMetadata.blank` 变成 `false`。平台的侧边栏只显示当前空白会话，
  split-workspaces 又只保留每个工作区最新的一条普通空白会话，所以不补的话
  连续重置多个会话后，前面的会话会被“空白会话”规则隐藏，看起来像消失。
  这两条事件不带 user/assistant 消息，不给模型增加上下文；session id、标题、
  工作区归属和分派绑定都不变。后续真实对话会从下一个回合继续编号。
  注意：`create` 之后 live Agent loop 的内存 `phase.lastTurn` 还是 0，而直接
  append 日志不会更新它；若不把 `phase.lastTurn` 同步为 1，用户的第一条真实
  消息会再写一个 `turn 1`，日志出现重复编号，之后加载历史会报
  `turn/start does not open the expected turn`。所以这里只在 Agent 处于初始
  idle（`phase.lastTurn === 0`）时补空回合并同步计数器，否则不补、返回
  `visible: false`（界面可能仍隐藏，但不会破坏日志）。
- 成功后客户端重载页面，让对话视图按 id 重新拉取空会话。

### 删除本轮对话（`sessionDelete/deleteTurn`）

- **目标回合**：客户端把轮次卡片选中的 `turn` 传给 Host；主对话或没有选中时
  省略 `turn`，Host 取最后一个 `turn/start`。运行中的会话默认拒绝，确认框会提供
  「停止并删除」，此时 Host 先停活动并归档守卫，再继续。
- **安全替换流程**：`controller.inspect` 读取完整事件表 → 纯函数
  `turn-rewrite.js` 计算新事件表 → 关闭持久化写句柄 → 旧日志挪到
  `storages/session-turn-backups` → 清 `session_projcache` → 从 `agents.store`
  与 `sessions.store` 移除旧条目 → 用同一个 session id 写入新日志（保留 header、
  seeded 继承切分与标题）→ `controller.resolveAgent` 按正常恢复流程重新载入 →
  成功才删备份。任一步失败都会把旧日志、缓存、内存条目、归档/置顶状态放回。
- **保留什么**：目标回合内的对话内容事件（用户/助手/系统/开发者消息、工具调用、
  步骤与回合边界、请求头、压缩、命令、交付、反馈、钩子等）全部删除；会话状态类
  事件（目标、日程、模式、模型、权限、todo、任务、子代理目录、收件箱 splice、
  后台任务、标题、图片卸载等）保留，避免删一轮对话顺手改掉会话设置。
- **引用与约束修复**：剩余事件 seq 连续重映射，后续回合号都减一；标题
  `messageSeqs`、压缩 `shadowedSeqs`/`shadowedRange`、图片卸载 `targets`、
  `command/done.sourceEventSeq`、`developer/message.headerSeq`、投递
  `throughSeq`、收件箱插入快照里被删提问的正文都同步过滤/修正；覆盖被删内容的
  压缩组整组丢弃；替换型 surface 事件按新表面重算区间；seeded 会话的
  `session/end-seed` 继承切分随位置重算。
- **标题保底**：若最新标题事件因引用被删消息而失去来源，会追加一条用户标题事件
  保留原标题文本。会话 id、归档与置顶状态不变；子代理会话和未知格式日志拒绝修改。
- **模型记忆**：模型的 surface 折叠直接来自新事件表，所以被删轮次的内容不会
  再进入下一次请求的上下文；共享附件按内容寻址，不会被删除。
- **原地刷新**：删除成功后客户端先清掉该会话的客户端投影缓存（日志 seq 变小，
  旧投影的 seq 更高，若不清理，`ProjectionValueStore.seed` 的“高 seq 胜出”规则
  会挡掉新基线），再调用 `sessions.binding(id).session.resync()` 重新打开事件流与
  投影；对话视图、轮次栏与会话列表原地刷新，**不再整页重载**。只有拿不到打开中
  的会话或 `resync` 失败时才退回整页刷新（重置会话仍保持整页刷新）。

## 说明与限制

- Harness 没有删除会话的原语：会话持久化只会创建、打开、stat 和列出日志，
  而归档只会把一个会话隐藏起来。因此本插件自己删除这些产物，并止步于它无法
  安全完成的那一件事——删除一个此刻正在产出工作的会话。
- 删除你当前正在查看的会话，会让它已打开的对话视图指向一个不再存在的日志；
  归档门禁可让那个仍然驻留的 Agent 什么都不做，而刷新之后那一行就消失了。
  如果这个视图对你重要，请先切换到其他会话。
- Host 结果中的标记 `guarded: true` 表示该会话有一个存活的 Agent，因此归档
  保护了这次删除；`missing` 表示没有找到日志。
- 会话引用的附件按内容寻址，并与其他会话共享；它们不会被碰。
- 搜索索引（`dsh-session-query-sqlite`）会在自身对账时丢弃这个已消失的日志。
- 手工编写的组合包无法 `import` `@deepseek-ai/*` 包：profile 以链接方式指向
  本目录，Node 会解析出该链接包的真实路径，而 dsh 安装不在这个路径上。因此
  Host 半侧手工写入 Typert 标记与 `typertRemote` 绑定（也就是 `@Remote(...)`
  加 `TypertRemoteService` 通常会生成的内容），并通过 `ctx.provide` 注册该值；
  客户端半侧则为 `ctx.remote.$mount` 手工编写与之匹配的
  `InvocationDescriptor`。
- 这份手写描述符必须同时满足两条客户端规则：Gateway 挂载要求每个输入
  编解码器都是 `strict`（严格），而客户端 Typert 注册表还要求严格编解码器
  携带一个 `create()` schema 工厂。因此输入编解码器自带一个宽松的直通工厂，
  而没有任何环节会用它重新校验——Host 操作自行检查它的输入。去掉 `create`
  会让挂载被拒绝，对话框则报告删除尚未就绪。

## 文件

- `index.js` —— Host 半侧：服务入口、删除与重置操作、手写的 Remote 绑定。
- `turn-rewrite.js` —— 纯事件表改写：删一轮、重编号、修复引用、重算 surface 区间。
- `turn-delete.js` —— Host 侧安全替换流程：停活动、备份、重建、恢复、回滚。
- `client.js` —— 客户端入口：菜单行、重置按钮、确认框、`sessionDeleteUi` 服务入口、
  Remote 挂载，并用 `require.async('./client.turn.js')` 装载本轮删除代码块。
- `client.turn.js` —— 「删除本轮对话」按钮（读取轮次桥选中状态）与共用确认框。
- `cordis.patch.yml` —— 插入唯一一条 Host 行。
- `locale/{en,zh}.json` —— 插件管理器显示元数据。
- `icon.svg` —— 插件管理器图标。

## 测试

以下测试离线运行于已安装的 Harness，并且只使用临时目录：

- `node test/delete-contract.mjs` —— 针对伪造的 Context 验证操作自身的语义：
  运行中拒绝、对存活 Agent 的归档保护（及其墓碑）、目录发现、删除、清理步骤，
  以及 Remote 标记/绑定的形状。
- `node test/client-mount.mjs` —— 通过浏览器模块加载器加载 `client.js`，再用
  **真实**的客户端 Typert 注册表校验捕获到的 `$mount` 贡献，并把它挂载到
  **真实**的客户端 Gateway 上（传输层为桩），断言该命名空间对 `ctx.get` 可见，
  且调用以 `sessionDelete/delete` 的形式、携带 `request.sessionId` 与
  `request.stopActivity` 到达线上。它还包含一个反向对照（negative control），
  证明注册表会拒绝没有 schema 工厂的严格编解码器。此外它会像兄弟插件那样驱动
  `sessionDeleteUi`：空请求被拒、真请求被受理、用那个存储渲染出对话框、按下它的
  破坏性按钮，并断言这次 Host 调用与 `onDeleted` 通知都发生了。
- `node test/host-endpoint.mjs` —— 用**真实**的 Host Gateway 的 `invoke()`
  驱动真实注册表，从而在普通、缺失、拒绝运行和停止并删除四种情形下走通手写的
  SRC 发现路径，并真正删除会话日志目录。
- `node test/turn-contract.mjs` —— 纯事件改写契约：删首轮/末轮/唯一轮、标题保底、
  收件箱快照去正文、surface 替换缩区间、压缩组跨越被删轮次时整组丢弃、
  seeded 继承切分重算，以及 missing/open/invalid 拒绝。
- `node test/turn-client-contract.mjs` —— 客户端按钮/确认框：轮次栏选中时请求带选中回合、
  未选中或主对话退化到最新轮，确认框文案与动作入口（含重置共用路径）。
- `node test/turn-delete-contract.mjs` —— Host 删除本轮流程：临时日志与投影缓存、
  停止并删除、归档/置顶恢复、成功清理备份，以及恢复失败后的日志/缓存/内存条目回滚。

当无法从 `$DSH_PROFILE_DIR` 解析 `@deepseek-ai/*` 时，每个测试都会跳过它依赖
Harness 的检查（并打印原因）。

## 开发

profile 以链接方式指向本目录（profile 的 `package.json` 中的 `link:`）。
客户端半侧直接从磁盘提供，所以编辑 `client.js` 后重新加载页面即生效。
Host 半侧由 Loader 导入；当前 web profile 启用了 `@local/dsh-dev-hmr`（监听本
工作区插件树），保存 Host 源码会触发热重载。若没有该开发配置，`index.js` 的
改动需要重启 Harness。修改 `client.turn.js` 后需要 `touch client.js` 触发入口版本号，
再刷新页面。

## 许可证

本项目采用 MIT 协议发布，详见 [LICENSE](LICENSE)。
