# 供应商模型直连（独立扩展）

把 Agy Powertools 中已经配置的自定义供应商模型注入 Antigravity 聊天框的原生模型选择列表。选中后，消息直接请求对应供应商，并把回答显示在当前会话的原生消息流中。

该目录是一个**独立 Antigravity 插件**，不参与 `agy-powertools` 主 bundle 构建，也不会修改主插件的模型路由、设置或供应商配置。

## 前置条件

- Antigravity 2.x，并且已开启本地调试端口（`--remote-debugging-port=9222` 或 `0`）。
- Agy Powertools 已配置至少一个自定义供应商。
- Node.js >= 22.13（也可使用 Antigravity 自带运行环境）。

## 安装

把本目录复制为 Antigravity 插件：

```powershell
# Windows
$plugins = Join-Path $HOME '.gemini\config\plugins'
Copy-Item .\extensions\agy-supplier-models (Join-Path $plugins 'agy-supplier-models') -Recurse -Force
```

```sh
# macOS / Linux / WSL
cp -R ./extensions/agy-supplier-models "$HOME/.gemini/config/plugins/agy-supplier-models"
```

然后在 Antigravity 的插件列表中启用 `agy-supplier-models`，并重启客户端。重启入口需要带上调试端口；需要代理时同时设置 `HTTP_PROXY/HTTPS_PROXY`。

首次启动后 sidecar 可能延迟一至两分钟拉起；右侧「供应商模型直连」面板显示模型数量后即已就绪。

## 使用

1. 打开任意会话，点击输入框下方的模型选择器。
2. 在列表底部「供应商模型」分组选择模型。
3. 再次打开模型列表，在「推理强度」选择 `默认 / 低 / 中 / 高 / 最高`。设置按模型记忆，并显示在输入框的模型标签上。
4. 正常输入并按 Enter（或点发送），回答支持流式 Markdown、代码块、列表和链接。切换模型时，插件会自动读取当前原生会话的完整轨迹并随请求发送。
5. 生成中可点「停止」中止请求；完成后可点「复制」复制回答。
6. 在「新会话首页」直接发送时，插件会自动创建一个真实会话并设置标题，再渲染供应商回答。
7. 供应商返回 `reasoning / thinking / thought` 内容时，回答上方会出现可展开的「思考过程」。
8. 重新选择任意原生模型即可退出供应商模式；包括通过原生“思考深度”子菜单选择 Low/Medium/High 等档位时，也会同步清除供应商选择，不会出现两套选中状态。

选择按会话保存在页面本地存储中；推理强度按供应商模型保存，跨会话复用。

## 推理强度

| 档位 | OpenAI 兼容 | OpenAI Responses | Anthropic | Gemini |
| --- | --- | --- | --- | --- |
| 低 | `reasoning_effort: low` | `reasoning.effort: low` | thinking budget 2048 | thinking budget 2048 |
| 中 | `reasoning_effort: medium` | `reasoning.effort: medium` | thinking budget 8192 | thinking budget 8192 |
| 高 | `reasoning_effort: high` | `reasoning.effort: high` | thinking budget 16384 | thinking budget 16384 |
| 最高 | `reasoning_effort: xhigh` | `reasoning.effort: xhigh` | thinking budget 24576 | thinking budget 24576 |

`默认` 不发送推理参数。不同供应商可能忽略参数、限制取值范围或直接报错；界面会明确提示该限制。能返回思考流的供应商会在回答上方显示可展开内容；只接受参数但不返回思考流时，会显示「未返回可见思考流」，便于判断是否真正生效。

## 上下文

切换供应商模型后，插件会从 Antigravity 当前会话的完整原生轨迹提取对话，组合成 `user / assistant` 消息。每轮只取用户的请求和最终回答，跳过工具调用细节；随后追加本插件在该会话中的供应商历史。上下文总长度限制约 12 万字符，超出时从最早消息开始截断。新会话首页没有原生轨迹时，只使用插件自己的历史。

思考流、Markdown、停止、复制和新会话标题已与原生聊天界面保持一致。仍无法等价代理的部分是原生 Agent 的工具调用/文件编辑/终端、图片与附件转交、消息编辑/分支、服务端轨迹持久化以及原生额度与计费统计。

## 模型来源

按以下顺序合并，重复 provider id 后出现的条目覆盖前者：

- `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json`
- `~/.gemini/antigravity/plugin_data/agy-powertools/ai-providers.json`

支持 `openai`、`openai-responses`、`anthropic`、`gemini` 四种协议，复用供应商原有的 `baseUrl`、`apiKey` 和 `models`。

## 设计与限制

- 回答按会话保存在页面 localStorage，不写入 Antigravity 服务端对话轨迹。
- 原生模型的请求不经过本扩展，行为保持不变。
- 输入框中的图片和文件附件暂不转发给供应商。
- 依赖 Antigravity 的本地 CDP 与稳定的 `data-testid` 锚点；客户端 UI 大改时可能需要同步更新选择器。

## 开发与打包

```sh
npm run check
npm run package
```

`npm run package` 在 `dist/` 生成 `agy-supplier-models-<version>.zip` 和对应的 `.sha256`。

兼容性矩阵与已验证范围见 [COMPATIBILITY.md](COMPATIBILITY.md)。

## 排障

打开右侧「供应商模型直连」面板，可查看调试端口状态、已注入页面数、模型数量和最近调用。若注入页面为 0：

- 确认 Antigravity 带有调试端口启动，`%APPDATA%\Antigravity\DevToolsActivePort` 存在。
- 完全退出并重新启动 Antigravity。
- 检查供应商 API Key、Base URL 和模型 ID 是否仍有效。
- 若推理参数报错，先把推理强度切回「默认」，再确认供应商是否支持该参数。

## License

MIT，见 [LICENSE](LICENSE)。