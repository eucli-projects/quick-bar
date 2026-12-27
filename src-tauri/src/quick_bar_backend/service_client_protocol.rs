use std::net::IpAddr;
use std::time::Duration;

use serde_json::{json, Value};

use super::{
    ConnectionAuth, ExecuteOutcome, HostEndpoint, ProviderCallError, RequestTimeoutPolicy,
    ServiceTriple, ValidatedConnection, CONNECT_TIMEOUT_SECONDS,
    EXECUTE_TRANSPORT_GUARD_MARGIN_MS, HOST_METADATA_TIMEOUT_SECONDS, HOST_SERVICE_TOKEN_ENV,
    HOST_SERVICE_URL_ENV, PROVIDER_METADATA_TIMEOUT_SECONDS, TEXT_SELECTION_PROTOCOL,
};

pub(super) fn validate_actions_response(value: &Value) -> Result<(), ProviderCallError> {
    let actions = value.get("actions").and_then(Value::as_array).ok_or_else(|| {
        ProviderCallError::Business("提供方动作清单协议错误: 缺少 actions 数组".to_string())
    })?;
    for action in actions {
        validate_action_descriptor_json(action)?;
    }
    Ok(())
}

fn validate_action_descriptor_json(action: &Value) -> Result<(), ProviderCallError> {
    let obj = action.as_object().ok_or_else(|| {
        ProviderCallError::Business("提供方动作清单协议错误: 动作条目必须是对象".to_string())
    })?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ProviderCallError::Business("提供方动作清单协议错误: 动作缺少非空 id".to_string())
        })?;
    if let Some(output) = obj.get("output").and_then(Value::as_object) {
        if output.get("hasData").and_then(Value::as_bool) == Some(true) {
            validate_output_schema_json(id, output.get("schema"))?;
        }
    }
    Ok(())
}

fn validate_output_schema_json(
    action_id: &str,
    raw_schema: Option<&Value>,
) -> Result<(), ProviderCallError> {
    let schema = raw_schema.and_then(Value::as_object).ok_or_else(|| {
        ProviderCallError::Business(format!(
            "提供方动作清单协议错误: 动作 {action_id} 声明有业务输出数据，但缺少对象型 output.schema"
        ))
    })?;
    let has_combinator = schema
        .get("oneOf")
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty())
        || schema
            .get("anyOf")
            .and_then(Value::as_array)
            .is_some_and(|arr| !arr.is_empty());
    match schema.get("type") {
        None if has_combinator => Ok(()),
        Some(Value::String(kind)) => match kind.as_str() {
            "object" => {
                if schema.get("properties").is_some_and(Value::is_object) {
                    Ok(())
                } else {
                    Err(ProviderCallError::Business(format!(
                        "提供方动作清单协议错误: 动作 {action_id} 的 object 型 output.schema 缺少 properties"
                    )))
                }
            }
            "array" => {
                if schema.get("items").is_some_and(Value::is_object) {
                    Ok(())
                } else {
                    Err(ProviderCallError::Business(format!(
                        "提供方动作清单协议错误: 动作 {action_id} 的 array 型 output.schema 缺少 items"
                    )))
                }
            }
            "string" | "number" | "integer" | "boolean" => Ok(()),
            other => Err(ProviderCallError::Business(format!(
                "提供方动作清单协议错误: 动作 {action_id} 的 output.schema 根类型不合法: {other}"
            ))),
        },
        _ => Err(ProviderCallError::Business(format!(
            "提供方动作清单协议错误: 动作 {action_id} 的 output.schema 缺少合法 type 或 oneOf/anyOf"
        ))),
    }
}

pub(super) fn validate_options_response(value: &Value) -> Result<(), ProviderCallError> {
    let obj = value.as_object().ok_or_else(|| {
        ProviderCallError::Business("提供方动态选项协议错误: 响应必须是 JSON 对象".to_string())
    })?;
    let options = obj.get("options").and_then(Value::as_array).ok_or_else(|| {
        ProviderCallError::Business("提供方动态选项协议错误: 缺少 options 数组".to_string())
    })?;
    for option in options {
        let item = option.as_object().ok_or_else(|| {
            ProviderCallError::Business("提供方动态选项协议错误: 选项条目必须是对象".to_string())
        })?;
        if !item.contains_key("value") || item.get("value").is_some_and(Value::is_null) {
            return Err(ProviderCallError::Business(
                "提供方动态选项协议错误: 选项缺少有效 value".to_string(),
            ));
        }
        let label = item.get("label").and_then(Value::as_str).map(str::trim);
        if label.is_none_or(str::is_empty) {
            return Err(ProviderCallError::Business(
                "提供方动态选项协议错误: 选项缺少非空 label".to_string(),
            ));
        }
    }
    let has_more = match obj.get("hasMore") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => {
            return Err(ProviderCallError::Business(
                "提供方动态选项协议错误: hasMore 必须为布尔值".to_string(),
            ))
        }
    };
    let next_cursor = match obj.get("nextCursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.trim()),
        Some(_) => {
            return Err(ProviderCallError::Business(
                "提供方动态选项协议错误: nextCursor 必须为字符串或 null".to_string(),
            ))
        }
    };
    if has_more && next_cursor.is_none_or(str::is_empty) {
        return Err(ProviderCallError::Business(
            "提供方动态选项协议错误: hasMore 为 true 时必须返回非空 nextCursor".to_string(),
        ));
    }
    Ok(())
}

