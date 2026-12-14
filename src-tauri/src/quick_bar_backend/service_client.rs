use std::collections::HashMap;
use std::fmt;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};

use crate::quick_bar_backend::{self, action_buttons::ActionButton};

pub(crate) const TEXT_SELECTION_PROTOCOL: &str = "text-selection.actions";
pub(crate) const EXECUTION_CANCELLED_ERROR: &str = "动作执行已取消";

const HOST_SERVICE_URL_ENV: &str = "FW_HOST_SERVICE_URL";
const HOST_SERVICE_TOKEN_ENV: &str = "FW_HOST_SERVICE_TOKEN";
const CONTROL_TOKEN_HEADER: &str = "X-FW-Control-Token";
const PROTOCOL_HEADER: &str = "X-FW-Protocol";
const PROTOCOL_VERSION_HEADER: &str = "X-FW-Protocol-Version";

const SERVICES_PATH: &str = "/services";
const SERVICES_CONNECT_PATH: &str = "/services/connect";

const CONNECT_TIMEOUT_SECONDS: u64 = 2;
const HOST_METADATA_TIMEOUT_SECONDS: u64 = 8;
const PROVIDER_METADATA_TIMEOUT_SECONDS: u64 = 15;
const EXECUTE_TRANSPORT_GUARD_MARGIN_MS: u64 = 5_000;

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServiceTriple {
    pub(crate) app_id: String,
    pub(crate) protocol: String,
    pub(crate) version: String,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) enum ConnectionAuth {
    None,
    Bearer(String),
}

impl fmt::Debug for ConnectionAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::None => f.write_str("None"),
            Self::Bearer(_) => f.write_str("Bearer(<redacted>)"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ValidatedConnection {
    pub(crate) base_url: reqwest::Url,
    pub(crate) auth: ConnectionAuth,
}

#[derive(Clone)]
pub(crate) struct HostEndpoint {
    pub(crate) url: reqwest::Url,
    pub(crate) token: String,
}

impl fmt::Debug for HostEndpoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HostEndpoint")
            .field("url", &self.url.as_str())
            .field("token", &"<redacted>")
            .finish()
    }
}

#[derive(Clone)]
enum SingleFlightOutcome {
    Connected(ValidatedConnection),
    Failed(String),
    Cancelled,
}

struct InFlightSlot {
    tx: watch::Sender<Option<SingleFlightOutcome>>,
}

enum SingleFlightTicket<'a> {
    Leader(SingleFlightLeaderGuard<'a>),
    Follower(watch::Receiver<Option<SingleFlightOutcome>>),
}

struct SingleFlightLeaderGuard<'a> {
    in_flight: &'a Mutex<HashMap<ServiceTriple, Arc<InFlightSlot>>>,
    triple: ServiceTriple,
    slot: Arc<InFlightSlot>,
    completed: bool,
}

impl SingleFlightLeaderGuard<'_> {
    fn complete(mut self, outcome: SingleFlightOutcome) {
        self.completed = true;
        self.release(outcome);
    }

    fn release(&self, outcome: SingleFlightOutcome) {
        if let Ok(mut guard) = self.in_flight.lock() {
            if guard
                .get(&self.triple)
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.slot))
            {
                guard.remove(&self.triple);
            }
        }
        let _ = self.slot.tx.send(Some(outcome));
    }
}

impl Drop for SingleFlightLeaderGuard<'_> {
    fn drop(&mut self) {
        if !self.completed {
            self.release(SingleFlightOutcome::Cancelled);
        }
    }
}

#[derive(Default)]
pub(crate) struct ServiceConnectionCache {
    entries: Mutex<HashMap<ServiceTriple, ValidatedConnection>>,
    in_flight: Mutex<HashMap<ServiceTriple, Arc<InFlightSlot>>>,
}

impl ServiceConnectionCache {
    pub(crate) fn get(&self, triple: &ServiceTriple) -> Option<ValidatedConnection> {
        self.entries
            .lock()
            .ok()
            .and_then(|map| map.get(triple).cloned())
    }

