> 归属：[文档总索引](README.md)

# `text-selection.actions` 划词动作业务协议规范（v1.0.0）

本文档是 `text-selection.actions` 业务协议 `1.0.0` 版本的**唯一权威规范**，由服务消费方与所有服务提供方共同遵循。

FastWindow 宿主只负责按协议静态发现与单次连接信息转交（详见宿主文档 `docs/service-discovery.md`）；动作清单、参数声明、动态选项查询、执行、取消、结构化数据与业务错误全部由消费方与提供方按本规范直连交换，不经过宿主。

---

## 一、协议身份与宿主发现接入

- **协议 ID**：`text-selection.actions`
- **协议版本**：`1.0.0`（严格 SemVer 2.0.0，连接时精确匹配）
- **提供方静态声明**：随程序包放置于 `fw-app.json` 同级的 `fw-capabilities.json`：

```json
{
  "schemaVersion": "1.0.0",
  "services": [
    { "protocol": "text-selection.actions", "version": "1.0.0" }
  ]
}
```

- 消费方经宿主 `GET /services?protocol=text-selection.actions` 发现提供方与版本，再经 `POST /services/connect` 传入精确三元组 `(appId, "text-selection.actions", "1.0.0")` 获取直连对象。
- 发现与连接阶段不得出现任何针对具体应用 ID 的硬编码特判。

---

## 二、直连对象（`connection`）与安全边界

提供方在响应宿主 `POST /control` 的 `getServiceConnection` 指令时，须在 3 秒内返回：

```json
{
  "connection": {
    "transport": "http",
    "baseUrl": "http://127.0.0.1:<port>/fw-services/text-selection.actions/1.0.0",
    "auth": {
      "type": "bearer",
      "token": "<ephemeral-session-token>"
    }
  }
}
```

### 字段约束

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `transport` | string | 是 | 固定为 `"http"`（本机回环 HTTP/1.1 + JSON） |
| `baseUrl` | string | 是 | 指向本机回环地址（`127.0.0.1`、`[::1]` 或 `localhost`）的 HTTP 根地址，可含路径前缀，不得含查询参数或片段；拼接子路径时忽略末尾 `/` |
| `auth` | object | 是 | `{"type":"bearer","token":"<非空随机令牌>"}`（推荐）或 `{"type":"none"}` |

### 安全与生命周期硬约束

1. **控制通道隔离**：`baseUrl` 与 `auth.token` 严禁复用 FastWindow 宿主专用 `POST /control` 端点或控制令牌，也不得直接暴露用户手工配置的外部控制 API Key。
2. **不落盘、不进日志**：`connection` 及 `auth.token` 仅允许在消费方当前宿主会话的内存中按 `(appId, protocol, version)` 复用，严禁写入按钮配置、磁盘缓存、普通日志或错误详情。
3. **就绪状态应答**：提供方业务后台尚未就绪时，`getServiceConnection` 须立即返回 `{"error":{"code":"FW_APP_SERVICE_NOT_READY","message":"..."}}`（HTTP `503`）；不支持所请求协议版本时返回 `FW_APP_SERVICE_UNAVAILABLE`（HTTP `503`）。

---

## 三、通用传输约定与错误结构

### 请求头

- `Content-Type: application/json; charset=utf-8`（带请求体时）
- `Accept: application/json`
- `X-FW-Protocol: text-selection.actions`
- `X-FW-Protocol-Version: 1.0.0`
- `Authorization: Bearer <token>`（当 `auth.type === "bearer"` 时必填；提供方须以恒定时间比对，缺失或不匹配返回 HTTP `401` + `UNAUTHORIZED`）

### 统一业务错误响应

所有非 2xx 响应均返回：

```json
{
  "error": {
    "code": "INVALID_ARGUMENT",
    "message": "参数不合法",
    "fields": {
      "categoryId": "必须是 folder、url 或 file"
    },
    "details": {}
  }
}
```

