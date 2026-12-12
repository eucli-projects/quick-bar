//! 启动配置：程序本体旁边可选的 launch.local.json。
//!
//! 有这个文件就按里面的实例名与数据目录启动；没有就按默认方式启动。
//! 读取只看本体所在目录，与从哪里启动无关。

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Deserialize;

pub(crate) const LAUNCH_CONFIG_FILE: &str = "launch.local.json";
pub(crate) const WEBVIEW2_USER_DATA_FOLDER_ENV: &str = "WEBVIEW2_USER_DATA_FOLDER";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LaunchConfigFile {
    instance: Option<String>,
    data_dir: Option<String>,
    /// 只在开发期给前端开发服务器用；程序本身只校验它。
    dev_server_port: Option<u16>,
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct LaunchConfig {
    instance: Option<String>,
    data_dir: Option<PathBuf>,
}

static CURRENT: OnceLock<LaunchConfig> = OnceLock::new();
static WEBVIEW_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

/// 返回已准备好的浏览器内核数据目录；在 main 调用 `prepare_webview_data_dir` 后可用。
pub(crate) fn prepared_webview_data_dir() -> Option<&'static Path> {
    WEBVIEW_DATA_DIR.get().map(PathBuf::as_path)
}

/// 清理从父进程继承的 `WEBVIEW2_USER_DATA_FOLDER`，防止污染当前实例或继续透传给子进程。
pub(crate) fn sanitize_webview_env() {
    std::env::remove_var(WEBVIEW2_USER_DATA_FOLDER_ENV);
}

/// 读取本体旁边的启动配置，整个进程只读一次。
pub(crate) fn init() -> Result<&'static LaunchConfig, String> {
    let exe_dir = crate::app_layout::current_exe_dir()?;
    let config = load_from_dir(&exe_dir)?;
    Ok(CURRENT.get_or_init(|| config))
}

/// 返回启动时读到的配置；必须先在 main 里调用 init。
pub(crate) fn current() -> &'static LaunchConfig {
    CURRENT.get().expect("启动配置尚未初始化")
}

impl LaunchConfig {
    /// 有实例名时在基础标识后追加实例名，单实例锁因此按实例区分。
    pub(crate) fn desktop_identifier(&self, base: &str) -> String {
        match &self.instance {
            Some(instance) => format!("{base}.{instance}"),
            None => base.to_string(),
        }
    }

    pub(crate) fn data_dir_override(&self) -> Option<&Path> {
        self.data_dir.as_deref()
    }

    /// 实例根目录：指定了数据目录就用它，否则以程序本体为锚。
    pub(crate) fn instance_root(&self) -> Result<PathBuf, String> {
        match self.data_dir_override() {
            Some(dir) => Ok(dir.to_path_buf()),
            None => crate::app_layout::default_instance_root(),
        }
    }

    /// 内嵌浏览器内核的数据始终放在实例根目录下，不落到系统盘。
    /// 仅准备并缓存目录路径，由各窗口通过 `data_directory(...)` 显式传入，
    /// 不再写入进程级 `WEBVIEW2_USER_DATA_FOLDER` 环境变量。
    pub(crate) fn prepare_webview_data_dir(&self) -> Result<PathBuf, String> {
        let webview_dir = self.instance_root()?.join("webview2");
        fs::create_dir_all(&webview_dir)
            .map_err(|e| format!("创建浏览器内核数据目录 {} 失败: {e}", webview_dir.display()))?;
        let _ = WEBVIEW_DATA_DIR.set(webview_dir.clone());
        Ok(webview_dir)
    }
}

fn load_from_dir(dir: &Path) -> Result<LaunchConfig, String> {
    let path = dir.join(LAUNCH_CONFIG_FILE);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(LaunchConfig::default()),
        Err(error) => return Err(format!("读取启动配置 {} 失败: {error}", path.display())),
    };
    parse(&text).map_err(|error| format!("启动配置 {} 不合法: {error}", path.display()))
}

fn parse(text: &str) -> Result<LaunchConfig, String> {
    let file: LaunchConfigFile = serde_json::from_str(text).map_err(|error| error.to_string())?;
    if file.dev_server_port == Some(0) {
        return Err("devServerPort 不能为 0".to_string());
    }
    let instance = match file.instance {
        None => None,
        Some(raw) => {
            let value = raw.trim();
            if !is_valid_instance(value) {
                return Err(format!(
                    "instance {raw:?} 不合法：只能以字母或数字开头，且只含字母、数字、点、下划线、连字符"
                ));
            }
            Some(value.to_string())
        }
    };
    let data_dir = match file.data_dir {
        None => None,
        Some(raw) => {
            let path = PathBuf::from(raw.trim());
            if raw.trim().is_empty() || !path.is_absolute() {
                return Err(format!("dataDir {raw:?} 必须是绝对路径"));
            }
            Some(path)
        }
    };
    Ok(LaunchConfig { instance, data_dir })
}