    pub(crate) fn insert(&self, triple: ServiceTriple, conn: ValidatedConnection) {
        if let Ok(mut map) = self.entries.lock() {
            map.insert(triple, conn);
        }
    }

    pub(crate) fn invalidate_if_same(
        &self,
        triple: &ServiceTriple,
        expected: &ValidatedConnection,
    ) {
        if let Ok(mut map) = self.entries.lock() {
            if map.get(triple) == Some(expected) {
                map.remove(triple);
            }
        }
    }

    pub(crate) async fn get_or_connect(
        &self,
        host: &HostEndpoint,
        triple: &ServiceTriple,
    ) -> Result<ValidatedConnection, String> {
        loop {
            if let Some(conn) = self.get(triple) {
                return Ok(conn);
            }
            match self.acquire_single_flight(triple)? {
                SingleFlightTicket::Follower(mut rx) => {
                    if rx.wait_for(Option::is_some).await.is_err() {
                        continue;
                    }
                    let outcome = rx.borrow().clone();
                    match outcome {
                        Some(SingleFlightOutcome::Connected(conn)) => return Ok(conn),
                        Some(SingleFlightOutcome::Failed(err)) => return Err(err),
                        Some(SingleFlightOutcome::Cancelled) | None => continue,
                    }
                }
                SingleFlightTicket::Leader(leader_guard) => {
                    let fetched = connect_at_host(host, triple).await;
                    match &fetched {
                        Ok(conn) => {
                            self.insert(triple.clone(), conn.clone());
                            leader_guard.complete(SingleFlightOutcome::Connected(conn.clone()));
                        }
                        Err(err) => {
                            leader_guard.complete(SingleFlightOutcome::Failed(err.clone()));
                        }
                    }
                    return fetched;
                }
            }
        }
    }

