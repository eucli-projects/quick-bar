use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use proptest::prelude::*;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::time::timeout;

use super::*;

const SUPPORTED_TEXT_SELECTION_VERSION: &str = "1.0.0";

#[derive(Debug)]
struct RawRequest {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl RawRequest {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    fn json_body(&self) -> Value {
        serde_json::from_slice(&self.body).expect("mock request body must be JSON")
    }
}

async fn read_http_request(stream: &mut TcpStream) -> Option<RawRequest> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 1024];
    let header_end = loop {
        let read = timeout(Duration::from_secs(5), stream.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(pos) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let header = String::from_utf8_lossy(&buffer[..header_end]).to_string();
    let mut lines = header.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let path = parts.next().unwrap_or_default().to_string();
    let mut headers = Vec::new();
    let mut content_length = 0usize;
    for line in lines {
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let key = k.trim().to_string();
        let val = v.trim().to_string();
        if key.eq_ignore_ascii_case("content-length") {
            content_length = val.parse::<usize>().unwrap_or(0);
        }
        headers.push((key, val));
    }
    let mut body = buffer[header_end..].to_vec();
    while body.len() < content_length {
        let read = timeout(Duration::from_secs(5), stream.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(content_length);
    Some(RawRequest {
        method,
        path,
        headers,
        body,
    })
}

async fn write_json_response(stream: &mut TcpStream, status: u16, body: &Value) {
    let payload = body.to_string();
    let response = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.flush().await;
}

async fn spawn_http_router<F, Fut>(handler: F) -> (reqwest::Url, tokio::task::JoinHandle<()>)
where
    F: Fn(RawRequest, TcpStream) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback mock server");
    let addr = listener.local_addr().expect("mock local addr");
    let url = reqwest::Url::parse(&format!("http://{addr}")).expect("mock url");
    let handler = Arc::new(handler);
    let task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let handler = Arc::clone(&handler);
            tokio::spawn(async move {
                if let Some(req) = read_http_request(&mut stream).await {
                    handler(req, stream).await;
                }
            });
        }
    });
    (url, task)
}

#[tokio::test]
async fn discover_queries_host_with_exact_protocol_and_preserves_errors() {
    let (host_url, server) = spawn_http_router(|req, mut stream| async move {
        assert_eq!(req.method, "GET");
        assert_eq!(
            req.path,
            "/services?protocol=text-selection.actions&includeIcon=true"
        );
        assert_eq!(req.header("x-fw-control-token"), Some("host-secret"));
        write_json_response(
            &mut stream,
            200,
            &json!({
                "protocol": "text-selection.actions",
                "providers": [
                    { "appId": "alpha", "name": "Alpha", "versions": ["1.0.0", "2.0.0"] }
                ],
                "errors": [
                    { "appId": "broken", "index": 0, "code": "FW_HOST_INVALID_DECLARATION", "message": "bad" }
                ]
            }),
        )
        .await;
    })
    .await;

    let host = HostEndpoint {
        url: host_url,
        token: "host-secret".to_string(),
    };
    let result = discover_at_host(&host, json!({ "includeIcon": true }))
        .await
        .expect("discover succeeds");
    assert_eq!(result["providers"][0]["appId"], "alpha");
    assert_eq!(result["errors"][0]["code"], "FW_HOST_INVALID_DECLARATION");
    server.abort();
}

