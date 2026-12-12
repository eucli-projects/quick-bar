use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::oneshot;

use crate::quick_bar_backend::{self, registry::RegistryButton};

/// 宿主不可达时的建连上限：所有请求共用，保证 2 秒内快速失败。
const CONNECT_TIMEOUT_SECONDS: u64 = 2;
/// 元信息查询（list / query_options）的独立总超时：为 allowLaunch 冷启动留出余量。
const METADATA_REQUEST_TIMEOUT_SECONDS: u64 = 20;
/// 能力执行透传 timeoutMs 时，客户端只额外保留的传输保护余量。
const INVOKE_TRANSPORT_GUARD_MARGIN_MS: u64 = 5_000;

const CAPABILITIES_PATH: &str = "/capabilities";
const CAPABILITY_INVOKE_PATH: &str = "/capability/invoke";
const CAPABILITY_OPTIONS_PATH: &str = "/capability/query-options";
const CONTROL_TOKEN_HEADER: &str = "X-FW-Control-Token";
const TIMEOUT_HEADER: &str = "X-FW-Timeout-Ms";

pub(crate) const CAPABILITY_CANCELLED_ERROR: &str = "能力调用已取消";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostCapabilityListParams {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    launch_policy: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostCapabilityInvokeRequest<'a> {
    app: &'a Value,
    capability_id: &'a str,
    input: &'a str,
    config: &'a Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RequestTimeoutPolicy {
    connect: Duration,
    total: Option<Duration>,
}

pub(crate) async fn list(params: Value) -> Result<Value, String> {
    list_at_endpoint(endpoint_url()?, &endpoint_token()?, params).await
}

pub(crate) async fn query_options(params: Value) -> Result<Value, String> {
    query_options_at_endpoint(endpoint_url()?, &endpoint_token()?, params).await
}

pub(crate) async fn invoke_cancellable(
    params: Value,
    cancel_rx: oneshot::Receiver<()>,
) -> Result<Value, String> {
    invoke_at_endpoint(endpoint_url()?, &endpoint_token()?, params, cancel_rx).await
}

pub(crate) async fn invoke_for_button(
    button: &RegistryButton,
    selected_text: &str,
    cancel_rx: oneshot::Receiver<()>,
) -> Result<Value, String> {
    let request = HostCapabilityInvokeRequest {
        app: &button.app,
        capability_id: &button.capability_id,
        input: selected_text,
        config: &button.config,
    };
    let params = serde_json::to_value(request).map_err(|e| format!("生成能力调用请求失败: {e}"))?;
    invoke_cancellable(params, cancel_rx).await
}

async fn list_at_endpoint(
    mut endpoint: reqwest::Url,
    token: &str,
    params: Value,
) -> Result<Value, String> {
    let request: HostCapabilityListParams = if params.is_null() {
        HostCapabilityListParams {
            app_id: String::new(),
            launch_policy: String::new(),
        }
    } else {
        quick_bar_backend::decode_params(params)?
    };
    let launch_policy = normalize_launch_policy(&request.launch_policy)?;
    endpoint.set_path(CAPABILITIES_PATH);
    {
        let mut query = endpoint.query_pairs_mut();
        query.append_pair("launchPolicy", launch_policy);
        let app_id = request.app_id.trim();
        if !app_id.is_empty() {
            query.append_pair("appId", app_id);
        }
    }
    let client = build_metadata_client()?;
    let response = client
        .get(endpoint)
        .header(CONTROL_TOKEN_HEADER, token)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| request_stage_error("读取宿主能力失败", e))?;
    decode_response(response).await
}

async fn query_options_at_endpoint(
    mut endpoint: reqwest::Url,
    token: &str,
    params: Value,
) -> Result<Value, String> {
    endpoint.set_path(CAPABILITY_OPTIONS_PATH);
    let client = build_metadata_client()?;
    let response = client
        .post(endpoint)
        .header(CONTROL_TOKEN_HEADER, token)
        .header("Accept", "application/json")
        .json(&params)
        .send()
        .await
        .map_err(|e| request_stage_error("调用宿主能力失败", e))?;
    decode_response(response).await
}

