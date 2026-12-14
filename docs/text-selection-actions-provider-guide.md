> 归属：[文档总索引](README.md)

# `text-selection.actions` 服务提供方接入指南（v1.0.0）

本指南面向后续需要接入划词动作生态的应用（例如本地检索类、AI 加工类、笔记收藏类等服务提供方），说明如何按 [协议规范](text-selection-actions-protocol.md) 完成标准化改造与验收。

> 架构红线：服务提供方不得假设或硬编码消费方身份（如 `quick-bar`）；消费方也不会针对任何具体提供方做特判。双方唯一耦合面是 `text-selection.actions@1.0.0` 协议。

---

## 一、改造总览（五步闭环）

1. **静态声明与打包**：新增 `fw-capabilities.json` 并随 `fw-app.json` 一同打入 `release` 与 `dev` 应用包。
2. **宿主控制通道接入**：在 `POST /control` 中实现 `getServiceConnection`，并退役旧能力动作。
3. **独立直连 HTTP 服务**：在业务进程内监听本机回环随机端口，生成进程级随机 Bearer 令牌，与宿主控制通道完全隔离。
4. **实现三个业务端点**：`GET /actions`、`POST /options`、`POST /execute`。
5. **自动化契约与真机联调**：通过静态守卫、HTTP 单元测试与真实宿主 + Quick Bar 隔离联调验收。

---

## 二、静态声明与打包配置

在仓库根目录新增与 `fw-app.json` 同级的 `fw-capabilities.json`（必须为 **UTF-8 无 BOM**，体积不超过 `256 KiB`）：

```json
{
  "schemaVersion": "1.0.0",
  "services": [
    { "protocol": "text-selection.actions", "version": "1.0.0" }
  ]
}
```

打包与清理清单：

- 在构建装配清单（如 `fw-app.build.json`）的 `release` 与 `dev` 两个 profile 中，都将 `fw-capabilities.json` 拷贝到产物根目录，确保运行时位于 `fw-app.json` 同级。
- 若多版本并存（例如未来同时支持 `1.0.0` 与 `2.0.0`），可在 `services` 中按不同 `version` 分别声明；同 `(protocol, version)` 不可重复。
- 彻底移除 `fw-app.json` 中仅供旧能力协议使用的废弃命令（如旧快捷动作指令），保留正常的窗口/设置/快捷键命令。

---

## 三、宿主控制通道：`getServiceConnection`

当消费方请求连接 `(appId, "text-selection.actions", "1.0.0")` 时，FastWindow 宿主会向提供方的宿主控制端点发送：

```json
{
  "action": "getServiceConnection",
  "protocol": "text-selection.actions",
  "version": "1.0.0"
}
```

### 实现要求

1. **仅限宿主控制通道**：必须只接受宿主控制令牌（`fw-control`）；单实例唤醒通道（`single-instance`）收到 `getServiceConnection` 时必须直接拒绝（如 HTTP `403` + `FW_APP_SERVICE_UNAVAILABLE`）。
2. **严禁阻塞等待**：宿主对该调用设有 **3 秒总超时且不重试**。提供方应直接读取内存中的当前业务服务就绪快照，不得在控制处理器内阻塞等待初始化或同步拉起子进程。
3. **精确响应结构**：
   - **已就绪且支持该版本**：返回 HTTP `200`：
     ```json
     {
       "connection": {
         "transport": "http",
         "baseUrl": "http://127.0.0.1:<port>/fw-services/text-selection.actions/1.0.0",
         "auth": {
           "type": "bearer",
           "token": "<ephemeral-random-token>"
         }
       }
     }
     ```
   - **业务服务尚未就绪**：返回 HTTP `503`（**严禁**同时包含 `connection` 键）：
     ```json
     {
       "error": {
         "code": "FW_APP_SERVICE_NOT_READY",
         "message": "应用业务服务尚未就绪，请稍后重试"
       }
     }
     ```
   - **不支持的协议或版本**：返回 HTTP `503` + `FW_APP_SERVICE_UNAVAILABLE`。
   - **内部取连接信息失败**：返回 HTTP `502` + `FW_APP_CONNECTION_INFO_FAILED`。