- `error.code`（必填）：稳定机器判别码，格式 `^[A-Z][A-Z0-9_]{1,63}$`（不使用 `FW_HOST_` / `FW_APP_` 前缀）。
- `error.message`（必填）：非空可读说明。
- `error.fields`（可选）：参数名到字段级错误说明的映射。
- `error.details`（可选）：任意附加结构化信息。

### 标准业务错误码

| 错误码 | 建议 HTTP 状态 | 语义 |
| --- | --- | --- |
| `UNAUTHORIZED` | `401` | 业务令牌无效或已随重启轮换（消费方应判定连接失效并驱逐缓存） |
| `INVALID_REQUEST` | `400` | 请求 JSON 损坏或缺少协议外层必填字段 |
| `ACTION_NOT_FOUND` | `404` | `actionId` 未在该服务版本中声明 |
| `PARAMETER_NOT_FOUND` | `404` | `parameter` 未在该动作中声明 |
| `OPTIONS_NOT_DYNAMIC` | `400` | 对非动态选项参数调用 `POST /options` |
| `MISSING_DEPENDENCY` | `400` | 查询动态选项时缺少 `dependsOn` 声明的上游依赖参数 |
| `INVALID_ARGUMENT` | `400` / `422` | 业务参数缺失、类型不符或业务校验未通过 |
| `NOT_FOUND` | `404` | 引用的业务实体（分组、空间、模板等）不存在 |
| `CONFLICT` | `409` | 业务状态冲突 |
| `CANCELLED` | `499` / `400` | 执行被调用方取消 |
| `TIMEOUT` | `504` | 业务执行超过 `timeoutMs` 或提供方超时限制 |
| `SERVICE_UNAVAILABLE` | `503` | 业务依赖暂不可用 |
| `INTERNAL_ERROR` | `500` | 提供方内部业务异常 |

提供方可按需扩展符合 `^[A-Z][A-Z0-9_]{1,63}$` 的领域错误码；所有非 `401` 的业务错误均**不等于连接失效**。

---

## 四、业务端点定义

### 4.1 查询动作清单：`GET <baseUrl>/actions`

返回该服务版本声明的全部划词动作。一个服务可提供任意多个独立动作。

响应（HTTP `200`）：

```json
{
  "protocol": "text-selection.actions",
  "version": "1.0.0",
  "actions": [
    {
      "id": "add-collection",
      "name": "添加收藏",
      "description": "将选中文本作为收藏目标保存到指定片区与分组。",
      "selectionParam": "target",
      "parameters": [
        {
          "name": "target",
          "label": "收藏目标",
          "type": "string",
          "semantic": "text",
          "required": true,
          "valueSource": { "kind": "free" }
        },
        {
          "name": "categoryId",
          "label": "片区",
          "type": "string",
          "required": true,
          "valueSource": {
            "kind": "static",
            "options": [
              { "value": "folder", "label": "文件夹" },
              { "value": "url", "label": "网址" },
              { "value": "file", "label": "文件" }
            ]
          }
        },
        {
          "name": "groupId",
          "label": "分组",
          "type": "string",
          "required": true,
          "valueSource": {
            "kind": "dynamic",
            "dependsOn": ["categoryId"],
            "supportsSearch": true,
            "supportsPagination": true
          }
        }
      ],
      "output": {
        "hasData": true,
        "textOptional": true,
        "description": "返回新创建收藏条目的标识、名称、归属片区、分组与归一化目标",
        "schema": {
          "type": "object",
          "required": ["itemId", "name", "categoryId", "groupId", "target"],
          "additionalProperties": false,
          "properties": {
            "itemId": { "type": "string", "description": "新建收藏条目 ID" },
            "name": { "type": "string", "description": "条目显示名称" },
            "categoryId": {
              "type": "string",
              "enum": ["folder", "url", "file"],
              "description": "所属片区 ID"
            },
            "groupId": { "type": "string", "description": "所属分组 ID" },
            "target": {
              "type": "object",
              "required": ["kind"],
              "additionalProperties": false,
              "properties": {
                "kind": { "type": "string", "enum": ["folder", "url", "file"] },
                "path": { "type": "string" },
                "url": { "type": "string" }
              }
            }
          }
        }
      }
    }
  ]
}
```