async fn invoke_at_endpoint(
    mut endpoint: reqwest::Url,
    token: &str,
    params: Value,
    cancel_rx: oneshot::Receiver<()>,
) -> Result<Value, String> {
    let timeout_ms = parse_invoke_timeout_ms(&params)?;
    endpoint.set_path(CAPABILITY_INVOKE_PATH);
    let client = build_invoke_client(timeout_ms)?;
    let mut request = client
        .post(endpoint)
        .header(CONTROL_TOKEN_HEADER, token)
        .header("Accept", "application/json")
        .json(&params);
    if let Some(timeout_ms) = timeout_ms {
        request = request.header(TIMEOUT_HEADER, timeout_ms.to_string());
    }
    let exchange = async {
        let response = request
            .send()
            .await
            .map_err(|e| request_stage_error("调用宿主能力失败", e))?;
        decode_response(response).await
    };
    tokio::select! {
        result = exchange => result,
        _ = cancel_rx => Err(CAPABILITY_CANCELLED_ERROR.to_string()),
    }
}

/// 解析可选的 `timeoutMs`：缺省时返回 `None`（由下游业务端作唯一权威超时判决），
/// 显式提供时必须是正整数，否则快速失败且不发起任何请求。
fn parse_invoke_timeout_ms(params: &Value) -> Result<Option<u64>, String> {
    let Some(value) = params.get("timeoutMs") else {
        return Ok(None);
    };
    value
        .as_u64()
        .filter(|timeout_ms| *timeout_ms > 0)
        .map(Some)
        .ok_or_else(|| format!("能力调用参数 timeoutMs 必须为正整数，实际为 {value}"))
}

fn normalize_launch_policy(value: &str) -> Result<&'static str, String> {
    match value.trim() {
        "" | "runningOnly" => Ok("runningOnly"),
        "allowLaunch" => Ok("allowLaunch"),
        other => Err(format!("能力读取策略不合法: {other}")),
    }
}

async fn decode_response(response: reqwest::Response) -> Result<Value, String> {
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| request_stage_error("读取宿主能力响应失败", e))?;
    if !status.is_success() {
        return Err(format_host_error(status.as_u16(), &text));
    }
    if text.trim().is_empty() {
        return Ok(serde_json::json!({}));
    }
    serde_json::from_str(&text).map_err(|e| format!("解析宿主能力响应失败: {e}"))
}

fn format_host_error(status: u16, body: &str) -> String {
    let trimmed = body.trim();
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        if let Some(error) = value.get("error").and_then(Value::as_str) {
            let error = error.trim();
            if !error.is_empty() {
                return format!("宿主能力服务返回 {status}: {error}");
            }
        }
    }
    format!("宿主能力服务返回 {status}: {trimmed}")
}

fn request_stage_error(fallback: &str, error: reqwest::Error) -> String {
    if error.is_connect() {
        format!("连接宿主能力服务失败: {error}")
    } else if error.is_timeout() {
        format!("等待宿主能力响应超时: {error}")
    } else {
        format!("{fallback}: {error}")
    }
}

fn invoke_timeout_policy(timeout_ms: Option<u64>) -> RequestTimeoutPolicy {
    RequestTimeoutPolicy {
        connect: Duration::from_secs(CONNECT_TIMEOUT_SECONDS),
        total: timeout_ms.map(|timeout_ms| {
            Duration::from_millis(timeout_ms.saturating_add(INVOKE_TRANSPORT_GUARD_MARGIN_MS))
        }),
    }
}

fn metadata_timeout_policy() -> RequestTimeoutPolicy {
    RequestTimeoutPolicy {
        connect: Duration::from_secs(CONNECT_TIMEOUT_SECONDS),
        total: Some(Duration::from_secs(METADATA_REQUEST_TIMEOUT_SECONDS)),
    }
}

fn build_invoke_client(timeout_ms: Option<u64>) -> Result<reqwest::Client, String> {
    build_client(invoke_timeout_policy(timeout_ms))
}

fn build_metadata_client() -> Result<reqwest::Client, String> {
    build_client(metadata_timeout_policy())
}

fn build_client(policy: RequestTimeoutPolicy) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().connect_timeout(policy.connect);
    if let Some(total) = policy.total {
        builder = builder.timeout(total);
    }
    builder
        .build()
        .map_err(|e| format!("创建宿主能力访问客户端失败: {e}"))
}

fn endpoint_url() -> Result<reqwest::Url, String> {
    let value = std::env::var("FW_HOST_CAPABILITY_URL")
        .map_err(|_| "环境变量 FW_HOST_CAPABILITY_URL 未设置".to_string())?;
    reqwest::Url::parse(value.trim()).map_err(|e| format!("宿主能力地址不合法: {e}"))
}