4. **旧动作彻底退役**：移除 `describeCapabilities`、`invokeCapability`、`queryCapabilityOptions`，保留 `describeHostShortcuts` 及常规窗口控制动作。

---

## 四、直连 HTTP 服务与安全隔离

提供方应单独启动一个面向直连业务协议的本机 HTTP 服务（监听 `127.0.0.1:0`）：

- **独立随机令牌**：每次业务进程启动时通过加密安全随机数生成至少 256-bit 的临时令牌（例如 `<app>-tsa-<64位十六进制>`），在中间件中采用常量时间比对校验 `Authorization: Bearer <token>`。
- **三权隔离**：
  - 不得复用宿主 `POST /control` 监听端口或控制令牌；
  - 不得复用前端 WebView / WebSocket 会话令牌，也**严禁**通过 WebView IPC 或状态查询接口把业务服务令牌序列化给前端页面；
  - 不得复用用户手工配置的外部控制 API Key。
- **零令牌泄露**：任何日志、stdout/stderr 诊断输出、错误文案中均不得打印 `auth.token`。
- **鉴权失败响应**：缺少或错误的 `Authorization` 头必须返回 HTTP `401` 与规范错误体（`UNAUTHORIZED`），消费方收到 `401` 后会主动失效缓存并经宿主重新获取连接。

---

## 五、业务端点实现规范与建模建议

所有端点均挂载在 `connection.baseUrl` 下，请求与响应均为 `application/json; charset=utf-8`。

### 1. `GET <baseUrl>/actions`

返回当前服务版本提供的所有动作清单与参数声明：

- `selectionParam`：自由命名（如 `target`、`query`、`content`、`text`），必须与 `parameters` 中某一项的 `name` 完全一致，且该项建议 `type: "string"`、`required: true`、`valueSource: { "kind": "free" }`。
- **配置型参数**：除 `selectionParam` 外的其余参数均由消费方自动生成配置/临时填写表单，支持 `string`、`number`、`integer`、`boolean`、`array`、`object` 类型及 `free` / `static` / `dynamic` 三种值来源。
- **显式依赖声明（`dependsOn`）**：若某动态参数依赖上游参数（例如「分组」依赖「片区」、「模板变量」依赖「模板」），**必须**通过 `valueSource.dependsOn: ["<upstreamParam>"]` 显式声明，形成无环有向图（DAG）。消费方会按 `dependsOn` 控制查询时机，并在上游值变更时自动清空下游已选值与选项缓存；切勿假设字段顺序即依赖关系。
- **机器可理解的输出结构（`output.schema`）**：凡执行结果会返回结构化业务数据（`output.hasData === true`）的动作，**必须**同时声明合法的 JSON Schema 对象 `output.schema`（例如 `type: "object"`、`required`、`properties`），描述 `execute` 响应中 `data` 的精确结构；消费方会在加载动作清单时强制校验。

### 2. `POST <baseUrl>/options`

请求体包含 `actionId`、`parameter`、`arguments`（当前已确定的其他参数键值），以及按需使用的顶层可选字段 `search`（搜索词）、`cursor`（分页游标）与 `limit`（每页上限）：

- 若所查参数的任一 `dependsOn` 上游缺失或为空，必须返回 HTTP `400` + `error.code = "MISSING_DEPENDENCY"`。
- 若上游参数值、游标或分页上限非法，返回 HTTP `400` + `error.code = "INVALID_ARGUMENT"` 或 `404`。
- 返回体固定为 `{ "options": OptionItem[], "nextCursor": string | null, "hasMore": boolean }`；其中 `OptionItem` 包含 `{ "value": <与参数 type 一致的 JSON 值>, "label": "<展示名>", "description"?: "...", "icon"?: "..." }`，`value` 支持字符串、数字、整数、布尔值等原生 JSON 类型。
- 若声明 `supportsSearch: true` 或 `supportsPagination: true`，须按 `search`、`cursor`、`limit` 返回过滤与分页结果；当 `hasMore === true` 时必须返回非空字符串 `nextCursor`。