pub(super) fn parse_execute_outcome(value: Value) -> Result<ExecuteOutcome, ProviderCallError> {
    let obj = value.as_object().ok_or_else(|| {
        ProviderCallError::Business("动作执行响应协议错误: 顶层必须是 JSON 对象".to_string())
    })?;
    let status = obj
        .get("status")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if status != "completed" {
        return Err(ProviderCallError::Business(format!(
            "动作执行响应协议错误: status 必须为 completed，实际为 {status:?}"
        )));
    }
    let text = match obj.get("text") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            return Err(ProviderCallError::Business(
                "动作执行响应协议错误: text 必须为字符串或省略".to_string(),
            ))
        }
    };
    let data = obj.get("data").filter(|v| !v.is_null()).cloned();
    Ok(ExecuteOutcome {
        status: status.to_string(),
        text,
        data,
    })
}

pub(crate) fn validate_connection_object(raw: &Value) -> Result<ValidatedConnection, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "提供方 connection 必须是 JSON 对象".to_string())?;
    let transport = obj
        .get("transport")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if transport != "http" {
        return Err(format!("不支持的业务传输类型: {transport}"));
    }

    let base_url_str = obj
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "提供方 connection 缺少 baseUrl".to_string())?;
    let base_url = parse_loopback_http_url(base_url_str)?;
    let auth = parse_connection_auth(obj.get("auth"))?;
    Ok(ValidatedConnection { base_url, auth })
}

fn parse_loopback_http_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw).map_err(|e| format!("提供方 baseUrl 格式不合法: {e}"))?;
    if url.scheme() != "http" {
        return Err("提供方 baseUrl 必须使用 http 协议".to_string());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("提供方 baseUrl 不得包含查询参数或片段".to_string());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "提供方 baseUrl 缺少主机地址".to_string())?;
    if !is_loopback_host(host) {
        return Err(format!("提供方 baseUrl 必须指向本机回环地址，拒绝: {host}"));
    }
    Ok(url)
}

fn is_loopback_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let stripped = host.trim_start_matches('[').trim_end_matches(']');
    stripped
        .parse::<IpAddr>()
        .is_ok_and(|addr| addr.is_loopback())
}

fn parse_connection_auth(raw: Option<&Value>) -> Result<ConnectionAuth, String> {
    let auth_obj = raw
        .and_then(Value::as_object)
        .ok_or_else(|| "提供方 connection 缺少 auth 对象".to_string())?;
    match auth_obj
        .get("type")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
    {
        "none" => Ok(ConnectionAuth::None),
        "bearer" => {
            let token = auth_obj
                .get("token")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "提供方 bearer 鉴权缺少非空 token".to_string())?;
            Ok(ConnectionAuth::Bearer(token.to_string()))
        }
        other => Err(format!("不支持的提供方鉴权方式: {other}")),
    }
}

pub(super) fn join_service_path(base_url: &reqwest::Url, leaf: &str) -> Result<reqwest::Url, String> {
    let mut url = base_url.clone();
    let trimmed = url.path().trim_end_matches('/');
    let joined = if trimmed.is_empty() {
        format!("/{leaf}")
    } else {
        format!("{trimmed}/{leaf}")
    };
    url.set_path(&joined);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

pub(super) async fn decode_host_response(
    response: reqwest::Response,
    host_token: &str,
) -> Result<Value, String> {
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| format_host_transport_error("读取宿主服务响应失败", e))?;
    let sanitized = redact_secret(text.trim(), Some(host_token));
    if !status.is_success() {
        return Err(format_structured_error(
            status.as_u16(),
            &sanitized,
            "宿主服务返回错误",
        ));
    }
    if text.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(&text).map_err(|e| format!("解析宿主服务响应失败: {e}"))
}

