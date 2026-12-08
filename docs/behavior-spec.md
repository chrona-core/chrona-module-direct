# 直连模型 Provider 预期表现

| ID | 场景 / 前置条件 | 触发动作 | 预期表现 | 异常 / 边界表现 | 验证 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| DIRECT-001 | 已批准启用直连模块 | 在网页配置 API Key、模型和可选 Base URL | 保存后可测试选定模型 | 缺项或认证失败有明确提示。保存后地址固定，避免凭据误发 | Web `integration/initial-installation.browser-test.ts`，本地模拟模型服务 | tested |
| DIRECT-002 | 直连 Provider 已配置 | 在 Chat 发送文字并继续对话 | 通过 OpenAI 兼容 Chat Completions 获取回复，保留成功轮次供续聊 | 请求失败或取消可以结算，重复启动不重复调用模型 | Web `integration/initial-installation.browser-test.ts` 覆盖首次回复与续聊 | tested |
