# 1.4.1 技术说明

## 自动交接事件

入口是宿主 `session/event` 的 `turn/end`，且 `reason.kind === "error"`。仅接受 `reason.error.code` 等于 `session_turn_limit_exceeded` 或 `reason.error.message` 含有独立的同名错误码。消息正文、一般 HTTP 400 和其他错误均不触发。事件处理延后一微任务，避开会话日志 append 的重入限制。

默认 `preemptiveHandoff: false`。本地 DSH 轮次是用户轮次，一轮可包含多次模型请求；状态栏 `maxRounds: 100` 只是参考，真正触发以 API 错误为准。开启提前交接后，保留旧版轮次阈值和模型生成总结的流程；模型生成总结时若也遇到 API 限额，会立即切换宿主摘录流程。

## 持久性与继承

1. 优先使用原工作区 ID；没有工作区则使用当前目录。工作区已不存在时退回目录创建。
2. 使用 `sessionController.create` 创建全新身份；不 fork、不复制 responseId、replayState 或旧供应商会话标识。
3. 从当前投影读取 agent preset；以新 agent 的 model.select 继承源模型配置，避免修改全局默认模型。
4. 继承命名权限预设；自定义权限使用宿主规范的 sandbox/mode 和 approval/policy 持久事件。创建后把当前工作目录切到源会话实际目录。
5. 新会话按「原标题 第N次交接」重命名，N 从原后缀递增；满足宿主 80 UTF-8 字节标题上限。继承或命名失败会停在 failed，不向错误配置的会话发送任务。
6. 创建后先保存 newSessionId，再持久保存首条请求 requestId，之后调用 controller.prompt。重试复用二者，避免重复创建及重复入队。转移中有进程内互斥，已转移会话忽略后续事件。
7. 新会话若在尚无任何模型回复时再次遇到相同 API 错误，停止自动创建，避免无限交接。

## 交接上下文

续接消息面向agent，只包含标记、目标、上一会话ID、交接文件、执行要求。目标优先读取 `goals.get(sourceAgent).goal.objective`，排除已完成目标；无目标服务时使用原始请求与后续修正。URI 使用 DSH 官方 `dsh-session:` 加 `base64url(JSON.stringify(id))`，不拼接浏览器端口、不写死会话ID。规范深链接放在交接文件：宿主会自动展开普通 user 提示内的 URI，代码块或 Markdown 也无法禁止，文件读取结果则不会触发。宿主也会为模型生成的交接文件补全来源，重试不重复添加。自动和手动转移都直接续做，不等待人类确认接手计划。

`history.js` 优先调用源会话 deriveMessages 获取已应用压缩与编辑的有效记录。兼容旧宿主时才读取 snapshotEvents。

宿主写两个文件：

- `<时间戳>-<会话短id>.md`：目标/来源/路径、最早一条与最近三条用户消息（每条至多800字符）、最近两条助手消息（每条至多1400字符）。
- 同名 `.history.md`：有效对话的完整可见文本，包含工具名称、参数、结果和 callId 关联；不含隐藏思考或 provider replay 状态。

先写完整记录，再发布主文档；任何写入失败都停止创建新会话。自动续接提示要求读取记录、核对工作区现状，直接继续已授权工作。确定性摘录不是模型总结，需要更多细节时读取完整记录。

## 设置、状态与界面

设置与状态放在 DSH_PROFILE_DIR，未设置则退回 DSH_HOME 或 ~/.dsh。保留已有记录；状态保留最近 7 天、最多 500 会话。记录 phase、handoffFile、newSessionId、requestId、errorTriggered、reason、trigger、handoffTurn 等。重载时把中断的活动阶段标为失败供重试。

投影版本保持 stateVersion 3，形状不变；新增设置由 wire view 合并。浏览器每两秒探测选中会话，捕获异步转移后的状态。只有观察到当前交接完成时才跳转；已转移旧会话可回看。后端继续任务不依赖浏览器是否打开。

## 本机接口

- GET /session-handoff/api：version、实际 source 路径、设置及存储路径。
- GET /session-handoff/api?session=<id>：当前进程内会话的 guard、计时和轮次。
- POST /session-handoff/api，action=settings：更新 enabled、autoHandoff、preemptiveHandoff、maxRounds。
- POST /session-handoff/api，action=handoff，sessionId=<id>：手动交接或重试失败的转移。

接口沿用同源检查，跨站 Origin 或 Sec-Fetch-Site 被拒绝。只处理根会话，不交接 origin=subagent 的子代理。

## 测试和限制

`npm test` 使用 Node.js 内置测试，无需 Bun；`npm run check` 校验五个运行时文件的 JS 语法。模拟宿主覆盖真实错误形状、阈值开关、错误误判、上下文存储、继承、命名连号、幂等重试、写入失败、首次接续仍限额、旧功能及时间显示。

API 站必须把新的独立会话视为新额度。如果其限额按整个账户、API key 或客户端指纹累计，新建 DSH 会话无法重置该额度。交接后共享原工作区，因此旧任务已启动的外部后台进程仍需按交接记录核对。插件不取消外部进程，也不复制隐藏推理。