#[tokio::test]
async fn cache_reuses_connection_single_flight_and_keeps_cache_on_business_errors() {
    let connect_calls = Arc::new(AtomicUsize::new(0));
    let provider_actions_calls = Arc::new(AtomicUsize::new(0));

    let provider_actions_counter = Arc::clone(&provider_actions_calls);
    let (provider_url, provider_task) = spawn_http_router(move |req, mut stream| {
        let provider_actions_counter = Arc::clone(&provider_actions_counter);
        async move {
            assert_eq!(req.header("authorization"), Some("Bearer svc-token-1"));
            assert_eq!(req.header("x-fw-protocol"), Some("text-selection.actions"));
            assert_eq!(req.header("x-fw-protocol-version"), Some("1.0.0"));
            if req.path == "/svc/actions" {
                provider_actions_counter.fetch_add(1, Ordering::SeqCst);
                write_json_response(
                    &mut stream,
                    200,
                    &json!({
                        "protocol": "text-selection.actions",
                        "version": "1.0.0",
                        "actions": [
                            { "id": "act-a", "name": "动作A", "selectionParam": "q", "parameters": [{ "name": "q", "label": "词", "type": "string", "required": true }] },
                            { "id": "act-b", "name": "动作B", "selectionParam": "q", "parameters": [{ "name": "q", "label": "词", "type": "string", "required": true }] }
                        ]
                    }),
                )
                .await;
            } else if req.path == "/svc/options" {
                write_json_response(
                    &mut stream,
                    200,
                    &json!({
                        "options": [
                            { "value": 42, "label": "数值选项" },
                            { "value": true, "label": "布尔选项" }
                        ],
                        "nextCursor": null,
                        "hasMore": false
                    }),
                )
                .await;
            } else if req.path == "/svc/execute" {
                let body = req.json_body();
                if body["actionId"] == "bad-arg" {
                    write_json_response(
                        &mut stream,
                        400,
                        &json!({ "error": { "code": "INVALID_ARGUMENT", "message": "业务参数不合法" } }),
                    )
                    .await;
                } else {
                    // Valid success WITHOUT text field (A10!)
                    write_json_response(
                        &mut stream,
                        200,
                        &json!({ "status": "completed", "data": { "saved": 1 } }),
                    )
                    .await;
                }
            }
        }
    })
    .await;

    let connect_counter = Arc::clone(&connect_calls);
    let provider_base = format!("{provider_url}svc");
    let (host_url, host_task) = spawn_http_router(move |req, mut stream| {
        let connect_counter = Arc::clone(&connect_counter);
        let provider_base = provider_base.clone();
        async move {
            assert_eq!(req.method, "POST");
            assert_eq!(req.path, "/services/connect");
            assert!(
                req.header("content-length").is_some(),
                "POST /services/connect must include Content-Length"
            );
            connect_counter.fetch_add(1, Ordering::SeqCst);
            // Small delay so concurrent callers hit single-flight wait path.
            tokio::time::sleep(Duration::from_millis(40)).await;
            write_json_response(
                &mut stream,
                200,
                &json!({
                    "connection": {
                        "transport": "http",
                        "baseUrl": provider_base,
                        "auth": { "type": "bearer", "token": "svc-token-1" }
                    }
                }),
            )
            .await;
        }
    })
    .await;

    let host = HostEndpoint {
        url: host_url,
        token: "host-token".to_string(),
    };
    let cache = Arc::new(ServiceConnectionCache::default());
    let triple = ServiceTriple {
        app_id: "demo-provider".to_string(),
        protocol: TEXT_SELECTION_PROTOCOL.to_string(),
        version: SUPPORTED_TEXT_SELECTION_VERSION.to_string(),
    };

    // 6 concurrent calls must share ONE host connect call (single-flight).
    let mut handles = Vec::new();
    for _ in 0..6 {
        let host = host.clone();
        let cache = Arc::clone(&cache);
        let triple = triple.clone();
        handles.push(tokio::spawn(async move {
            list_actions_with_host(&host, &cache, &triple).await
        }));
    }
    for handle in handles {
        let manifest = handle.await.unwrap().expect("list actions succeeds");
        assert_eq!(manifest["actions"].as_array().unwrap().len(), 2);
    }
    assert_eq!(connect_calls.load(Ordering::SeqCst), 1);

    // Non-string option values must pass through with original JSON types.
    let opts = query_options_with_host(
        &host,
        &cache,
        QueryOptionsParams {
            app_id: triple.app_id.clone(),
            protocol: triple.protocol.clone(),
            version: triple.version.clone(),
            action_id: "act-a".to_string(),
            parameter: "level".to_string(),
            arguments: json!({}),
            search: None,
            cursor: None,
            limit: None,
        },
    )
    .await
    .expect("non-string options succeed");
    assert_eq!(opts["options"][0]["value"], json!(42));
    assert_eq!(opts["options"][1]["value"], json!(true));
    assert_eq!(connect_calls.load(Ordering::SeqCst), 1);

    // Ordinary business error MUST NOT evict cached connection.
    let (_tx, rx) = oneshot::channel();
    let biz_err = execute_with_host(
        &host,
        &cache,
        ExecuteParams {
            app_id: triple.app_id.clone(),
            protocol: triple.protocol.clone(),
            version: triple.version.clone(),
            action_id: "bad-arg".to_string(),
            arguments: json!({ "q": "x" }),
            request_id: None,
            timeout_ms: None,
        },
        rx,
    )
    .await
    .expect_err("business error must fail");
    assert!(biz_err.contains("INVALID_ARGUMENT"), "got {biz_err}");

    // Follow-up execution WITHOUT text succeeds AND still reuses cached connection (connect_calls == 1)!
    let (_tx2, rx2) = oneshot::channel();
    let outcome = execute_with_host(
        &host,
        &cache,
        ExecuteParams {
            app_id: triple.app_id.clone(),
            protocol: triple.protocol.clone(),
            version: triple.version.clone(),
            action_id: "act-a".to_string(),
            arguments: json!({ "q": "hello" }),
            request_id: None,
            timeout_ms: None,
        },
        rx2,
    )
    .await
    .expect("success without text must pass");
    assert_eq!(outcome.status, "completed");
    assert_eq!(outcome.text, None);
    assert_eq!(outcome.data, Some(json!({ "saved": 1 })));
    assert_eq!(
        connect_calls.load(Ordering::SeqCst),
        1,
        "普通业务错误后连接缓存仍须保持有效，不得重复向宿主索取连接"
    );

    host_task.abort();
    provider_task.abort();
}