pub(super) fn format_structured_error(status: u16, body: &str, fallback: &str) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        if let Some(error_obj) = value.get("error").and_then(Value::as_object) {
            let code = error_obj
                .get("code")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default();
            let message = error_obj
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default();
            if !code.is_empty() && !message.is_empty() {
                return format!("[{code}] {message}");
            }
            if !message.is_empty() {
                return format!("{fallback} ({status}): {message}");
            }
        }
    }
    if body.is_empty() {
        return format!("{fallback} (HTTP {status})");
    }
    format!("{fallback} (HTTP {status}): {body}")
}

pub(super) fn format_host_transport_error(label: &str, error: reqwest::Error) -> String {
    if error.is_connect() {
        format!("连接宿主服务失败: {error}")
    } else if error.is_timeout() {
        format!("等待宿主服务响应超时: {error}")
    } else {
        format!("{label}: {error}")
    }
}

pub(super) fn conn_secret(conn: &ValidatedConnection) -> Option<&str> {
    match &conn.auth {
        ConnectionAuth::Bearer(token) => Some(token.as_str()),
        ConnectionAuth::None => None,
    }
}

pub(super) fn redact_secret(text: &str, secret: Option<&str>) -> String {
    match secret {
        Some(secret) if !secret.is_empty() => text.replace(secret, "<redacted>"),
        _ => text.to_string(),
    }
}

pub(super) fn build_service_triple(
    app_id: &str,
    protocol: &str,
    version: &str,
) -> Result<ServiceTriple, String> {
    Ok(ServiceTriple {
        app_id: require_non_empty(app_id, "缺少目标应用编号 appId")?,
        protocol: normalize_protocol(protocol)?,
        version: require_non_empty(version, "缺少目标协议版本 version")?,
    })
}

pub(super) fn normalize_protocol(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(TEXT_SELECTION_PROTOCOL.to_string());
    }
    Ok(trimmed.to_string())
}

pub(super) fn normalize_arguments_object(value: &Value) -> Result<Value, String> {
    if value.is_null() {
        return Ok(json!({}));
    }
    if !value.is_object() {
        return Err("arguments 必须是 JSON 对象".to_string());
    }
    Ok(value.clone())
}

pub(super) fn require_non_empty(raw: &str, message: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(message.to_string());
    }
    Ok(trimmed.to_string())
}

pub(crate) fn parse_execute_timeout_ms(raw: Option<&Value>) -> Result<Option<u64>, String> {
    let Some(value) = raw else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    value
        .as_u64()
        .filter(|ms| *ms > 0)
        .map(Some)
        .ok_or_else(|| format!("动作执行参数 timeoutMs 必须为正整数，实际为 {value}"))
}

pub(super) fn host_metadata_timeout_policy() -> RequestTimeoutPolicy {
    RequestTimeoutPolicy {
        connect: Duration::from_secs(CONNECT_TIMEOUT_SECONDS),
        total: Some(Duration::from_secs(HOST_METADATA_TIMEOUT_SECONDS)),
    }
}

pub(super) fn provider_metadata_timeout_policy() -> RequestTimeoutPolicy {
    RequestTimeoutPolicy {
        connect: Duration::from_secs(CONNECT_TIMEOUT_SECONDS),
        total: Some(Duration::from_secs(PROVIDER_METADATA_TIMEOUT_SECONDS)),
    }
}

pub(super) fn execute_timeout_policy(timeout_ms: Option<u64>) -> RequestTimeoutPolicy {
    RequestTimeoutPolicy {
        connect: Duration::from_secs(CONNECT_TIMEOUT_SECONDS),
        total: timeout_ms.map(|ms| {
            Duration::from_millis(ms.saturating_add(EXECUTE_TRANSPORT_GUARD_MARGIN_MS))
        }),
    }
}

pub(super) fn build_client(policy: RequestTimeoutPolicy) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(policy.connect)
        .no_proxy();
    if let Some(total) = policy.total {
        builder = builder.timeout(total);
    }
    builder
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))
}

pub(super) fn env_host_endpoint() -> Result<HostEndpoint, String> {
    let url_raw = std::env::var(HOST_SERVICE_URL_ENV)
        .map_err(|_| "未检测到 FastWindow 宿主服务地址（独立运行模式不支持平台联动）".to_string())?;
    let url = reqwest::Url::parse(url_raw.trim())
        .map_err(|e| format!("宿主服务地址不合法: {e}"))?;
    let token = std::env::var(HOST_SERVICE_TOKEN_ENV)
        .map_err(|_| "未检测到 FastWindow 宿主服务访问凭据".to_string())?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err("FastWindow 宿主服务访问凭据为空".to_string());
    }
    Ok(HostEndpoint { url, token })
}

pub(super) fn new_request_id() -> String {
    let mut bytes = [0_u8; 6];
    let _ = getrandom::fill(&mut bytes);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("req-{millis}-{hex}")
}