fn endpoint_token() -> Result<String, String> {
    let token = std::env::var("FW_HOST_CAPABILITY_TOKEN")
        .map_err(|_| "环境变量 FW_HOST_CAPABILITY_TOKEN 未设置".to_string())?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err("环境变量 FW_HOST_CAPABILITY_TOKEN 为空".to_string());
    }
    Ok(token)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use proptest::prelude::*;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::oneshot;
    use tokio::time::timeout;

    use super::*;

    #[derive(Debug)]
    struct MockRequest {
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    impl MockRequest {
        fn header(&self, name: &str) -> Option<&str> {
            self.headers
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.as_str())
        }

        fn json_body(&self) -> Value {
            serde_json::from_slice(&self.body).expect("mock 请求体必须是 JSON")
        }
    }

    async fn read_http_request(stream: &mut TcpStream) -> MockRequest {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 1024];
        let header_end = loop {
            let read = timeout(Duration::from_secs(5), stream.read(&mut chunk))
                .await
                .expect("读取 mock 请求头超时")
                .expect("读取 mock 请求头失败");
            assert_ne!(read, 0, "mock 请求在请求头完成前被关闭");
            buffer.extend_from_slice(&chunk[..read]);
            if let Some(position) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                break position + 4;
            }
        };
        let header = String::from_utf8_lossy(&buffer[..header_end]).to_string();
        let mut lines = header.split("\r\n");
        let request_line = lines.next().unwrap_or_default();
        let mut request_parts = request_line.split_whitespace();
        let method = request_parts.next().unwrap_or_default().to_string();
        let path = request_parts.next().unwrap_or_default().to_string();
        let mut headers = Vec::new();
        let mut content_length = 0usize;
        for line in lines {
            let Some((key, value)) = line.split_once(':') else {
                continue;
            };
            let key = key.trim().to_string();
            let value = value.trim().to_string();
            if key.eq_ignore_ascii_case("content-length") {
                content_length = value.parse::<usize>().unwrap_or(0);
            }
            headers.push((key, value));
        }
        let mut body = buffer[header_end..].to_vec();
        while body.len() < content_length {
            let read = timeout(Duration::from_secs(5), stream.read(&mut chunk))
                .await
                .expect("读取 mock 请求体超时")
                .expect("读取 mock 请求体失败");
            assert_ne!(read, 0, "mock 请求体不完整");
            body.extend_from_slice(&chunk[..read]);
        }
        body.truncate(content_length);
        MockRequest {
            method,
            path,
            headers,
            body,
        }
    }

    async fn write_http_response(stream: &mut TcpStream, status: u16, body: &str) {
        let response = format!(
            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream
            .write_all(response.as_bytes())
            .await
            .expect("写入 mock 响应失败");
        stream.flush().await.expect("刷新 mock 响应失败");
    }

    async fn spawn_single_request_server(
        status: u16,
        response_body: &'static str,
    ) -> (reqwest::Url, tokio::task::JoinHandle<MockRequest>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("监听本地 mock 端口失败");
        let address = listener.local_addr().expect("读取 mock 端口失败");
        let endpoint = reqwest::Url::parse(&format!("http://{address}")).expect("mock 地址不合法");
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("接受 mock 连接失败");
            let request = read_http_request(&mut stream).await;
            write_http_response(&mut stream, status, response_body).await;
            request
        });
        (endpoint, server)
    }

    fn invoke_params(timeout_ms: Option<Value>) -> Value {
        let mut params = json!({
            "app": { "id": "demo-app" },
            "capabilityId": "demo",
            "input": "hi",
            "config": {},
        });
        if let Some(timeout_ms) = timeout_ms {
            params["timeoutMs"] = timeout_ms;
        }
        params
    }

    #[test]
    fn invoke_timeout_policy_has_no_short_default_truncation() {
        let default_policy = invoke_timeout_policy(None);
        assert_eq!(default_policy.connect, Duration::from_secs(2));
        assert_eq!(
            default_policy.total, None,
            "未显式传 timeoutMs 时不得再设置短硬编码总超时"
        );

        let explicit_policy = invoke_timeout_policy(Some(1_500));
        assert_eq!(explicit_policy.connect, Duration::from_secs(2));
        assert_eq!(
            explicit_policy.total,
            Some(Duration::from_millis(6_500)),
            "显式 timeoutMs 时客户端只保留 +5000ms 的传输保护余量"
        );
        let saturated_policy = invoke_timeout_policy(Some(u64::MAX));
        assert_eq!(
            saturated_policy.total,
            Some(Duration::from_millis(u64::MAX)),
            "极大 timeoutMs 必须饱和而非算术溢出"
        );
        build_invoke_client(None).expect("默认能力执行客户端应能按策略创建");
    }

    #[test]
    fn metadata_timeout_policy_is_independent_from_invoke() {
        let policy = metadata_timeout_policy();
        assert_eq!(policy.connect, Duration::from_secs(2));
        assert_eq!(policy.total, Some(Duration::from_secs(20)));
    }

    #[tokio::test]
    async fn metadata_requests_hit_expected_endpoints() {
        let (endpoint, server) = spawn_single_request_server(200, r#"{"capabilities":[]}"#).await;
        let result = list_at_endpoint(
            endpoint,
            "test-token",
            json!({ "launchPolicy": "allowLaunch", "appId": " demo " }),
        )
        .await
        .expect("元信息列表查询应成功");
        assert_eq!(result["capabilities"], json!([]));
        let request = server.await.expect("mock 服务端应正常结束");
        assert_eq!(request.method, "GET");
        assert_eq!(
            request.path,
            "/capabilities?launchPolicy=allowLaunch&appId=demo"
        );
        assert_eq!(request.header("x-fw-control-token"), Some("test-token"));

        let (endpoint, server) = spawn_single_request_server(200, r#"{"options":[]}"#).await;
        let result = query_options_at_endpoint(
            endpoint,
            "test-token",
            json!({ "capabilityId": "demo", "optionSource": "language" }),
        )
        .await
        .expect("元信息选项查询应成功");
        assert_eq!(result["options"], json!([]));
        let request = server.await.expect("mock 服务端应正常结束");
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/capability/query-options");
        assert_eq!(request.json_body()["optionSource"], "language");
    }

    #[tokio::test]
    async fn invoke_without_timeout_ms_sends_no_timeout_header() {
        let (endpoint, server) = spawn_single_request_server(200, r#"{"text":"hello"}"#).await;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let result = invoke_at_endpoint(endpoint, "test-token", invoke_params(None), cancel_rx)
            .await
            .expect("默认能力调用应成功");
        assert_eq!(result["text"], "hello");
        let request = server.await.expect("mock 服务端应正常结束");
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/capability/invoke");
        assert_eq!(request.header("x-fw-control-token"), Some("test-token"));
        assert_eq!(
            request.header("x-fw-timeout-ms"),
            None,
            "未传 timeoutMs 时不得写入 X-FW-Timeout-Ms"
        );
        assert_eq!(request.json_body()["input"], "hi");
    }

    #[tokio::test]
    async fn invoke_with_timeout_ms_passes_header_through() {
        let (endpoint, server) = spawn_single_request_server(200, r#"{"text":"done"}"#).await;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let result = invoke_at_endpoint(
            endpoint,
            "test-token",
            invoke_params(Some(json!(1_500))),
            cancel_rx,
        )
        .await
        .expect("透传 timeoutMs 的能力调用应成功");
        assert_eq!(result["text"], "done");
        let request = server.await.expect("mock 服务端应正常结束");
        assert_eq!(request.header("x-fw-timeout-ms"), Some("1500"));
        assert_eq!(request.json_body()["timeoutMs"], 1_500);
    }

    #[tokio::test]
    async fn invalid_timeout_ms_fails_before_any_request() {
        for invalid in [json!(0), json!(-1), json!("abc"), json!(1.5)] {
            let listener = TcpListener::bind("127.0.0.1:0")
                .await
                .expect("监听本地 mock 端口失败");
            let address = listener.local_addr().expect("读取 mock 端口失败");
            let endpoint =
                reqwest::Url::parse(&format!("http://{address}")).expect("mock 地址不合法");
            let (_cancel_tx, cancel_rx) = oneshot::channel();
            let error = invoke_at_endpoint(
                endpoint,
                "test-token",
                invoke_params(Some(invalid.clone())),
                cancel_rx,
            )
            .await
            .expect_err("非法 timeoutMs 必须快速失败");
            assert!(
                error.contains("timeoutMs"),
                "非法 timeoutMs 错误应明确指明字段: {error}"
            );
            assert!(
                timeout(Duration::from_millis(100), listener.accept())
                    .await
                    .is_err(),
                "非法 timeoutMs 不得发起任何请求"
            );
        }
    }

    #[tokio::test]
    async fn non_success_response_preserves_host_error_field() {
        let (endpoint, server) =
            spawn_single_request_server(400, r#"{"error":"宿主执行超时"}"#).await;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let error = invoke_at_endpoint(endpoint, "test-token", invoke_params(None), cancel_rx)
            .await
            .expect_err("非 2xx 响应必须失败");
        assert_eq!(error, "宿主能力服务返回 400: 宿主执行超时");
        server.await.expect("mock 服务端应正常结束");
    }

    #[tokio::test]
    async fn unreachable_endpoint_reports_connect_stage_error() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("监听本地端口失败");
        let address = listener.local_addr().expect("读取本地端口失败");
        drop(listener);
        let endpoint = reqwest::Url::parse(&format!("http://{address}")).expect("地址不合法");
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let error = invoke_at_endpoint(
            endpoint.clone(),
            "test-token",
            invoke_params(None),
            cancel_rx,
        )
        .await
        .expect_err("不可达端口必须失败");
        assert!(
            error.starts_with("连接宿主能力服务失败:"),
            "建连失败必须返回连接阶段语义: {error}"
        );

        let metadata_error = list_at_endpoint(endpoint, "test-token", Value::Null)
            .await
            .expect_err("元信息查询不可达端口必须失败");
        assert!(
            metadata_error.starts_with("连接宿主能力服务失败:"),
            "元信息建连失败必须返回连接阶段语义: {metadata_error}"
        );
    }

    #[tokio::test]
    async fn cancellation_drops_in_flight_request_and_closes_tcp() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("监听本地 mock 端口失败");
        let address = listener.local_addr().expect("读取 mock 端口失败");
        let endpoint = reqwest::Url::parse(&format!("http://{address}")).expect("mock 地址不合法");
        let (ready_tx, ready_rx) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("接受 mock 连接失败");
            let _request = read_http_request(&mut stream).await;
            ready_tx.send(()).expect("通知请求已挂起失败");
            let mut buffer = [0u8; 256];
            match timeout(Duration::from_millis(500), stream.read(&mut buffer)).await {
                Ok(Ok(0)) | Ok(Err(_)) => true,
                Ok(Ok(_)) => false,
                Err(_) => false,
            }
        });

        let (cancel_tx, cancel_rx) = oneshot::channel();
        let invocation = tokio::spawn(invoke_at_endpoint(
            endpoint,
            "test-token",
            invoke_params(None),
            cancel_rx,
        ));
        ready_rx.await.expect("mock 服务端必须收到请求");
        tokio::time::sleep(Duration::from_millis(100)).await;
        cancel_tx.send(()).expect("发送取消信号失败");
        let error = invocation
            .await
            .expect("调用任务不应 panic")
            .expect_err("取消后调用必须失败");
        assert_eq!(error, CAPABILITY_CANCELLED_ERROR);
        assert!(
            server.await.expect("mock 服务端不应 panic"),
            "取消后 mock 服务端必须在 500ms 内观测到客户端 TCP 关闭"
        );
    }

    fn invalid_timeout_value_strategy() -> impl Strategy<Value = Value> {
        prop_oneof![
            Just(Value::Null),
            Just(json!("1500")),
            Just(json!("abc")),
            Just(json!(1.5)),
            Just(json!(-1.5)),
            Just(json!(true)),
            Just(json!(false)),
            Just(json!([1_500])),
            Just(json!({ "timeoutMs": 1_500 })),
            (-1_000_000i64..0).prop_map(Value::from),
        ]
    }

    proptest! {
        #![proptest_config(ProptestConfig { failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn timeout_parser_accepts_every_positive_integer(
            timeout_ms in any::<u64>().prop_filter("必须为正整数", |value| *value > 0),
        ) {
            let params = json!({ "timeoutMs": timeout_ms });
            prop_assert_eq!(parse_invoke_timeout_ms(&params).unwrap(), Some(timeout_ms));
        }

        #[test]
        fn timeout_parser_rejects_zero(invalid in Just(0u64)) {
            let params = json!({ "timeoutMs": invalid });
            prop_assert!(parse_invoke_timeout_ms(&params).is_err());
        }

        #[test]
        fn timeout_parser_rejects_non_positive_integer_values(value in invalid_timeout_value_strategy()) {
            let params = json!({ "timeoutMs": value });
            prop_assert!(
                parse_invoke_timeout_ms(&params).is_err(),
                "非法 timeoutMs 必须拒绝: {value}"
            );
        }

        #[test]
        fn missing_timeout_means_downstream_decides(extra_key in any::<String>()) {
            prop_assume!(extra_key != "timeoutMs");
            let mut object = serde_json::Map::new();
            object.insert(extra_key, json!("x"));
            let params = Value::Object(object);
            prop_assert_eq!(parse_invoke_timeout_ms(&params).unwrap(), None);
        }

        #[test]
        fn timeout_policy_saturates_without_overflow(timeout_ms in any::<u64>()) {
            let policy = invoke_timeout_policy(Some(timeout_ms));
            prop_assert_eq!(policy.connect, Duration::from_secs(CONNECT_TIMEOUT_SECONDS));
            prop_assert_eq!(
                policy.total,
                Some(Duration::from_millis(
                    timeout_ms.saturating_add(INVOKE_TRANSPORT_GUARD_MARGIN_MS)
                ))
            );
            prop_assert!(invoke_timeout_policy(None).total.is_none());
        }
    }
}