#[tokio::test]
async fn passive_invalidation_reconnects_after_provider_restart_and_token_rotation() {
    let connect_calls = Arc::new(AtomicUsize::new(0));
    let (provider1_url, provider1_task) = spawn_http_router(|_req, mut stream| async move {
        write_json_response(
            &mut stream,
            401,
            &json!({ "error": { "code": "UNAUTHORIZED", "message": "旧令牌已失效" } }),
        )
        .await;
    })
    .await;

    let (provider2_url, provider2_task) = spawn_http_router(|req, mut stream| async move {
        assert_eq!(req.header("authorization"), Some("Bearer rotated-token"));
        write_json_response(
            &mut stream,
            200,
            &json!({ "status": "completed", "text": "重启后执行成功" }),
        )
        .await;
    })
    .await;

    let current_conn = Arc::new(Mutex::new(json!({
        "transport": "http",
        "baseUrl": provider1_url.as_str().trim_end_matches('/'),
        "auth": { "type": "bearer", "token": "stale-token" }
    })));
    let current_conn_for_host = Arc::clone(&current_conn);
    let connect_counter = Arc::clone(&connect_calls);
    let provider2_base = provider2_url.as_str().trim_end_matches('/').to_string();

    let (host_url, host_task) = spawn_http_router(move |_req, mut stream| {
        let current_conn_for_host = Arc::clone(&current_conn_for_host);
        let connect_counter = Arc::clone(&connect_counter);
        let provider2_base = provider2_base.clone();
        async move {
            let n = connect_counter.fetch_add(1, Ordering::SeqCst) + 1;
            let conn = if n == 1 {
                current_conn_for_host.lock().unwrap().clone()
            } else {
                json!({
                    "transport": "http",
                    "baseUrl": provider2_base,
                    "auth": { "type": "bearer", "token": "rotated-token" }
                })
            };
            write_json_response(&mut stream, 200, &json!({ "connection": conn })).await;
        }
    })
    .await;

    let host = HostEndpoint {
        url: host_url,
        token: "host-token".to_string(),
    };
    let cache = ServiceConnectionCache::default();
    let (_tx, rx) = oneshot::channel();
    let outcome = execute_with_host(
        &host,
        &cache,
        ExecuteParams {
            app_id: "demo-provider".to_string(),
            protocol: TEXT_SELECTION_PROTOCOL.to_string(),
            version: SUPPORTED_TEXT_SELECTION_VERSION.to_string(),
            action_id: "run".to_string(),
            arguments: json!({ "text": "abc" }),
            request_id: None,
            timeout_ms: None,
        },
        rx,
    )
    .await
    .expect("401 pre-execution should passively invalidate and reconnect");
    assert_eq!(outcome.text.as_deref(), Some("重启后执行成功"));
    assert_eq!(connect_calls.load(Ordering::SeqCst), 2);

    host_task.abort();
    provider1_task.abort();
    provider2_task.abort();
}

