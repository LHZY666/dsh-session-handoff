# 会话交接监控 · DSH 桌面版

**1.4.1** · [GitHub](https://github.com/LHZY666/dsh-session-handoff) · [版本记录](CHANGELOG.md)

在原会话收到 API 错误码 `session_turn_limit_exceeded` 时，自动保存交接记录，创建「原标题 第N次交接」，继承原工作区并直接续做。

- 监听宿主实际的失败事件，支持 xingchi 将错误码放在 JSON 错误消息里的形式。普通 400、网络错误和用户粘贴的报错不会触发。
- API 已拒绝旧会话时，由宿主生成交接摘录和完整可见对话记录，不再要求旧模型额外回复。
- 使用全新会话身份，继承当前工作目录、工作区、agent preset、模型及推理设置、权限与批准策略。
- 已创建的新会话和首条请求 ID 持久保存；重复事件、失败重试不会再开第二个会话。
- 如果新会话尚未产生回复就收到同样的限额错误，停止自动建会话并显示原因，避免循环。
- 当前页面观察到交接完成时自动切换；以后仍可回看旧会话。

## 默认设置

```json
{
  "enabled": true,
  "autoHandoff": true,
  "preemptiveHandoff": false,
  "maxRounds": 100,
  "handoffDir": "tmp/handoff"
}
```

默认按 API 的真实限额错误触发。状态栏的轮次数只是参考；DSH 一轮可能包含多次模型请求，不能直接等同于 API 站的 100 次模型回复。可选择开启「按参考轮次提前交接」以保留旧版的预先总结流程。

接续消息压缩为五行：agent 标记、目标、上一会话 ID、交接文件、直接执行要求；自动或手动交接都直接继续已授权任务，不先向人类汇报接手计划或等待重复确认。目标优先读取宿主未完成目标，无目标服务时保留原始请求与后续修正。DSH 规范深链接随交接文件传递，避免直接提示中的 URI 被宿主自动展开成大段会话快照。

交接文档默认保存在原会话当前工作目录下 `tmp/handoff/`。同名 `.history.md` 保存有效会话里的可见文本；不复制隐藏思考或供应商会话状态。主文档只保留明确目标、来源、原始/最近指示和近期进度的有界摘录，完整记录仍原样存档供按需读取；摘录不是模型总结。

## 安装与验证

在 DSH 的插件管理中使用本仓库地址安装并启用：

```text
https://github.com/LHZY666/dsh-session-handoff
```

也可以从 [Releases](https://github.com/LHZY666/dsh-session-handoff/releases) 下载源码，解压后从本地目录安装。启用后可在输入区的「会话交接」面板查看状态。

`GET /session-handoff/api` 返回正在加载的模块路径、设置和版本；`GET /dsh-market/installed` 可核对插件是否为 `live`。不要同时启用另一个占用 `session-handoff` 插件 ID 的包。

迁移到其他机器时，可在 DSH 的插件管理中从本地目录安装；CLI 方式为 `dsh plugin --profile desktop add <本包绝对路径>`，应在桌面 profile 停止后执行。是否需要重启以插件管理返回的激活状态为准。

## 开发

需要 Node.js 22 或更新版本，无额外运行时依赖。

```sh
npm test
npm run check
```

实现与边界见 [技术说明](docs/TECHNICAL.md)。基于 [xiaohui-zhangxh/dsh-session-handoff](https://github.com/xiaohui-zhangxh/dsh-session-handoff) 1.3.0 修改，保留原界面与 MIT 许可。参见 [LICENSE](LICENSE)。
