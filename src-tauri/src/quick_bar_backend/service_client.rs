use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};

use crate::quick_bar_backend::{self, action_buttons::ActionButton};

#[path = "service_client_protocol.rs"]
mod protocol;

pub(crate) use protocol::{parse_execute_timeout_ms, validate_connection_object};
use protocol::{
    build_client, build_service_triple, conn_secret, decode_host_response, env_host_endpoint,
    execute_timeout_policy, format_host_transport_error, format_structured_error,
    host_metadata_timeout_policy, join_service_path, new_request_id, normalize_arguments_object,
    normalize_protocol, parse_execute_outcome, provider_metadata_timeout_policy, redact_secret,
    require_non_empty, validate_actions_response, validate_options_response,
};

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

#[cfg(test)]
#[path = "service_client_test.rs"]
mod tests;