#[tokio::test]
async fn lost_write_receipt_evicts_cache_and_never_replays_write() {
    let write_count = Arc::new(AtomicUsize::new(0));
    let connect_calls = Arc::new(AtomicUsize::new(0));

    let writes_for_provider = Arc::clone(&write_count);
    let (provider_url, provider_task) = spawn_http_router(move |_req, stream| {
        let writes_for_provider = Arc::clone(&writes_for_provider);
        async move {
            // Simulate provider committing the write, then crashing before sending HTTP receipt!
            writes_for_provider.fetch_add(1, Ordering::SeqCst);
            drop(stream);
        }
    })
    .await;

    let connect_counter = Arc::clone(&connect_calls);
    let provider_base = provider_url.as_str().trim_end_matches('/').to_string();
    let (host_url, host_task) = spawn_http_router(move |_req, mut stream| {
        let connect_counter = Arc::clone(&connect_counter);
        let provider_base = provider_base.clone();
        async move {
            connect_counter.fetch_add(1, Ordering::SeqCst);
            write_json_response(
                &mut stream,
                200,
                &json!({
                    "connection": {
                        "transport": "http",
                        "baseUrl": provider_base,
                        "auth": { "type": "bearer", "token": "secret-tok" }
                    }
                }),
            )
            .await;
        }
    })
    .await;

    let host = HostEndpoint {
        url: host_url,
        token: "host-token".to_string(),
    };
    let cache = ServiceConnectionCache::default();
    let triple = ServiceTriple {
        app_id: "writer-app".to_string(),
        protocol: TEXT_SELECTION_PROTOCOL.to_string(),
        version: SUPPORTED_TEXT_SELECTION_VERSION.to_string(),
    };

    let (_tx, rx) = oneshot::channel();
    let err = execute_with_host(
        &host,
        &cache,
        ExecuteParams {
            app_id: triple.app_id.clone(),
            protocol: triple.protocol.clone(),
            version: triple.version.clone(),
            action_id: "write-once".to_string(),
            arguments: json!({ "text": "important" }),
            request_id: Some("req-idempotent-1".to_string()),
            timeout_ms: None,
        },
        rx,
    )
    .await
    .expect_err("lost write receipt must report error");

    assert!(
        err.contains("未自动重放") || err.contains("结果未知"),
        "error should explain no replay: {err}"
    );
    assert_eq!(
        write_count.load(Ordering::SeqCst),
        1,
        "写入回执丢失时绝对不能重复执行写入"
    );
    assert!(
        cache.get(&triple).is_none(),
        "写入回执丢失后应驱逐已断开的旧连接缓存"
    );

    host_task.abort();
    provider_task.abort();
}

