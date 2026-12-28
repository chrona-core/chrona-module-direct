# 直连模型 Provider 预期表现

`tested` 表示已有 Provider 自动化断言，不代表已验收四应用发行包或浏览器。跨仓路径从工作区根目录起算。

| ID | 场景 / 前置条件 | 触发动作 | 预期表现 | 异常 / 边界表现 | 验证 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| DIRECT-001 | 已批准启用直连模块 | 首装填写模型、可选 Base URL 和独立的 API Key，保存后执行 `test-connection` | 校验通过后只用当前地址绑定的凭据测试所选模型，区分提供方就绪和模型实际响应 | 缺项、无效地址及认证失败有明确提示。网页更换地址前提示清除旧密钥。通过配置源码换址也不得向新地址发送旧密钥 | API `provider.bun.test.ts`（模拟服务、换址与拒绝认证）；四应用包连接检查见 `Chrona/scripts/build/full-release-smoke.ts`，不含网页交互 | `tested` |
| DIRECT-002 | 直连 Provider 已配置 | 在 Chat 发送文字并继续对话 | 通过 OpenAI 兼容 Chat Completions 接收 SSE 片段或完整 JSON，生成时在 Chat 展示已收到的 SSE 文本，保留成功轮次供续聊 | 请求失败或取消可以结算，重复启动不重复调用模型。具名 `receipts` 数据库按操作 ID 唯一准入，续聊内容仍在对应会话目录 | API `provider.bun.test.ts`（分段、续聊、幂等、失败与停止）；四应用包首答见 `Chrona/scripts/build/full-release-smoke.ts`，不替代浏览器流式显示验收 | `tested` |
| DIRECT-003 | 模型启用了图片或思考强度 | 启动回合 | 发送内联图片及所选 `reasoning_effort`，后续轮次重放已保存的原始消息内容 | 由配置方启用与端点兼容的选项 | `provider.bun.test.ts` | tested |
| DIRECT-004 | 模型正在回复 | 追加文字 | 当前请求完成后用同一上下文发出下一条请求，累计同一 Run 用量 | 停止会取消活动请求并放弃尚未发送的消息 | `provider.bun.test.ts` | tested |
| DIRECT-005 | 配置或切换 Direct 设置 | 发布 `settings.config.ts` 声明的模型、服务地址、图片、思考强度和非流式选项 | 按生效配置重新登记能力与修订，模型查询和新请求使用当前配置，省略项恢复默认值 | 不在普通设置保存凭据，旧修订不能启动新请求。未配置模型仍可登记和设置 | `provider.bun.test.ts` | tested |
