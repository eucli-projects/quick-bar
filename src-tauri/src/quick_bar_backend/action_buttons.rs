use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{data_dir, quick_bar_backend};

const ACTION_BUTTONS_FILE: &str = "action-buttons.json";
const ACTION_BUTTONS_SCHEMA_VERSION: u32 = 1;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActionButton {
    pub(crate) id: String,
    pub(crate) app_id: String,
    pub(crate) app_name: String,
    pub(crate) protocol: String,
    pub(crate) version: String,
    pub(crate) action_id: String,
    pub(crate) selection_param: String,
    pub(crate) title: String,
    pub(crate) icon: String,
    #[serde(default = "default_json_object")]
    pub(crate) fixed_arguments: Value,
    #[serde(default)]
    pub(crate) prompt_parameters: Vec<Value>,
    pub(crate) enabled: Option<bool>,
    pub(crate) created_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActionButtonsDoc {
    #[serde(default = "default_schema_version")]
    schema_version: u32,
    #[serde(default)]
    buttons: Vec<ActionButton>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddActionButtonParams {
    app_id: String,
    #[serde(default)]
    app_name: String,
    protocol: String,
    version: String,
    action_id: String,
    selection_param: String,
    title: String,
    #[serde(default)]
    icon: String,
    #[serde(default = "default_json_object")]
    fixed_arguments: Value,
    #[serde(default)]
    prompt_parameters: Vec<Value>,
}

#[derive(Deserialize)]
struct RemoveActionButtonParams {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateActionButtonParams {
    id: String,
    title: Option<String>,
    icon: Option<String>,
    fixed_arguments: Option<Value>,
    prompt_parameters: Option<Vec<Value>>,
    enabled: Option<bool>,
}

pub(crate) fn list(app: &tauri::AppHandle) -> Result<Vec<ActionButton>, String> {
    let dir = data_dir::resolve_data_dir(app)?;
    list_in_dir(&dir)
}

pub(crate) fn add(app: &tauri::AppHandle, params: Value) -> Result<ActionButton, String> {
    let dir = data_dir::resolve_data_dir(app)?;
    add_in_dir(&dir, params)
}

pub(crate) fn remove(app: &tauri::AppHandle, params: Value) -> Result<(), String> {
    let dir = data_dir::resolve_data_dir(app)?;
    remove_in_dir(&dir, params)
}

pub(crate) fn update(app: &tauri::AppHandle, params: Value) -> Result<ActionButton, String> {
    let dir = data_dir::resolve_data_dir(app)?;
    update_in_dir(&dir, params)
}

pub(crate) fn find_enabled(app: &tauri::AppHandle, id: &str) -> Result<ActionButton, String> {
    let dir = data_dir::resolve_data_dir(app)?;
    find_enabled_in_dir(&dir, id)
}

fn list_in_dir(dir: &Path) -> Result<Vec<ActionButton>, String> {
    Ok(read_doc_in_dir(dir)?.buttons)
}

fn add_in_dir(dir: &Path, params: Value) -> Result<ActionButton, String> {
    let input: AddActionButtonParams = quick_bar_backend::decode_params(params)?;
    let app_id = require_non_empty(&input.app_id, "注册按钮缺少提供方应用编号")?;
    let protocol = require_non_empty(&input.protocol, "注册按钮缺少协议标识")?;
    let version = require_non_empty(&input.version, "注册按钮缺少协议版本")?;
    let action_id = require_non_empty(&input.action_id, "注册按钮缺少动作编号")?;
    let selection_param = require_non_empty(&input.selection_param, "注册按钮缺少划词参数声明")?;
    let title = require_non_empty(&input.title, "注册按钮名称不能为空")?;
    let app_name = {
        let trimmed = input.app_name.trim();
        if trimmed.is_empty() {
            app_id.clone()
        } else {
            trimmed.to_string()
        }
    };

    let fixed_arguments = require_json_object(input.fixed_arguments, "fixedArguments 必须是 JSON 对象")?;
    let mut doc = read_doc_in_dir(dir)?;
    let id = new_button_id()?;
    let icon = resolve_icon(&input.icon, &format!("{id}:{app_id}:{action_id}:{title}"));
    let button = ActionButton {
        id,
        app_id,
        app_name,
        protocol,
        version,
        action_id,
        selection_param,
        title,
        icon,
        fixed_arguments,
        prompt_parameters: input.prompt_parameters,
        enabled: Some(true),
        created_at: quick_bar_backend::now_text()?,
    };
    doc.buttons.push(button.clone());
    write_doc_in_dir(dir, &doc)?;
    Ok(button)
}

fn remove_in_dir(dir: &Path, params: Value) -> Result<(), String> {
    let input: RemoveActionButtonParams = quick_bar_backend::decode_params(params)?;
    let id = require_non_empty(&input.id, "按钮编号不能为空")?;
    let mut doc = read_doc_in_dir(dir)?;
    let before_len = doc.buttons.len();
    doc.buttons.retain(|button| button.id != id);
    if doc.buttons.len() == before_len {
        return Err(format!("按钮不存在: {id}"));
    }
    write_doc_in_dir(dir, &doc)
}

fn update_in_dir(dir: &Path, params: Value) -> Result<ActionButton, String> {
    let input: UpdateActionButtonParams = quick_bar_backend::decode_params(params)?;
    let id = require_non_empty(&input.id, "按钮编号不能为空")?;
    if input.title.is_none()
        && input.icon.is_none()
        && input.fixed_arguments.is_none()
        && input.prompt_parameters.is_none()
        && input.enabled.is_none()
    {
        return Err("按钮更新内容不能为空".to_string());
    }

    let mut doc = read_doc_in_dir(dir)?;
    let index = doc
        .buttons
        .iter()
        .position(|button| button.id == id)
        .ok_or_else(|| format!("按钮不存在: {id}"))?;
    apply_button_updates(&mut doc.buttons[index], input)?;
    let button = doc.buttons[index].clone();
    write_doc_in_dir(dir, &doc)?;
    Ok(button)
}

fn apply_button_updates(
    button: &mut ActionButton,
    input: UpdateActionButtonParams,
) -> Result<(), String> {
    if let Some(title) = input.title {
        button.title = require_non_empty(&title, "按钮名称不能为空")?;
    }
    if let Some(icon) = input.icon {
        let seed = icon_seed(button);
        button.icon = resolve_icon(&icon, &seed);
    }
    if let Some(fixed_arguments) = input.fixed_arguments {
        button.fixed_arguments =
            require_json_object(fixed_arguments, "fixedArguments 必须是 JSON 对象")?;
    }
    if let Some(prompt_parameters) = input.prompt_parameters {
        button.prompt_parameters = prompt_parameters;
    }
    if let Some(enabled) = input.enabled {
        button.enabled = Some(enabled);
    }
    Ok(())
}

fn find_enabled_in_dir(dir: &Path, id: &str) -> Result<ActionButton, String> {
    let doc = read_doc_in_dir(dir)?;
    let button = doc
        .buttons
        .into_iter()
        .find(|button| button.id == id)
        .ok_or_else(|| format!("按钮不存在: {id}"))?;
    if button.enabled == Some(false) {
        return Err(format!("按钮已停用: {id}"));
    }
    Ok(button)
}

fn read_doc_in_dir(dir: &Path) -> Result<ActionButtonsDoc, String> {
    let path = buttons_file_path(dir);
    let doc = if path.is_file() {
        let text =
            std::fs::read_to_string(&path).map_err(|e| format!("读取动作按钮数据失败: {e}"))?;
        let parsed = serde_json::from_str::<ActionButtonsDoc>(&text)
            .map_err(|e| format!("解析动作按钮数据失败: {e}"))?;
        if parsed.schema_version != ACTION_BUTTONS_SCHEMA_VERSION {
            return Err(format!(
                "解析动作按钮数据失败: 不支持的 schemaVersion={}",
                parsed.schema_version
            ));
        }
        parsed
    } else {
        ActionButtonsDoc {
            schema_version: ACTION_BUTTONS_SCHEMA_VERSION,
            buttons: Vec::new(),
        }
    };
    Ok(normalize_doc(doc))
}

fn write_doc_in_dir(dir: &Path, doc: &ActionButtonsDoc) -> Result<(), String> {
    quick_bar_backend::write_backend_json(&buttons_file_path(dir), &normalize_doc(doc.clone()))
}

fn buttons_file_path(dir: &Path) -> PathBuf {
    dir.join(ACTION_BUTTONS_FILE)
}

fn normalize_doc(mut doc: ActionButtonsDoc) -> ActionButtonsDoc {
    doc.schema_version = ACTION_BUTTONS_SCHEMA_VERSION;
    for button in &mut doc.buttons {
        button.fixed_arguments = non_null_object(std::mem::take(&mut button.fixed_arguments));
        if button.app_name.trim().is_empty() {
            button.app_name = button.app_id.clone();
        }
        if button.enabled.is_none() {
            button.enabled = Some(true);
        }
        button.icon = resolve_icon(&button.icon, &icon_seed(button));
    }
    doc
}

fn default_schema_version() -> u32 {
    ACTION_BUTTONS_SCHEMA_VERSION
}

fn default_json_object() -> Value {
    json!({})
}

fn require_non_empty(raw: &str, message: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(message.to_string());
    }
    Ok(trimmed.to_string())
}

fn require_json_object(value: Value, message: &str) -> Result<Value, String> {
    if value.is_null() {
        return Ok(json!({}));
    }
    if !value.is_object() {
        return Err(message.to_string());
    }
    Ok(value)
}

fn non_null_object(value: Value) -> Value {
    if value.is_object() {
        return value;
    }
    json!({})
}

pub(crate) fn icon_seed(button: &ActionButton) -> String {
    format!(
        "{}:{}:{}:{}",
        button.id, button.app_id, button.action_id, button.title
    )
}

fn new_button_id() -> Result<String, String> {
    let mut bytes = [0_u8; 6];
    getrandom::fill(&mut bytes).map_err(|e| format!("生成按钮编号失败: {e}"))?;
    let hex = bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| format!("生成按钮编号时间失败: {e}"))?
        .as_millis();
    Ok(format!("btn-{millis}-{hex}"))
}

fn resolve_icon(value: &str, seed: &str) -> String {
    let icon = value.trim();
    if !icon.is_empty() {
        return icon.to_string();
    }
    seeded_icon(seed)
}

const SEEDED_ICONS: [&str; 19] = [
    "sparkles",
    "message-square",
    "book-open",
    "pencil-line",
    "languages",
    "search",
    "brain-circuit",
    "code-2",
    "file-text",
    "zap",
    "star",
    "wand-sparkles",
    "clipboard-list",
    "globe",
    "mail",
    "chart-bar",
    "shield-check",
    "link-2",
    "activity",
];

fn seeded_icon(seed: &str) -> String {
    let mut hash = 0_u32;
    for ch in seed.trim().chars() {
        hash = hash.wrapping_mul(31).wrapping_add(ch as u32);
    }
    SEEDED_ICONS[(hash as usize) % SEEDED_ICONS.len()].to_string()
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;
    use serde_json::json;

    use super::*;

    fn temp_data_dir(name: &str) -> PathBuf {
        let mut bytes = [0_u8; 6];
        getrandom::fill(&mut bytes).expect("random dir suffix");
        let suffix: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("qb-action-buttons-{name}-{suffix}"));
        std::fs::create_dir_all(&dir).expect("create temp data dir");
        dir
    }

    #[test]
    fn legacy_registry_file_is_never_imported_or_modified() {
        let dir = temp_data_dir("legacy-isolation");
        let legacy_path = dir.join("registry.json");
        let legacy_bytes = br#"{"buttons":[{"id":"old-btn-1","appId":"legacy-app","capabilityId":"old-cap","title":"Legacy Button","icon":"star","mode":"direct","config":{"k":"v"},"enabled":true,"createdAt":"2026-01-01T00:00:00Z"}]}"#;
        std::fs::write(&legacy_path, legacy_bytes).expect("write legacy registry fixture");

        let initial = list_in_dir(&dir).expect("list new buttons");
        assert!(initial.is_empty(), "新版按钮列表不得自动导入旧 registry.json 条目");

        let added = add_in_dir(
            &dir,
            json!({
                "appId": "sample-provider",
                "appName": "样例提供方",
                "protocol": "text-selection.actions",
                "version": "1.0.0",
                "actionId": "save-note",
                "selectionParam": "content",
                "title": "保存笔记",
                "icon": "bookmark",
                "fixedArguments": { "bucket": 2, "pinned": true },
                "promptParameters": [{ "name": "tag", "label": "标签", "type": "string", "required": true }]
            }),
        )
        .expect("add new button");
        assert_eq!(added.fixed_arguments["bucket"], 2);
        assert_eq!(added.fixed_arguments["pinned"], true);
        assert_eq!(added.prompt_parameters.len(), 1);

        let updated = update_in_dir(
            &dir,
            json!({
                "id": added.id,
                "title": "保存笔记（已改名）",
                "enabled": false
            }),
        )
        .expect("update button");
        assert_eq!(updated.title, "保存笔记（已改名）");
        assert_eq!(updated.enabled, Some(false));

        remove_in_dir(&dir, json!({ "id": added.id })).expect("remove button");
        assert!(list_in_dir(&dir).expect("list after remove").is_empty());

        let after_legacy = std::fs::read(&legacy_path).expect("read legacy registry after CRUD");
        assert_eq!(
            after_legacy.as_slice(),
            legacy_bytes,
            "新建、编辑、删除新版按钮后，旧 registry.json 必须逐字节保持原样"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn json_object_strategy() -> impl Strategy<Value = Value> {
        prop_oneof![
            Just(Value::Null),
            Just(json!({})),
            Just(json!({ "target": "zh-CN", "count": 3, "strict": false })),
            Just(json!([1, 2])),
        ]
    }

    proptest! {
        #![proptest_config(ProptestConfig { failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn normalize_doc_is_idempotent(
            icon in any::<String>(),
            fixed_arguments in json_object_strategy(),
            enabled in proptest::option::of(any::<bool>()),
        ) {
            let doc = ActionButtonsDoc {
                schema_version: 1,
                buttons: vec![ActionButton {
                    id: "btn-1".to_string(),
                    app_id: "demo-provider".to_string(),
                    app_name: String::new(),
                    protocol: "text-selection.actions".to_string(),
                    version: "1.0.0".to_string(),
                    action_id: "run".to_string(),
                    selection_param: "text".to_string(),
                    title: "执行".to_string(),
                    icon,
                    fixed_arguments,
                    prompt_parameters: Vec::new(),
                    enabled,
                    created_at: "2026-01-02T03:04:05.000Z".to_string(),
                }],
            };
            let once = normalize_doc(doc);
            let twice = normalize_doc(once.clone());
            prop_assert_eq!(once.buttons.len(), twice.buttons.len());
            prop_assert_eq!(&once.buttons[0], &twice.buttons[0]);
            prop_assert!(once.buttons[0].fixed_arguments.is_object());
            prop_assert_eq!(&once.buttons[0].app_name, "demo-provider");
        }
    }
}