#[tokio::test]
async fn execute_cancellation_drops_in_flight_tcp_and_long_running_exceeds_3s() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let (received_tx, received_rx) = oneshot::channel();
    let provider_task = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.expect("accept");
        let _req = read_http_request(&mut stream).await;
        let _ = received_tx.send(());
        let mut buf = [0u8; 64];
        matches!(
            timeout(Duration::from_millis(500), stream.read(&mut buf)).await,
            Ok(Ok(0)) | Ok(Err(_))
        )
    });

    let cache = ServiceConnectionCache::default();
    let triple = ServiceTriple {
        app_id: "slow-app".to_string(),
        protocol: TEXT_SELECTION_PROTOCOL.to_string(),
        version: SUPPORTED_TEXT_SELECTION_VERSION.to_string(),
    };
    cache.insert(
        triple.clone(),
        ValidatedConnection {
            base_url: reqwest::Url::parse(&format!("http://{addr}")).unwrap(),
            auth: ConnectionAuth::None,
        },
    );
    let host = HostEndpoint {
        url: reqwest::Url::parse("http://127.0.0.1:1").unwrap(),
        token: "unused".to_string(),
    };
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let call = tokio::spawn(async move {
        execute_with_host(
            &host,
            &cache,
            ExecuteParams {
                app_id: triple.app_id,
                protocol: triple.protocol,
                version: triple.version,
                action_id: "long-op".to_string(),
                arguments: json!({ "text": "wait" }),
                request_id: None,
                timeout_ms: None,
            },
            cancel_rx,
        )
        .await
    });
    received_rx.await.expect("provider received request");
    let _ = cancel_tx.send(());
    let err = call.await.unwrap().expect_err("cancelled call must fail");
    assert_eq!(err, EXECUTION_CANCELLED_ERROR);
    assert!(
        provider_task.await.unwrap(),
        "取消在途执行后必须在 500ms 内断开提供方 TCP 连接"
    );
}

#[test]
fn connection_validator_enforces_loopback_and_redacts_secrets() {
    assert!(validate_connection_object(&json!({
        "transport": "http",
        "baseUrl": "http://127.0.0.1:41234/fw-services/text-selection.actions/1.0.0",
        "auth": { "type": "bearer", "token": "my-secret" }
    }))
    .is_ok());
    assert!(validate_connection_object(&json!({
        "transport": "http",
        "baseUrl": "http://example.com:8080",
        "auth": { "type": "none" }
    }))
    .is_err());
    assert!(validate_connection_object(&json!({
        "transport": "http",
        "baseUrl": "http://127.0.0.1:8080?x=1",
        "auth": { "type": "none" }
    }))
    .is_err());

    let conn = validate_connection_object(&json!({
        "transport": "http",
        "baseUrl": "http://127.0.0.1:41234",
        "auth": { "type": "bearer", "token": "top-secret-token" }
    }))
    .unwrap();
    let debug_str = format!("{conn:?}");
    assert!(!debug_str.contains("top-secret-token"));
    assert_eq!(
        redact_secret("err with top-secret-token here", Some("top-secret-token")),
        "err with <redacted> here"
    );
}