    fn acquire_single_flight(&self, triple: &ServiceTriple) -> Result<SingleFlightTicket<'_>, String> {
        let mut guard = self
            .in_flight
            .lock()
            .map_err(|_| "服务连接缓存锁定失败".to_string())?;
        if let Some(existing) = guard.get(triple) {
            return Ok(SingleFlightTicket::Follower(existing.tx.subscribe()));
        }
        let (tx, _rx) = watch::channel(None);
        let slot = Arc::new(InFlightSlot { tx });
        guard.insert(triple.clone(), Arc::clone(&slot));
        Ok(SingleFlightTicket::Leader(SingleFlightLeaderGuard {
            in_flight: &self.in_flight,
            triple: triple.clone(),
            slot,
            completed: false,
        }))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscoverParams {
    #[serde(default)]
    protocol: String,
    #[serde(default)]
    include_icon: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListActionsParams {
    app_id: String,
    #[serde(default)]
    protocol: String,
    version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryOptionsParams {
    app_id: String,
    #[serde(default)]
    protocol: String,
    version: String,
    action_id: String,
    parameter: String,
    #[serde(default)]
    arguments: Value,
    #[serde(default)]
    search: Option<String>,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    limit: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecuteParams {
    app_id: String,
    #[serde(default)]
    protocol: String,
    version: String,
    action_id: String,
    #[serde(default)]
    arguments: Value,
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default)]
    timeout_ms: Option<Value>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ExecuteOutcome {
    pub(crate) status: String,
    pub(crate) text: Option<String>,
    pub(crate) data: Option<Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RequestTimeoutPolicy {
    connect: Duration,
    total: Option<Duration>,
}

#[derive(Debug)]
enum ProviderCallError {
    PreDeliveryConnect(String),
    Unauthorized(String),
    PostDeliveryTransport(String),
    Business(String),
}

pub(crate) async fn discover(params: Value) -> Result<Value, String> {
    let host = env_host_endpoint()?;
    discover_at_host(&host, params).await
}

pub(crate) async fn list_actions(
    cache: &ServiceConnectionCache,
    params: Value,
) -> Result<Value, String> {
    let host = env_host_endpoint()?;
    let input: ListActionsParams = quick_bar_backend::decode_params(params)?;
    let triple = build_service_triple(&input.app_id, &input.protocol, &input.version)?;
    list_actions_with_host(&host, cache, &triple).await
}

pub(crate) async fn query_options(
    cache: &ServiceConnectionCache,
    params: Value,
) -> Result<Value, String> {
    let host = env_host_endpoint()?;
    let input: QueryOptionsParams = quick_bar_backend::decode_params(params)?;
    query_options_with_host(&host, cache, input).await
}

pub(crate) async fn execute_cancellable(
    cache: &ServiceConnectionCache,
    params: Value,
    cancel_rx: oneshot::Receiver<()>,
) -> Result<Value, String> {
    let host = env_host_endpoint()?;
    let input: ExecuteParams = quick_bar_backend::decode_params(params)?;
    let outcome = execute_with_host(&host, cache, input, cancel_rx).await?;
    Ok(json!({
        "status": outcome.status,
        "text": outcome.text,
        "data": outcome.data,
    }))
}

pub(crate) async fn execute_for_button(
    cache: &ServiceConnectionCache,
    button: &ActionButton,
    selected_text: &str,
    cancel_rx: oneshot::Receiver<()>,
) -> Result<ExecuteOutcome, String> {
    let host = env_host_endpoint()?;
    let mut arguments = button
        .fixed_arguments
        .as_object()
        .cloned()
        .unwrap_or_default();
    arguments.insert(
        button.selection_param.clone(),
        Value::String(selected_text.to_string()),
    );
    let input = ExecuteParams {
        app_id: button.app_id.clone(),
        protocol: button.protocol.clone(),
        version: button.version.clone(),
        action_id: button.action_id.clone(),
        arguments: Value::Object(arguments),
        request_id: Some(new_request_id()),
        timeout_ms: None,
    };
    execute_with_host(&host, cache, input, cancel_rx).await
}

async fn discover_at_host(host: &HostEndpoint, params: Value) -> Result<Value, String> {
    let input: DiscoverParams = if params.is_null() {
        DiscoverParams {
            protocol: TEXT_SELECTION_PROTOCOL.to_string(),
            include_icon: false,
        }
    } else {
        quick_bar_backend::decode_params(params)?
    };
    let protocol = normalize_protocol(&input.protocol)?;
    let mut url = host.url.clone();
    url.set_path(SERVICES_PATH);
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("protocol", &protocol);
        if input.include_icon {
            query.append_pair("includeIcon", "true");
        }
    }
    let client = build_client(host_metadata_timeout_policy())?;
    let response = client
        .get(url)
        .header(CONTROL_TOKEN_HEADER, &host.token)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format_host_transport_error("发现宿主服务失败", e))?;
    decode_host_response(response, &host.token).await
}

async fn connect_at_host(
    host: &HostEndpoint,
    triple: &ServiceTriple,
) -> Result<ValidatedConnection, String> {
    let mut url = host.url.clone();
    url.set_path(SERVICES_CONNECT_PATH);
    url.set_query(None);
    let body_bytes = serde_json::to_vec(&json!({
        "appId": triple.app_id,
        "protocol": triple.protocol,
        "version": triple.version,
    }))
    .map_err(|e| format!("构造服务连接请求失败: {e}"))?;

    let client = build_client(host_metadata_timeout_policy())?;
    let response = client
        .post(url)
        .header(CONTROL_TOKEN_HEADER, &host.token)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .body(body_bytes)
        .send()
        .await
        .map_err(|e| format_host_transport_error("向宿主索取服务连接失败", e))?;

    let payload = decode_host_response(response, &host.token).await?;
    let raw_connection = payload
        .get("connection")
        .ok_or_else(|| "宿主连接响应缺少 connection 对象".to_string())?;
    validate_connection_object(raw_connection)
}

async fn list_actions_with_host(
    host: &HostEndpoint,
    cache: &ServiceConnectionCache,
    triple: &ServiceTriple,
) -> Result<Value, String> {
    for attempt in 0..2 {
        let conn = cache.get_or_connect(host, triple).await?;
        match send_list_actions(&conn, triple).await {
            Ok(value) => return Ok(value),
            Err(ProviderCallError::Business(msg)) => return Err(msg),
            Err(
                ProviderCallError::PreDeliveryConnect(msg)
                | ProviderCallError::Unauthorized(msg)
                | ProviderCallError::PostDeliveryTransport(msg),
            ) => {
                cache.invalidate_if_same(triple, &conn);
                if attempt == 1 {
                    return Err(msg);
                }
            }
        }
    }
    Err("获取提供方动作清单失败".to_string())
}

async fn query_options_with_host(
    host: &HostEndpoint,
    cache: &ServiceConnectionCache,
    input: QueryOptionsParams,
) -> Result<Value, String> {
    let triple = build_service_triple(&input.app_id, &input.protocol, &input.version)?;
    let action_id = require_non_empty(&input.action_id, "查询选项缺少 actionId")?;
    let parameter = require_non_empty(&input.parameter, "查询选项缺少 parameter")?;
    let arguments = normalize_arguments_object(&input.arguments)?;
    let mut payload = json!({
        "actionId": action_id,
        "parameter": parameter,
        "arguments": arguments,
    });
    if let Some(search) = input.search.filter(|value| !value.is_empty()) {
        payload["search"] = Value::String(search);
    }
    if let Some(cursor) = input.cursor {
        payload["cursor"] = Value::String(cursor);
    }
    if let Some(limit) = input.limit {
        payload["limit"] = json!(limit);
    }

    for attempt in 0..2 {
        let conn = cache.get_or_connect(host, &triple).await?;
        match send_query_options(&conn, &triple, &payload).await {
            Ok(value) => return Ok(value),
            Err(ProviderCallError::Business(msg)) => return Err(msg),
            Err(
                ProviderCallError::PreDeliveryConnect(msg)
                | ProviderCallError::Unauthorized(msg)
                | ProviderCallError::PostDeliveryTransport(msg),
            ) => {
                cache.invalidate_if_same(&triple, &conn);
                if attempt == 1 {
                    return Err(msg);
                }
            }
        }
    }
    Err("查询提供方动态选项失败".to_string())
}

async fn execute_with_host(
    host: &HostEndpoint,
    cache: &ServiceConnectionCache,
    input: ExecuteParams,
    mut cancel_rx: oneshot::Receiver<()>,
) -> Result<ExecuteOutcome, String> {
    let triple = build_service_triple(&input.app_id, &input.protocol, &input.version)?;
    let action_id = require_non_empty(&input.action_id, "执行动作缺少 actionId")?;
    let arguments = normalize_arguments_object(&input.arguments)?;
    let timeout_ms = parse_execute_timeout_ms(input.timeout_ms.as_ref())?;
    let request_id = input
        .request_id
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(new_request_id);

    let mut payload = json!({
        "actionId": action_id,
        "arguments": arguments,
        "requestId": request_id,
    });
    if let Some(timeout_ms) = timeout_ms {
        payload["timeoutMs"] = json!(timeout_ms);
    }

    for attempt in 0..2 {
        let conn = tokio::select! {
            res = cache.get_or_connect(host, &triple) => res?,
            _ = &mut cancel_rx => return Err(EXECUTION_CANCELLED_ERROR.to_string()),
        };
        let attempt_result = tokio::select! {
            res = send_execute(&conn, &triple, &payload, timeout_ms) => res,
            _ = &mut cancel_rx => return Err(EXECUTION_CANCELLED_ERROR.to_string()),
        };
        match attempt_result {
            Ok(outcome) => return Ok(outcome),
            Err(ProviderCallError::Business(msg)) => return Err(msg),
            Err(ProviderCallError::PostDeliveryTransport(msg)) => {
                // 请求已发出后连接中断：仅驱逐连接缓存，绝不自动重放可能产生副作用的写操作。
                cache.invalidate_if_same(&triple, &conn);
                return Err(msg);
            }
            Err(ProviderCallError::PreDeliveryConnect(msg) | ProviderCallError::Unauthorized(msg)) => {
                cache.invalidate_if_same(&triple, &conn);
                if attempt == 1 {
                    return Err(msg);
                }
            }
        }
    }
    Err("执行提供方动作失败".to_string())
}

async fn send_list_actions(
    conn: &ValidatedConnection,
    triple: &ServiceTriple,
) -> Result<Value, ProviderCallError> {
    let url = join_service_path(&conn.base_url, "actions")
        .map_err(ProviderCallError::Business)?;
    let client = build_client(provider_metadata_timeout_policy())
        .map_err(ProviderCallError::Business)?;
    let request = apply_provider_headers(client.get(url), conn, triple);
    let response = send_provider_request(request, "获取提供方动作清单失败", conn).await?;
    let value = decode_provider_response(response, conn, "获取提供方动作清单失败").await?;
    validate_actions_response(&value)?;
    Ok(value)
}

async fn send_query_options(
    conn: &ValidatedConnection,
    triple: &ServiceTriple,
    payload: &Value,
) -> Result<Value, ProviderCallError> {
    let url = join_service_path(&conn.base_url, "options")
        .map_err(ProviderCallError::Business)?;
    let client = build_client(provider_metadata_timeout_policy())
        .map_err(ProviderCallError::Business)?;
    let body = serde_json::to_vec(payload)
        .map_err(|e| ProviderCallError::Business(format!("序列化选项查询失败: {e}")))?;
    let request = apply_provider_headers(client.post(url), conn, triple)
        .header("Content-Type", "application/json")
        .body(body);
    let response = send_provider_request(request, "查询提供方动态选项失败", conn).await?;
    let value = decode_provider_response(response, conn, "查询提供方动态选项失败").await?;
    validate_options_response(&value)?;
    Ok(value)
}

async fn send_execute(
    conn: &ValidatedConnection,
    triple: &ServiceTriple,
    payload: &Value,
    timeout_ms: Option<u64>,
) -> Result<ExecuteOutcome, ProviderCallError> {
    let url = join_service_path(&conn.base_url, "execute")
        .map_err(ProviderCallError::Business)?;
    let client = build_client(execute_timeout_policy(timeout_ms))
        .map_err(ProviderCallError::Business)?;
    let body = serde_json::to_vec(payload)
        .map_err(|e| ProviderCallError::Business(format!("序列化动作执行请求失败: {e}")))?;
    let request = apply_provider_headers(client.post(url), conn, triple)
        .header("Content-Type", "application/json")
        .body(body);
    let response = send_provider_request(request, "动作执行连接在接收回执前中断", conn).await?;
    let value = decode_provider_response(response, conn, "读取动作执行回执失败").await?;
    parse_execute_outcome(value)
}

fn apply_provider_headers(
    builder: reqwest::RequestBuilder,
    conn: &ValidatedConnection,
    triple: &ServiceTriple,
) -> reqwest::RequestBuilder {
    let builder = builder
        .header("Accept", "application/json")
        .header(PROTOCOL_HEADER, &triple.protocol)
        .header(PROTOCOL_VERSION_HEADER, &triple.version);
    match &conn.auth {
        ConnectionAuth::Bearer(token) => builder.header("Authorization", format!("Bearer {token}")),
        ConnectionAuth::None => builder,
    }
}

async fn send_provider_request(
    request: reqwest::RequestBuilder,
    post_delivery_label: &str,
    conn: &ValidatedConnection,
) -> Result<reqwest::Response, ProviderCallError> {
    request.send().await.map_err(|error| {
        let message = redact_secret(&error.to_string(), conn_secret(conn));
        if error.is_connect() {
            ProviderCallError::PreDeliveryConnect(format!("连接提供方服务失败: {message}"))
        } else if error.is_timeout() {
            ProviderCallError::PostDeliveryTransport(format!(
                "{post_delivery_label}（请求超时，结果未知，未自动重放）: {message}"
            ))
        } else {
            ProviderCallError::PostDeliveryTransport(format!(
                "{post_delivery_label}（结果未知，未自动重放）: {message}"
            ))
        }
    })
}

async fn decode_provider_response(
    response: reqwest::Response,
    conn: &ValidatedConnection,
    read_label: &str,
) -> Result<Value, ProviderCallError> {
    let status = response.status();
    let text = response.text().await.map_err(|error| {
        let message = redact_secret(&error.to_string(), conn_secret(conn));
        ProviderCallError::PostDeliveryTransport(format!(
            "{read_label}（连接在回执完成前中断，结果未知，未自动重放）: {message}"
        ))
    })?;
    let sanitized = redact_secret(text.trim(), conn_secret(conn));

    if status == reqwest::StatusCode::UNAUTHORIZED {
        let msg = format_structured_error(status.as_u16(), &sanitized, "提供方业务令牌无效");
        return Err(ProviderCallError::Unauthorized(msg));
    }
    if !status.is_success() {
        let msg = format_structured_error(status.as_u16(), &sanitized, "提供方返回业务错误");
        return Err(ProviderCallError::Business(msg));
    }
    serde_json::from_str::<Value>(&text).map_err(|e| {
        ProviderCallError::PostDeliveryTransport(format!("提供方响应不是合法 JSON: {e}"))
    })
}

fn validate_actions_response(value: &Value) -> Result<(), ProviderCallError> {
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

fn validate_options_response(value: &Value) -> Result<(), ProviderCallError> {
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

fn parse_execute_outcome(value: Value) -> Result<ExecuteOutcome, ProviderCallError> {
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

fn join_service_path(base_url: &reqwest::Url, leaf: &str) -> Result<reqwest::Url, String> {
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

async fn decode_host_response(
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

fn format_structured_error(status: u16, body: &str, fallback: &str) -> String {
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

fn format_host_transport_error(label: &str, error: reqwest::Error) -> String {
    if error.is_connect() {
        format!("连接宿主服务失败: {error}")
    } else if error.is_timeout() {
        format!("等待宿主服务响应超时: {error}")
    } else {
        format!("{label}: {error}")
    }
}

fn conn_secret(conn: &ValidatedConnection) -> Option<&str> {
    match &conn.auth {
        ConnectionAuth::Bearer(token) => Some(token.as_str()),
        ConnectionAuth::None => None,
    }
}

fn redact_secret(text: &str, secret: Option<&str>) -> String {
    match secret {
        Some(secret) if !secret.is_empty() => text.replace(secret, "<redacted>"),
        _ => text.to_string(),
    }
}

fn build_service_triple(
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

fn normalize_protocol(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(TEXT_SELECTION_PROTOCOL.to_string());
    }
    Ok(trimmed.to_string())
}

fn normalize_arguments_object(value: &Value) -> Result<Value, String> {
    if value.is_null() {
        return Ok(json!({}));
    }
    if !value.is_object() {
        return Err("arguments 必须是 JSON 对象".to_string());
    }
    Ok(value.clone())
}

fn require_non_empty(raw: &str, message: &str) -> Result<String, String> {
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

fn host_metadata_timeout_policy() -> RequestTimeoutPolicy {
    RequestTimeoutPolicy {
        connect: Duration::from_secs(CONNECT_TIMEOUT_SECONDS),
        total: Some(Duration::from_secs(HOST_METADATA_TIMEOUT_SECONDS)),
    }
}

fn provider_metadata_timeout_policy() -> RequestTimeoutPolicy {
    RequestTimeoutPolicy {
        connect: Duration::from_secs(CONNECT_TIMEOUT_SECONDS),
        total: Some(Duration::from_secs(PROVIDER_METADATA_TIMEOUT_SECONDS)),
    }
}

fn execute_timeout_policy(timeout_ms: Option<u64>) -> RequestTimeoutPolicy {
    RequestTimeoutPolicy {
        connect: Duration::from_secs(CONNECT_TIMEOUT_SECONDS),
        total: timeout_ms.map(|ms| {
            Duration::from_millis(ms.saturating_add(EXECUTE_TRANSPORT_GUARD_MARGIN_MS))
        }),
    }
}

fn build_client(policy: RequestTimeoutPolicy) -> Result<reqwest::Client, String> {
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

fn env_host_endpoint() -> Result<HostEndpoint, String> {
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

fn new_request_id() -> String {
    let mut bytes = [0_u8; 6];
    let _ = getrandom::fill(&mut bytes);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("req-{millis}-{hex}")
}

#[cfg(test)]
#[path = "service_client_tests.rs"]
mod tests;