fn is_valid_instance(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric() && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::sync::Mutex;

    use proptest::prelude::*;

    use super::*;

    const BASE: &str = "com.fastwindow.quickbar";
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    struct EnvVarGuard {
        key: &'static str,
        previous: Option<OsString>,
    }

    impl EnvVarGuard {
        fn capture(key: &'static str) -> Self {
            Self {
                key,
                previous: std::env::var_os(key),
            }
        }
    }

    impl Drop for EnvVarGuard {
        fn drop(&mut self) {
            match &self.previous {
                Some(value) => std::env::set_var(self.key, value),
                None => std::env::remove_var(self.key),
            }
        }
    }

    #[test]
    fn missing_file_means_default_launch() {
        let dir = std::env::temp_dir().join("launch-config-missing-probe");
        let config = load_from_dir(&dir).unwrap();
        assert_eq!(config, LaunchConfig::default());
        assert_eq!(config.desktop_identifier(BASE), BASE);
        assert_eq!(config.data_dir_override(), None);
    }

    #[test]
    fn instance_extends_identifier() {
        let config = parse(r#"{ "instance": "012-fix", "devServerPort": 20001 }"#).unwrap();
        assert_eq!(config.desktop_identifier(BASE), "com.fastwindow.quickbar.012-fix");
    }

    #[test]
    fn absolute_data_dir_is_used() {
        let dir = if cfg!(windows) { r"C:\dev-data\012-fix" } else { "/dev-data/012-fix" };
        let text = serde_json::json!({ "dataDir": dir }).to_string();
        let config = parse(&text).unwrap();
        assert_eq!(config.data_dir_override(), Some(Path::new(dir)));
    }

    #[test]
    fn rejects_invalid_values() {
        assert!(parse(r#"{ "instance": "" }"#).is_err());
        assert!(parse(r#"{ "instance": "../prod" }"#).is_err());
        assert!(parse(r#"{ "dataDir": "relative/path" }"#).is_err());
        assert!(parse(r#"{ "devServerPort": 0 }"#).is_err());
        assert!(parse(r#"{ "unknown": 1 }"#).is_err());
        assert!(parse("not json").is_err());
    }

    #[test]
    fn prepare_webview_data_dir_does_not_set_global_env_and_sanitize_clears_inherited_env() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env_guard = EnvVarGuard::capture(WEBVIEW2_USER_DATA_FOLDER_ENV);

        let inherited = std::env::temp_dir().join("quick-bar-inherited-webview2");
        std::env::set_var(WEBVIEW2_USER_DATA_FOLDER_ENV, &inherited);
        assert_eq!(
            std::env::var_os(WEBVIEW2_USER_DATA_FOLDER_ENV),
            Some(inherited.into_os_string())
        );

        sanitize_webview_env();
        assert_eq!(std::env::var_os(WEBVIEW2_USER_DATA_FOLDER_ENV), None);

        let instance_root = std::env::temp_dir().join(format!(
            "quick-bar-webview-isolation-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&instance_root);
        let config = LaunchConfig {
            instance: None,
            data_dir: Some(instance_root.clone()),
        };

        let webview_dir = config.prepare_webview_data_dir().unwrap();
        assert_eq!(webview_dir, instance_root.join("webview2"));
        assert!(webview_dir.is_dir());
        assert_eq!(prepared_webview_data_dir(), Some(webview_dir.as_path()));
        assert_eq!(std::env::var_os(WEBVIEW2_USER_DATA_FOLDER_ENV), None);

        let _ = fs::remove_dir_all(&instance_root);
    }

    fn valid_instance_strategy() -> impl Strategy<Value = String> {
        (
            prop::sample::select(vec!['a', 'Z', '0', '9']),
            prop::collection::vec(
                prop::sample::select(vec!['a', 'B', '0', '.', '_', '-']),
                0..32,
            ),
        )
            .prop_map(|(first, rest)| std::iter::once(first).chain(rest).collect())
    }

    fn invalid_instance_strategy() -> impl Strategy<Value = String> {
        prop_oneof![
            prop::sample::select(vec![
                "",
                " ",
                ".abc",
                "-abc",
                "_abc",
                "a b",
                "a/b",
                "a\\b",
                "a:b",
            ])
            .prop_map(str::to_string),
            any::<String>().prop_map(|suffix| format!("a b{suffix}")),
        ]
    }

    proptest! {
        #![proptest_config(ProptestConfig { failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn random_invalid_json_returns_err(suffix in any::<String>()) {
            let text = format!("{{invalid-json:{suffix}");
            prop_assert!(parse(&text).is_err());
        }

        #[test]
        fn unknown_keys_are_rejected(key in any::<String>()) {
            prop_assume!(!matches!(key.as_str(), "instance" | "dataDir" | "devServerPort"));
            let mut object = serde_json::Map::new();
            object.insert(key.clone(), serde_json::json!(1));
            let text = serde_json::Value::Object(object).to_string();
            prop_assert!(
                parse(&text).is_err(),
                "未知键必须拒绝: {key:?}"
            );
        }

        #[test]
        fn relative_data_dir_is_rejected(
            dir in prop::sample::select(vec![
                "relative/path",
                "./nested",
                "../prod",
                "foo\\bar",
                "C:relative",
                " ",
            ]),
        ) {
            let text = serde_json::json!({ "dataDir": dir }).to_string();
            prop_assert!(
                parse(&text).is_err(),
                "相对 dataDir 必须拒绝: {dir:?}"
            );
        }

        #[test]
        fn invalid_instances_are_rejected(instance in invalid_instance_strategy()) {
            let text = serde_json::json!({ "instance": instance }).to_string();
            prop_assert!(
                parse(&text).is_err(),
                "非法 instance 必须拒绝: {instance:?}"
            );
        }

        #[test]
        fn valid_instances_are_trimmed_and_extend_identifier(instance in valid_instance_strategy()) {
            let text = serde_json::json!({ "instance": format!("  {instance}  ") }).to_string();
            let config = parse(&text).unwrap();
            prop_assert_eq!(
                config.desktop_identifier(BASE),
                format!("{BASE}.{instance}")
            );
        }

        #[test]
        fn dev_server_port_zero_is_rejected_and_nonzero_is_accepted(port in any::<u16>()) {
            let zero = parse(r#"{ "devServerPort": 0 }"#);
            prop_assert!(zero.is_err());
            if port > 0 {
                let text = serde_json::json!({ "devServerPort": port }).to_string();
                prop_assert!(parse(&text).is_ok());
            }
        }

        #[test]
        fn absolute_data_dir_is_accepted(suffix in any::<String>()) {
            if !cfg!(windows) {
                return Ok(());
            }
            let raw = format!(" C:/{suffix} ");
            let text = serde_json::json!({ "dataDir": raw }).to_string();
            let config = parse(&text).unwrap();
            // 解析器会 trim 整个路径；Unicode 空白后缀也必须按同一口径比较。
            let expected = PathBuf::from(raw.trim());
            prop_assert_eq!(config.data_dir_override(), Some(expected.as_path()));
        }
    }

    #[test]
    fn production_rust_sources_never_set_webview2_user_data_folder_env() {
        let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        crate::test_support::collect_rs_files(&src_dir, &mut files);
        assert!(!files.is_empty(), "应至少扫描到一个 Rust 源文件");

        for file in files {
            let content = fs::read_to_string(&file)
                .unwrap_or_else(|e| panic!("读取源文件 {} 失败: {e}", file.display()));
            let prod = content.split("#[cfg(test)]").next().unwrap_or(&content);
            let stripped_lines: Vec<&str> = prod
                .lines()
                .map(|line| line.split("//").next().unwrap_or(""))
                .collect();

            for (index, line) in stripped_lines.iter().enumerate() {
                assert!(
                    !(line.contains("set_var")
                        && (line.contains("WEBVIEW2_USER_DATA_FOLDER")
                            || line.contains("WEBVIEW2_USER_DATA_FOLDER_ENV"))),
                    "生产代码禁止设置 WEBVIEW2_USER_DATA_FOLDER: {}:{}",
                    file.display(),
                    index + 1
                );
            }

            let joined = stripped_lines.join("\n");
            for (offset, _) in joined.match_indices("set_var") {
                let stmt = joined[offset..].split(';').next().unwrap_or("");
                assert!(
                    !(stmt.contains("WEBVIEW2_USER_DATA_FOLDER")
                        || stmt.contains("WEBVIEW2_USER_DATA_FOLDER_ENV")),
                    "生产代码禁止跨行设置 WEBVIEW2_USER_DATA_FOLDER: {}",
                    file.display()
                );
            }
        }
    }
}