#[tokio::test]
async fn cancelled_first_connect_releases_single_flight_and_subsequent_connect_succeeds() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock host");
    let host_addr = listener.local_addr().expect("host addr");
    let (first_arrived_tx, first_arrived_rx) = oneshot::channel();
    let connect_hits = Arc::new(AtomicUsize::new(0));
    let connect_hits_task = Arc::clone(&connect_hits);

    let host_task = tokio::spawn(async move {
        let mut first_tx = Some(first_arrived_tx);
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let hit = connect_hits_task.fetch_add(1, Ordering::SeqCst) + 1;
            let tx_for_conn = if hit == 1 { first_tx.take() } else { None };
            tokio::spawn(async move {
                let _req = read_http_request(&mut stream).await;
                if hit == 1 {
                    if let Some(tx) = tx_for_conn {
                        let _ = tx.send(());
                    }
                    // Stall first connection long enough for caller cancellation to drop leader future.
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    let _ = stream.shutdown().await;
                } else {
                    write_json_response(
                        &mut stream,
                        200,
                        &json!({
                            "connection": {
                                "transport": "http",
                                "baseUrl": "http://127.0.0.1:45123/fw-services/text-selection.actions/1.0.0",
                                "auth": { "type": "bearer", "token": "recovered-token" }
                            }
                        }),
                    )
                    .await;
                }
            });
        }
    });

    let cache = Arc::new(ServiceConnectionCache::default());
    let host = HostEndpoint {
        url: reqwest::Url::parse(&format!("http://{host_addr}")).unwrap(),
        token: "host-token".to_string(),
    };
    let triple = ServiceTriple {
        app_id: "slow-connect-app".to_string(),
        protocol: TEXT_SELECTION_PROTOCOL.to_string(),
        version: SUPPORTED_TEXT_SELECTION_VERSION.to_string(),
    };

    let (cancel_tx, cancel_rx) = oneshot::channel();
    let first_call = {
        let cache = Arc::clone(&cache);
        let host = host.clone();
        let triple = triple.clone();
        tokio::spawn(async move {
            execute_with_host(
                &host,
                &cache,
                ExecuteParams {
                    app_id: triple.app_id,
                    protocol: triple.protocol,
                    version: triple.version,
                    action_id: "act".to_string(),
                    arguments: json!({ "text": "hello" }),
                    request_id: None,
                    timeout_ms: None,
                },
                cancel_rx,
            )
            .await
        })
    };

    first_arrived_rx.await.expect("host saw first connect");
    let _ = cancel_tx.send(());
    let first_err = first_call.await.unwrap().expect_err("first call cancelled");
    assert_eq!(first_err, EXECUTION_CANCELLED_ERROR);

    let second = timeout(
        Duration::from_secs(2),
        cache.get_or_connect(&host, &triple),
    )
    .await
    .expect("subsequent connect must NOT deadlock after leader cancellation")
    .expect("subsequent connect must succeed");
    assert_eq!(second.base_url.port(), Some(45123));
    assert_eq!(connect_hits.load(Ordering::SeqCst), 2);
    host_task.abort();
}

#[tokio::test]
async fn concurrent_waiter_promotes_and_connects_when_leader_is_cancelled() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock host");
    let host_addr = listener.local_addr().expect("host addr");
    let (first_arrived_tx, first_arrived_rx) = oneshot::channel();
    let connect_hits = Arc::new(AtomicUsize::new(0));
    let connect_hits_task = Arc::clone(&connect_hits);

    let host_task = tokio::spawn(async move {
        let mut first_tx = Some(first_arrived_tx);
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let hit = connect_hits_task.fetch_add(1, Ordering::SeqCst) + 1;
            let tx_for_conn = if hit == 1 { first_tx.take() } else { None };
            tokio::spawn(async move {
                let _req = read_http_request(&mut stream).await;
                if hit == 1 {
                    if let Some(tx) = tx_for_conn {
                        let _ = tx.send(());
                    }
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    let _ = stream.shutdown().await;
                } else {
                    write_json_response(
                        &mut stream,
                        200,
                        &json!({
                            "connection": {
                                "transport": "http",
                                "baseUrl": "http://127.0.0.1:45124/fw-services/text-selection.actions/1.0.0",
                                "auth": { "type": "bearer", "token": "promoted-token" }
                            }
                        }),
                    )
                    .await;
                }
            });
        }
    });

    let cache = Arc::new(ServiceConnectionCache::default());
    let host = HostEndpoint {
        url: reqwest::Url::parse(&format!("http://{host_addr}")).unwrap(),
        token: "host-token".to_string(),
    };
    let triple = ServiceTriple {
        app_id: "race-app".to_string(),
        protocol: TEXT_SELECTION_PROTOCOL.to_string(),
        version: SUPPORTED_TEXT_SELECTION_VERSION.to_string(),
    };

    let (leader_cancel_tx, leader_cancel_rx) = oneshot::channel();
    let leader = {
        let cache = Arc::clone(&cache);
        let host = host.clone();
        let triple = triple.clone();
        tokio::spawn(async move {
            tokio::select! {
                res = cache.get_or_connect(&host, &triple) => res,
                _ = leader_cancel_rx => Err(EXECUTION_CANCELLED_ERROR.to_string()),
            }
        })
    };

    first_arrived_rx.await.expect("leader hit host");

    let follower = {
        let cache = Arc::clone(&cache);
        let host = host.clone();
        let triple = triple.clone();
        tokio::spawn(async move { cache.get_or_connect(&host, &triple).await })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;

    // Cancel leader while follower is waiting on the same single-flight slot.
    let _ = leader_cancel_tx.send(());
    assert_eq!(leader.await.unwrap().unwrap_err(), EXECUTION_CANCELLED_ERROR);

    let conn = timeout(Duration::from_secs(2), follower)
        .await
        .expect("follower must wake up and take over leadership without hanging")
        .unwrap()
        .expect("promoted follower must succeed");
    assert_eq!(conn.base_url.port(), Some(45124));
    assert_eq!(connect_hits.load(Ordering::SeqCst), 2);
    host_task.abort();
}

