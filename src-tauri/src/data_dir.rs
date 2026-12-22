use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use tauri::Manager;

const CONFIG_FILE: &str = "quick-bar-data-dir.json";
const CONFIG_DIR_NAME: &str = "config";
const WRITE_TEST_PREFIX: &str = ".fw-quick-bar-write-test";
static WRITE_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DataDirStatus {
    pub(crate) data_dir: String,
    pub(crate) default_data_dir: String,
    pub(crate) configured_data_dir: Option<String>,
    pub(crate) writable: bool,
    pub(crate) error: Option<String>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DataDirConfig {
    data_dir: Option<String>,
}

pub(crate) fn default_data_dir() -> Result<PathBuf, String> {
    crate::app_layout::default_data_dir()
}

/// 实例配置目录的唯一裁定点。
///
/// `launch.local.json` 指定 `dataDir` 时，所有实例级 JSON 配置必须落在
/// `<dataDir>/config`，绝不读写宿主机 `%APPDATA%`；未指定时保持系统默认的
/// App 配置目录，正式态行为不变。
pub(crate) fn resolve_config_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    resolve_config_dir_with_override(
        crate::launch_config::current().data_dir_override(),
        || {
            app.path()
                .app_config_dir()
                .map_err(|e| format!("读取 App 配置目录失败: {e}"))
        },
    )
}

fn resolve_config_dir_with_override(
    override_root: Option<&Path>,
    default_config_dir: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<PathBuf, String> {
    match override_root {
        Some(root) => Ok(root.join(CONFIG_DIR_NAME)),
        None => default_config_dir(),
    }
}

pub(crate) fn resolve_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(overridden) = crate::launch_config::current().data_dir_override() {
        return Ok(overridden.join("data"));
    }
    if let Some(configured) = load_data_dir_config(app)?
        .data_dir
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
    {
        return Ok(configured);
    }
    default_data_dir()
}

pub(crate) fn data_dir_status(app: &tauri::AppHandle) -> Result<DataDirStatus, String> {
    if let Some(overridden) = crate::launch_config::current().data_dir_override() {
        let data_dir = overridden.join("data");
        let writable_result = ensure_writable_dir(&data_dir);
        let display = data_dir.display().to_string();
        return Ok(DataDirStatus {
            data_dir: display.clone(),
            default_data_dir: display.clone(),
            configured_data_dir: Some(display),
            writable: writable_result.is_ok(),
            error: writable_result.err(),
        });
    }
    let config = load_data_dir_config(app)?;
    let configured = config
        .data_dir
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty());
    let default_data_dir = default_data_dir()?;
    let data_dir = configured
        .clone()
        .unwrap_or_else(|| default_data_dir.clone());
    let writable_result = ensure_writable_dir(&data_dir);
    Ok(DataDirStatus {
        data_dir: data_dir.display().to_string(),
        default_data_dir: default_data_dir.display().to_string(),
        configured_data_dir: configured.map(|path| path.display().to_string()),
        writable: writable_result.is_ok(),
        error: writable_result.err(),
    })
}

pub(crate) fn save_data_dir(app: &tauri::AppHandle, data_dir: &Path) -> Result<(), String> {
    ensure_writable_dir(data_dir)?;
    let config = DataDirConfig {
        data_dir: Some(data_dir.display().to_string()),
    };
    let config_path = data_dir_config_path(app)?;
    if let Some(parent) = config_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let payload =
        serde_json::to_string_pretty(&config).map_err(|e| format!("序列化配置失败: {e}"))?;
    std::fs::write(config_path, format!("{payload}\n"))
        .map_err(|e| format!("保存数据目录配置失败: {e}"))
}

pub(crate) fn ensure_writable_dir(path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(path)
        .map_err(|e| format!("数据目录不可创建: {} ({e})", path.display()))?;
    let seq = WRITE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let test_path = path.join(format!(
        "{WRITE_TEST_PREFIX}-{}-{seq}",
        std::process::id()
    ));
    std::fs::write(&test_path, b"ok")
        .map_err(|e| format!("数据目录不可写: {} ({e})", path.display()))?;
    let _ = std::fs::remove_file(test_path);
    Ok(())
}

fn load_data_dir_config(app: &tauri::AppHandle) -> Result<DataDirConfig, String> {
    let path = data_dir_config_path(app)?;
    if !path.is_file() {
        return Ok(DataDirConfig::default());
    }
    let text = std::fs::read_to_string(&path).map_err(|e| format!("读取数据目录配置失败: {e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("解析数据目录配置失败: {e}"))
}

fn data_dir_config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join(CONFIG_FILE))
        .map_err(|e| format!("读取 App 配置目录失败: {e}"))
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use super::resolve_config_dir_with_override;
    use crate::test_support::collect_rs_files;

    const CONFIG_MODULES: [&str; 3] = [
        "toolbar_display.rs",
        "result_window_preferences.rs",
        "shortcut.rs",
    ];

    /// 截取 `config_path` 函数体：测试代码不定义同名函数，因此这段必然来自生产段。
    fn config_path_body(source: &str) -> &str {
        let start = source
            .find("fn config_path(")
            .expect("缺少 config_path 函数");
        let rest = &source[start..];
        let end = rest.find("\n}").map(|index| index + 2).unwrap_or(rest.len());
        &rest[..end]
    }

    #[test]
    fn data_dir_override_routes_config_into_instance_root() {
        let root = PathBuf::from("lease-root").join("011-fix");
        let resolved = resolve_config_dir_with_override(Some(&root), || {
            panic!("存在 dataDir 覆盖时不得回退到系统默认配置目录")
        })
        .unwrap();
        assert_eq!(resolved, root.join("config"));
    }

    #[test]
    fn no_override_keeps_default_app_config_dir() {
        let expected = PathBuf::from("default-config-dir");
        let resolved = resolve_config_dir_with_override(None, || Ok(expected.clone())).unwrap();
        assert_eq!(resolved, expected);
        assert!(
            resolve_config_dir_with_override(None, || Err("默认目录不可用".to_string())).is_err()
        );
    }

    #[test]
    fn production_sources_never_read_app_config_dir_directly() {
        let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        collect_rs_files(&src_dir, &mut files);
        assert!(!files.is_empty(), "应至少扫描到一个 Rust 源文件");

        for file in &files {
            if file.file_name().and_then(|name| name.to_str()) == Some("data_dir.rs") {
                continue;
            }
            let content = fs::read_to_string(file)
                .unwrap_or_else(|e| panic!("读取源文件 {} 失败: {e}", file.display()));
            assert!(
                !content.contains("app_config_dir"),
                "{} 必须经由 data_dir::resolve_config_dir 解析配置目录",
                file.display()
            );
        }

        for module in CONFIG_MODULES {
            let source = fs::read_to_string(src_dir.join(module))
                .unwrap_or_else(|e| panic!("读取 {module} 失败: {e}"));
            assert!(
                config_path_body(&source).contains("data_dir::resolve_config_dir"),
                "{module} 的 config_path 必须经由 data_dir::resolve_config_dir 解析配置目录"
            );
        }
    }
}