#### `ActionDescriptor` 约束

- `id`（必填）：服务内唯一，格式 `^[a-z0-9]+(?:-[a-z0-9]+)*$`（最长 64 字符）。
- `name`（必填）：非空显示名称；`description`（可选）：说明文字。
- `selectionParam`（必填）：明确指出接收划选文本的参数名；**必须**引用 `parameters` 中已声明且 `type === "string"` 的参数。消费方按此字段把划选文本放入 `arguments[selectionParam]`，不做网址/文件/提示词等预判，不为预匹配分发划选文本；业务合法性完全由提供方判定。
- `parameters`（必填）：参数声明数组，动作内 `name` 唯一。
- `output`（有业务返回数据时必填，无业务数据时可选）：描述返回结果的结构特征；无论是否声明，执行成功时 `text` 始终为可选字段：
  - `hasData`（boolean，缺省 `false`）：该动作执行成功时是否返回结构化 `data`。
  - `textOptional`（boolean，缺省 `true`）：人类可读 `text` 是否可选。
  - `description`（string，可选）：输出业务语义说明。
  - `schema`（JSON Schema 对象，**当 `hasData === true` 时必填**）：机器可理解的 `data` 输出结构定义（采用 JSON Schema Draft 2020-12 核心子集）。必须为非空 JSON 对象，且声明合法根类型 `type`（`object` / `array` / `string` / `number` / `integer` / `boolean`）或合法组合关键字（`oneOf` / `anyOf`）；当 `type === "object"` 时必须声明对象型 `properties`（按需附 `required`、`additionalProperties`）；当 `type === "array"` 时必须声明对象型 `items`。消费方读取动作清单时须校验此约束。

#### `ParameterDescriptor` 约束

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `name` | string | 是 | 参数键，格式 `^[A-Za-z][A-Za-z0-9_-]{0,63}$` |
| `label` | string | 是 | 人类可读标签 |
| `description` | string | 否 | 补充说明 |
| `type` | string | 是 | 基础 JSON 类型：`string`、`number`、`integer`、`boolean`、`array`、`object` |
| `semantic` | string | 否 | 业务语义提示（如 `text`、`multiline`、`url`、`path`、`identifier`、`json`）；不规定 UI 控件或布局 |
| `required` | boolean | 是 | 执行时是否必填 |
| `default` | any | 否 | 默认值，须符合 `type` |
| `valueSource` | object | 否 | 取值来源，缺省视为 `{"kind":"free"}` |

#### `valueSource` 三种形态

1. **自由值**：`{"kind": "free"}`
2. **静态枚举**：`{"kind": "static", "options": OptionItem[]}`
3. **动态选项**：
   ```json
   {
     "kind": "dynamic",
     "dependsOn": ["categoryId"],
     "supportsSearch": false,
     "supportsPagination": false
   }
   ```
   - `dependsOn`（可选，默认 `[]`）：显式声明本参数动态查询依赖的上游参数名。所有引用项必须存在于同一动作的 `parameters` 中且不得成环（DAG）。**消费方严禁按参数数组顺序猜测依赖关系。**
   - 当任一上游依赖尚未确定（缺失、空字符串或 `null`）时，消费方不得发起该参数的动态查询，提供方也须拒绝并返回 `MISSING_DEPENDENCY`。
   - 当上游依赖值变更时，消费方必须清空所有直接和间接下游参数的已选值与已缓存选项。
   - 已知合法参数值时，消费方可直接调用执行端点，不强制先查选项。

#### `OptionItem` 结构

```json
{
  "value": "work",
  "label": "工作",
  "description": "可选说明",
  "icon": "可选图标标识或 data:image/ URL"
}
```

`value` 可以是任意符合该参数 `type` 的 JSON 值（包括数字、整数、布尔值等非字符串值），消费方在传输与存储时必须保持其原始 JSON 类型，不得隐式强转为字符串。

---

### 4.2 查询动态选项：`POST <baseUrl>/options`