#[tokio::test]
async fn concurrent_waiters_receive_leader_failure_without_burst_and_subsequent_retry_recovers() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock host");
    let host_addr = listener.local_addr().expect("host addr");
    let (first_arrived_tx, first_arrived_rx) = oneshot::channel();
    let (release_first_tx, release_first_rx) = oneshot::channel();
    let connect_hits = Arc::new(AtomicUsize::new(0));
    let connect_hits_task = Arc::clone(&connect_hits);

    let host_task = tokio::spawn(async move {
        let mut first_tx = Some(first_arrived_tx);
        let mut release_rx = Some(release_first_rx);
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let _req = read_http_request(&mut stream).await;
            let hit = connect_hits_task.fetch_add(1, Ordering::SeqCst) + 1;
            if hit == 1 {
                if let Some(tx) = first_tx.take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.take() {
                    let _ = rx.await;
                }
                write_json_response(
                    &mut stream,
                    503,
                    &json!({
                        "error": {
                            "code": "FW_HOST_APP_NOT_RUNNING",
                            "message": "应用未运行"
                        }
                    }),
                )
                .await;
            } else {
                write_json_response(
                    &mut stream,
                    200,
                    &json!({
                        "connection": {
                            "transport": "http",
                            "baseUrl": "http://127.0.0.1:45125/fw-services/text-selection.actions/1.0.0",
                            "auth": { "type": "bearer", "token": "later-ok-token" }
                        }
                    }),
                )
                .await;
            }
        }
    });

    let cache = Arc::new(ServiceConnectionCache::default());
    let host = HostEndpoint {
        url: reqwest::Url::parse(&format!("http://{host_addr}")).unwrap(),
        token: "host-token".to_string(),
    };
    let triple = ServiceTriple {
        app_id: "fail-then-recover".to_string(),
        protocol: TEXT_SELECTION_PROTOCOL.to_string(),
        version: SUPPORTED_TEXT_SELECTION_VERSION.to_string(),
    };

    let t1 = {
        let cache = Arc::clone(&cache);
        let host = host.clone();
        let triple = triple.clone();
        tokio::spawn(async move { cache.get_or_connect(&host, &triple).await })
    };
    first_arrived_rx.await.expect("leader hit host");

    let t2 = {
        let cache = Arc::clone(&cache);
        let host = host.clone();
        let triple = triple.clone();
        tokio::spawn(async move { cache.get_or_connect(&host, &triple).await })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    let _ = release_first_tx.send(());

    let r1 = timeout(Duration::from_secs(2), t1).await.unwrap().unwrap();
    let r2 = timeout(Duration::from_secs(2), t2).await.unwrap().unwrap();
    assert!(r1.unwrap_err().contains("FW_HOST_APP_NOT_RUNNING"));
    assert!(r2.unwrap_err().contains("FW_HOST_APP_NOT_RUNNING"));
    assert_eq!(
        connect_hits.load(Ordering::SeqCst),
        1,
        "并发等待者应共享本次失败结果，不引发重复请求风暴"
    );

    let recovered = timeout(Duration::from_secs(2), cache.get_or_connect(&host, &triple))
        .await
        .expect("future retry after failure must not deadlock")
        .expect("subsequent retry after host recovery must succeed");
    assert_eq!(recovered.base_url.port(), Some(45125));
    assert_eq!(connect_hits.load(Ordering::SeqCst), 2);
    host_task.abort();
}