### 3. `POST <baseUrl>/execute`

请求体包含 `actionId`、`arguments`（包含 `selectionParam`、固定参数与运行时临时参数的最终合并结果），以及顶层可选字段 `requestId` 与 `timeoutMs`（正整数毫秒）：

- **强校验、不静默回退**：对全部必填参数、类型及跨参数归属关系做完整校验。例如当上游参数已切换、传入了不属于当前上下文的旧下游 ID 时，必须显式返回业务错误（如 `404` / `400`），严禁静默落入默认值。
- **返回值灵活性**：执行成功返回 HTTP `200`：
  ```json
  {
    "status": "completed",
    "text": "可选的人类可读结果摘要",
    "data": { "optional": "任意结构化 JSON 数据" }
  }
  ```
  `text` 与 `data` 均为可选字段：纯写入型或无展示文本的动作可以只返回 `data` 或仅返回 `{"status":"completed"}`。
- **长耗时与取消**：消费方未设置 `timeoutMs` 时代表不限时等待（可超过宿主 3 秒连接超时，例如 AI 生成或大文件检索）。提供方必须监听 HTTP 请求上下文取消（如 Go `r.Context().Done()`），客户端断开连接时及时中止后台工作。
- **结构化业务错误**：使用稳定的 `error.code` 与人类可读 `error.message`（如 `INVALID_ARGUMENT`、`NOT_FOUND`、`UPSTREAM_FAILED` 等）；只要不是 HTTP `401`，消费方都会保留现有直连缓存并直接向用户展示错误。

---

## 六、常见业务场景建模参考

| 场景 | `selectionParam` | 其他参数设计 | 输出建议 |
| --- | --- | --- | --- |
| 即时检索类（如本地文件检索） | `query` (`string`) | 可无额外参数，或加可选范围/排序枚举（`static`） | 打开应用定位或返回命中摘要 `text` + 结构化 `data` |
| 分级归档类（如收藏集片区→分组） | `target` (`string`) | `categoryId`（`static`）+ `groupId`（`dynamic`, `dependsOn: ["categoryId"]`） | 写入成功后返回简短 `text` 与新建实体 `data` |
| 模板/AI 处理类 | `input` (`string`) | `templateId`（`dynamic`）+ 可选覆盖参数（支持用户固定模板、运行时临时改参数） | 返回生成文本 `text` 与元信息 `data`，务必支持长耗时与取消 |

---

## 七、提供方上线验收清单

提交新提供方实现前，请逐项确认并保留自动化测试证据：

- [ ] **静态声明与打包**：`fw-capabilities.json` 为无 BOM UTF-8、schema 合法，且 `release` 与 `dev` 产物包均在 `fw-app.json` 同级包含该文件。
- [ ] **旧协议零残留**：静态守卫确认源码已清除旧能力控制动作与旧 `fw-app.json` 能力命令，且未硬编码消费方名称。
- [ ] **控制通道隔离**：单测验证 `fw-control` 在未就绪/不支持版本/已就绪三态下返回正确状态码与错误码；`single-instance` 通道拒绝 `getServiceConnection`；WebView 状态接口不泄露业务服务令牌。
- [ ] **HTTP 业务服务全覆盖**：单测覆盖错误令牌 `401`、`/actions` 声明与 `output.schema` 校验、`/options` 缺依赖 `MISSING_DEPENDENCY` / 搜索分页 / 作用域过滤、`/execute` 正常执行 / 跨上下文脏参数拒收 / 请求取消。
- [ ] **真实宿主隔离联调**：配合新版 FastWindow 宿主与 Quick Bar 在隔离目录跑通：
  1. 未启动时静态发现可见且**不触发自动拉起**，尝试连接立返 `FW_HOST_APP_NOT_RUNNING`；
  2. 启动后直连获取动作、查动态选项、注册固定/混合/临时按钮并成功执行；
  3. 重启提供方进程后，消费方能被动失效旧连接、重新向宿主获取新端口与新令牌并恢复执行。

<!-- edm-dep: docs/text-selection-actions-protocol.md @ 70f947cc058c -->