请求体：

```json
{
  "actionId": "add-collection",
  "parameter": "groupId",
  "arguments": {
    "categoryId": "url"
  },
  "search": "",
  "cursor": null,
  "limit": 50
}
```

- `actionId`、`parameter` 必填；`arguments` 可选（缺省 `{}`），传入已确定的上游参数值。
- `search`（可选字符串）：搜索关键字，仅在参数声明 `supportsSearch: true` 时使用（请求字段固定为 `search`，不使用 `query`）。
- `cursor`（可选字符串或 `null`）与 `limit`（可选正整数）：分页游标与每页上限，在参数声明 `supportsPagination: true` 时使用；消费方须支持按 `hasMore === true` 与非空 `nextCursor` 逐页继续拉取，并支持搜索关键字触发重新分页。

响应（HTTP `200`）：

```json
{
  "options": [
    { "value": "default", "label": "默认分组" },
    { "value": "research", "label": "研究", "description": "技术资料" }
  ],
  "nextCursor": null,
  "hasMore": false
}
```

---

### 4.3 执行动作：`POST <baseUrl>/execute`

请求体：

```json
{
  "actionId": "add-collection",
  "arguments": {
    "target": "https://example.com",
    "categoryId": "url",
    "groupId": "default"
  },
  "requestId": "req-1797012345678-a1b2c3",
  "timeoutMs": 30000
}
```

- `actionId`（必填）：目标动作 ID。
- `arguments`（必填）：统一参数对象，不再拆分 `input` 与 `config`。所有参数（含 `selectionParam`、固定参数、临时填写参数）均置于此对象内。
- `requestId`（可选）：单次调用的唯一追踪标识。
- `timeoutMs`（可选）：正整数毫秒，调用方建议的业务超时上限；缺省时由提供方自主控制，**不受宿主 `getServiceConnection` 的 3 秒上限约束**。

#### 取消机制

- 消费方通过主动关闭本次 HTTP 连接（中止在途请求）触发取消。
- 提供方必须将长耗时业务绑定到本次 HTTP 请求的上下文/取消信号，连接关闭后尽快中止工作并释放资源。

#### 成功响应（HTTP `200`）

```json
{
  "status": "completed",
  "text": "已添加到收藏集：网址 / 默认分组",
  "data": {
    "itemId": "1797012345678",
    "name": "example.com",
    "categoryId": "url",
    "groupId": "default",
    "target": {
      "kind": "url",
      "url": "https://example.com"
    }
  }
}
```

- `status`（必填）：固定为 `"completed"`。
- `text`（可选）：供展示的文本摘要。**允许省略或为 `null`，不强制成功必须返回文字回执。**
- `data`（可选）：结构化业务输出数据。

---

## 五、消费方连接缓存、被动失效与写入安全

1. **按需获取、会话内复用**：消费方按 `(appId, protocol, version)` 在内存中缓存 `connection`，不随应用启动批量预取；同一三元组的并发连接申请应合并为单次 `POST /services/connect`。
2. **业务错误不驱逐连接**：收到 HTTP `400` / `404` / `409` / `422` / `499` / `500` / `503` / `504` 的合法业务错误响应时，说明连接通道本身有效，不得清除缓存。
3. **被动失效条件**：仅在 TCP 建连失败、收到 HTTP `401 UNAUTHORIZED` 或响应阶段传输异常（断连、意外 EOF、非 HTTP/JSON 损坏响应）时驱逐该三元组的连接缓存。
4. **防重复写入铁律**：
   - `GET /actions` 与 `POST /options` 为只读查询，触发被动失效后可向原宿主重新申请一次连接并重试一次。
   - `POST /execute` 仅在**确认请求尚未进入业务处理**（TCP 建连阶段失败或收到 `401 UNAUTHORIZED`）时，允许驱逐缓存、重新获取连接并重试一次。
   - 若请求已发出但在读取响应阶段连接中断（写入回执丢失），消费方**必须驱逐缓存并直接向上报错，严禁自动重放 `POST /execute`**，防止造成重复写入。