#[test]
fn validate_actions_response_requires_output_schema_when_has_data_is_true() {
    let missing_schema = json!({
        "protocol": "text-selection.actions",
        "version": "1.0.0",
        "actions": [{
            "id": "add",
            "name": "添加",
            "selectionParam": "text",
            "parameters": [{ "name": "text", "label": "文本", "type": "string", "required": true }],
            "output": { "hasData": true, "textOptional": true }
        }]
    });
    assert!(
        validate_actions_response(&missing_schema).is_err(),
        "hasData=true 但缺少 output.schema 必须被拒绝"
    );

    let invalid_object_schema = json!({
        "protocol": "text-selection.actions",
        "version": "1.0.0",
        "actions": [{
            "id": "add",
            "name": "添加",
            "selectionParam": "text",
            "parameters": [{ "name": "text", "label": "文本", "type": "string", "required": true }],
            "output": { "hasData": true, "schema": { "type": "object" } }
        }]
    });
    assert!(
        validate_actions_response(&invalid_object_schema).is_err(),
        "object 类型的 output.schema 缺少 properties 必须被拒绝"
    );

    let valid_schema = json!({
        "protocol": "text-selection.actions",
        "version": "1.0.0",
        "actions": [{
            "id": "add",
            "name": "添加",
            "selectionParam": "text",
            "parameters": [{ "name": "text", "label": "文本", "type": "string", "required": true }],
            "output": {
                "hasData": true,
                "textOptional": true,
                "schema": {
                    "type": "object",
                    "required": ["itemId"],
                    "properties": {
                        "itemId": { "type": "string" }
                    }
                }
            }
        }]
    });
    assert!(validate_actions_response(&valid_schema).is_ok());

    let no_data_action = json!({
        "protocol": "text-selection.actions",
        "version": "1.0.0",
        "actions": [{
            "id": "open",
            "name": "打开",
            "selectionParam": "text",
            "parameters": [{ "name": "text", "label": "文本", "type": "string", "required": true }],
            "output": { "hasData": false, "textOptional": true }
        }]
    });
    assert!(validate_actions_response(&no_data_action).is_ok());
}

#[test]
fn validate_options_response_enforces_pagination_cursor_contract() {
    assert!(validate_options_response(&json!({
        "options": [{ "value": "a", "label": "A" }],
        "nextCursor": "cursor-2",
        "hasMore": true
    }))
    .is_ok());
    assert!(validate_options_response(&json!({
        "options": [{ "value": "a", "label": "A" }],
        "nextCursor": null,
        "hasMore": false
    }))
    .is_ok());
    assert!(
        validate_options_response(&json!({
            "options": [{ "value": "a", "label": "A" }],
            "nextCursor": null,
            "hasMore": true
        }))
        .is_err(),
        "hasMore=true 时缺少非空 nextCursor 必须拒绝"
    );
}

proptest! {
    #![proptest_config(ProptestConfig { failure_persistence: None, ..ProptestConfig::default() })]

    #[test]
    fn execute_timeout_policy_accepts_positive_and_saturates(timeout_ms in any::<u64>()) {
        let policy = execute_timeout_policy(Some(timeout_ms));
        prop_assert_eq!(policy.connect, Duration::from_secs(CONNECT_TIMEOUT_SECONDS));
        prop_assert_eq!(
            policy.total,
            Some(Duration::from_millis(timeout_ms.saturating_add(EXECUTE_TRANSPORT_GUARD_MARGIN_MS)))
        );
        prop_assert!(execute_timeout_policy(None).total.is_none());
    }

    #[test]
    fn timeout_parser_accepts_positive_integers_only(
        timeout_ms in any::<u64>().prop_filter("positive", |v| *v > 0),
    ) {
        let val = json!(timeout_ms);
        prop_assert_eq!(parse_execute_timeout_ms(Some(&val)).unwrap(), Some(timeout_ms));
        prop_assert!(parse_execute_timeout_ms(Some(&json!(0))).is_err());
        prop_assert!(parse_execute_timeout_ms(Some(&json!("100"))).is_err());
    }
}
