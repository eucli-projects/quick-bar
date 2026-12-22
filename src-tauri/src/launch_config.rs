//! 启动配置：支持命令行参数、环境变量与程序本体旁可选的 `launch.local.json`。
//!
//! 优先级严格为：`CLI > Env > launch.local.json > 默认值`。
//! 所有显式传入的非法值一律当场报错拒绝启动，不静默回落默认值。

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Deserialize;

pub(crate) const LAUNCH_CONFIG_FILE: &str = "launch.local.json";
pub(crate) const WEBVIEW2_USER_DATA_FOLDER_ENV: &str = "WEBVIEW2_USER_DATA_FOLDER";
pub(crate) const ENV_INSTANCE: &str = "QUICK_BAR_INSTANCE";
pub(crate) const ENV_DATA_DIR: &str = "QUICK_BAR_DATA_DIR";
pub(crate) const ENV_CDP_PORT: &str = "QUICK_BAR_CDP_PORT";
pub(crate) const ENV_SHORTCUT: &str = "QUICK_BAR_SHORTCUT";
pub(crate) const ENV_DISABLE_SELECTION_HOOK: &str = "QUICK_BAR_DISABLE_SELECTION_HOOK";
pub(crate) const MIN_USABLE_PORT: u16 = 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ShortcutOverride {
    Disabled,
    Combo(String),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LaunchConfigFile {
    instance: Option<String>,
    data_dir: Option<String>,
    /// 只在开发期给前端开发服务器用；程序本身只校验它。
    dev_server_port: Option<u16>,
    /// 可选：主窗口 WebView2 远程调试端口（1024-65535，通过 Host API 直接注入，兼容提权环境）。
    cdp_port: Option<u16>,
    /// 可选：全局唤醒快捷键覆盖（`"disabled"` / `"none"` 或合法修饰键组合）。
    shortcut: Option<String>,
    /// 可选：禁用 Win32 原生取词钩子，适用于无干扰隔离自动化验证。
    disable_selection_hook: Option<bool>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct LaunchConfig {
    instance: Option<String>,
    data_dir: Option<PathBuf>,
    cdp_port: Option<u16>,
    shortcut: Option<ShortcutOverride>,
    disable_selection_hook: bool,
}

#[derive(Debug, Default)]
struct PartialOverrides {
    instance: Option<String>,
    data_dir: Option<PathBuf>,
    cdp_port: Option<u16>,
    shortcut: Option<ShortcutOverride>,
    disable_selection_hook: Option<bool>,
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

/// 解析启动配置（CLI > Env > launch.local.json > 默认值），整个进程只初始化一次。
pub(crate) fn init() -> Result<&'static LaunchConfig, String> {
    let exe_dir = crate::app_layout::current_exe_dir()?;
    let file_cfg = load_from_dir(&exe_dir)?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    let config = resolve_from(file_cfg, |key| std::env::var(key).ok(), &args)?;
    Ok(CURRENT.get_or_init(|| config))
}

/// 返回启动时读到的配置；单元测试或未初始化场景返回空默认值。
pub(crate) fn current() -> &'static LaunchConfig {
    static EMPTY: LaunchConfig = LaunchConfig {
        instance: None,
        data_dir: None,
        cdp_port: None,
        shortcut: None,
        disable_selection_hook: false,
    };
    CURRENT.get().unwrap_or(&EMPTY)
}

impl LaunchConfig {
    pub(crate) fn instance(&self) -> Option<&str> {
        self.instance.as_deref()
    }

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

    pub(crate) fn cdp_port(&self) -> Option<u16> {
        self.cdp_port
    }

    pub(crate) fn shortcut_override(&self) -> Option<&ShortcutOverride> {
        self.shortcut.as_ref()
    }

    pub(crate) fn disable_selection_hook(&self) -> bool {
        self.disable_selection_hook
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

fn load_from_dir(dir: &Path) -> Result<PartialOverrides, String> {
    let path = dir.join(LAUNCH_CONFIG_FILE);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(PartialOverrides::default()),
        Err(error) => return Err(format!("读取启动配置 {} 失败: {error}", path.display())),
    };
    parse_file(&text).map_err(|error| format!("启动配置 {} 不合法: {error}", path.display()))
}

fn resolve_from<F>(
    file_cfg: PartialOverrides,
    env_lookup: F,
    cli_args: &[String],
) -> Result<LaunchConfig, String>
where
    F: Fn(&str) -> Option<String>,
{
    let env_cfg = parse_env_overrides(env_lookup)?;
    let cli_cfg = parse_cli_overrides(cli_args)?;
    Ok(LaunchConfig {
        instance: cli_cfg.instance.or(env_cfg.instance).or(file_cfg.instance),
        data_dir: cli_cfg.data_dir.or(env_cfg.data_dir).or(file_cfg.data_dir),
        cdp_port: cli_cfg.cdp_port.or(env_cfg.cdp_port).or(file_cfg.cdp_port),
        shortcut: cli_cfg.shortcut.or(env_cfg.shortcut).or(file_cfg.shortcut),
        disable_selection_hook: cli_cfg
            .disable_selection_hook
            .or(env_cfg.disable_selection_hook)
            .or(file_cfg.disable_selection_hook)
            .unwrap_or(false),
    })
}

fn parse_env_overrides<F>(env_lookup: F) -> Result<PartialOverrides, String>
where
    F: Fn(&str) -> Option<String>,
{
    let mut out = PartialOverrides::default();
    if let Some(raw) = non_empty(env_lookup(ENV_INSTANCE)) {
        out.instance = Some(validate_instance(&raw, ENV_INSTANCE)?);
    }
    if let Some(raw) = non_empty(env_lookup(ENV_DATA_DIR)) {
        out.data_dir = Some(validate_data_dir(&raw, ENV_DATA_DIR)?);
    }
    if let Some(raw) = non_empty(env_lookup(ENV_CDP_PORT)) {
        out.cdp_port = Some(parse_cdp_port_str(&raw, ENV_CDP_PORT)?);
    }
    if let Some(raw) = non_empty(env_lookup(ENV_SHORTCUT)) {
        out.shortcut = Some(parse_shortcut_override(&raw, ENV_SHORTCUT)?);
    }
    if let Some(raw) = non_empty(env_lookup(ENV_DISABLE_SELECTION_HOOK)) {
        out.disable_selection_hook = Some(parse_bool_str(&raw, ENV_DISABLE_SELECTION_HOOK)?);
    }
    Ok(out)
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|raw| !raw.trim().is_empty())
}

fn parse_cli_overrides(args: &[String]) -> Result<PartialOverrides, String> {
    let mut out = PartialOverrides::default();
    let mut i = 0;
    while i < args.len() {
        apply_cli_token(args, &mut i, &mut out)?;
        i += 1;
    }
    Ok(out)
}

fn apply_cli_token(
    args: &[String],
    index: &mut usize,
    out: &mut PartialOverrides,
) -> Result<(), String> {
    let token = args[*index].as_str();
    if let Some(raw) = match_cli_value(args, index, token, "--instance")? {
        out.instance = Some(validate_instance(raw, "--instance")?);
    } else if let Some(raw) = match_cli_value(args, index, token, "--data-dir")? {
        out.data_dir = Some(validate_data_dir(raw, "--data-dir")?);
    } else if let Some(raw) = match_cli_value(args, index, token, "--cdp-port")? {
        out.cdp_port = Some(parse_cdp_port_str(raw, "--cdp-port")?);
    } else if let Some(raw) = match_cli_value(args, index, token, "--shortcut")? {
        out.shortcut = Some(parse_shortcut_override(raw, "--shortcut")?);
    } else if token == "--disable-selection-hook" {
        out.disable_selection_hook = Some(true);
    } else if let Some(raw) = token.strip_prefix("--disable-selection-hook=") {
        out.disable_selection_hook = Some(parse_bool_str(raw, "--disable-selection-hook")?);
    }
    Ok(())
}

fn match_cli_value<'a>(
    args: &'a [String],
    index: &mut usize,
    token: &'a str,
    flag: &str,
) -> Result<Option<&'a str>, String> {
    if token == flag {
        let next = *index + 1;
        if next >= args.len() {
            return Err(format!("参数 {flag} 缺少取值"));
        }
        *index = next;
        return Ok(Some(args[next].as_str()));
    }
    if let Some(rest) = token.strip_prefix(flag).and_then(|s| s.strip_prefix('=')) {
        return Ok(Some(rest));
    }
    Ok(None)
}

fn parse_file(text: &str) -> Result<PartialOverrides, String> {
    let clean = text.strip_prefix('\u{feff}').unwrap_or(text);
    let file: LaunchConfigFile = serde_json::from_str(clean).map_err(|error| error.to_string())?;
    if file.dev_server_port == Some(0) {
        return Err("devServerPort 不能为 0".to_string());
    }
    let instance = file
        .instance
        .map(|raw| validate_instance(&raw, "instance"))
        .transpose()?;
    let data_dir = file
        .data_dir
        .map(|raw| validate_data_dir(&raw, "dataDir"))
        .transpose()?;
    let cdp_port = file
        .cdp_port
        .map(|port| validate_cdp_port(port, "cdpPort"))
        .transpose()?;
    let shortcut = file
        .shortcut
        .map(|raw| parse_shortcut_override(&raw, "shortcut"))
        .transpose()?;
    Ok(PartialOverrides {
        instance,
        data_dir,
        cdp_port,
        shortcut,
        disable_selection_hook: file.disable_selection_hook,
    })
}

fn validate_instance(raw: &str, label: &str) -> Result<String, String> {
    let value = raw.trim();
    if !is_valid_instance(value) {
        return Err(format!(
            "{label} {raw:?} 不合法：只能以字母或数字开头，且只含字母、数字、点、下划线、连字符"
        ));
    }
    Ok(value.to_string())
}

fn validate_data_dir(raw: &str, label: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    let path = PathBuf::from(trimmed);
    if trimmed.is_empty() || !path.is_absolute() {
        return Err(format!("{label} {raw:?} 必须是绝对路径"));
    }
    Ok(path)
}

fn validate_cdp_port(port: u16, label: &str) -> Result<u16, String> {
    if port < MIN_USABLE_PORT {
        return Err(format!(
            "{label} {port} 不合法：必须位于 {MIN_USABLE_PORT}-65535"
        ));
    }
    Ok(port)
}

fn parse_cdp_port_str(raw: &str, label: &str) -> Result<u16, String> {
    let port = raw
        .trim()
        .parse::<u16>()
        .map_err(|_| format!("{label} {raw:?} 不是合法端口（{MIN_USABLE_PORT}-65535）"))?;
    validate_cdp_port(port, label)
}

fn parse_shortcut_override(raw: &str, label: &str) -> Result<ShortcutOverride, String> {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("disabled") || trimmed.eq_ignore_ascii_case("none") {
        return Ok(ShortcutOverride::Disabled);
    }
    let (_, normalized) = crate::shortcut::parse_shortcut(trimmed)
        .map_err(|error| format!("{label} {raw:?} 不合法：{error}"))?;
    Ok(ShortcutOverride::Combo(normalized))
}

fn parse_bool_str(raw: &str, label: &str) -> Result<bool, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" => Ok(true),
        "0" | "false" | "no" => Ok(false),
        _ => Err(format!("{label} {raw:?} 不是合法布尔值（true/false/1/0）")),
    }
}

fn is_valid_instance(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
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

    fn parse(text: &str) -> Result<LaunchConfig, String> {
        resolve_from(parse_file(text)?, |_| None, &[])
    }

    fn sample_abs_path(leaf: &str) -> String {
        if cfg!(windows) {
            format!(r"C:\dev-data\{leaf}")
        } else {
            format!("/dev-data/{leaf}")
        }
    }

    #[test]
    fn missing_file_means_default_launch() {
        let dir = std::env::temp_dir().join("launch-config-missing-probe");
        let config = resolve_from(load_from_dir(&dir).unwrap(), |_| None, &[]).unwrap();
        assert_eq!(config, LaunchConfig::default());
        assert_eq!(config.desktop_identifier(BASE), BASE);
        assert_eq!(config.data_dir_override(), None);
        assert_eq!(config.cdp_port(), None);
        assert_eq!(config.shortcut_override(), None);
        assert!(!config.disable_selection_hook());
    }

    #[test]
    fn instance_extends_identifier() {
        let config = parse(r#"{ "instance": "012-fix", "devServerPort": 20001 }"#).unwrap();
        assert_eq!(
            config.desktop_identifier(BASE),
            "com.fastwindow.quickbar.012-fix"
        );
    }

    #[test]
    fn absolute_data_dir_is_used() {
        let dir = sample_abs_path("012-fix");
        let text = serde_json::json!({ "dataDir": dir }).to_string();
        let config = parse(&text).unwrap();
        assert_eq!(config.data_dir_override(), Some(Path::new(&dir)));
    }

    #[test]
    fn rejects_invalid_values() {
        assert!(parse(r#"{ "instance": "" }"#).is_err());
        assert!(parse(r#"{ "instance": "../prod" }"#).is_err());
        assert!(parse(r#"{ "dataDir": "relative/path" }"#).is_err());
        assert!(parse(r#"{ "devServerPort": 0 }"#).is_err());
        assert!(parse(r#"{ "cdpPort": 80 }"#).is_err());
        assert!(parse(r#"{ "shortcut": "Q" }"#).is_err());
        assert!(parse(r#"{ "unknown": 1 }"#).is_err());
        assert!(parse("not json").is_err());
    }

    #[test]
    fn precedence_is_cli_over_env_over_launch_file() {
        let file_dir = sample_abs_path("from-file");
        let env_dir = sample_abs_path("from-env");
        let cli_dir = sample_abs_path("from-cli");

        let file_json = serde_json::json!({
            "instance": "file-inst",
            "dataDir": file_dir,
            "cdpPort": 20110,
            "shortcut": "disabled",
            "disableSelectionHook": false,
        })
        .to_string();

        let env_map = |key: &str| match key {
            ENV_INSTANCE => Some("env-inst".to_string()),
            ENV_DATA_DIR => Some(env_dir.clone()),
            ENV_CDP_PORT => Some("20111".to_string()),
            ENV_SHORTCUT => Some("Control+Alt+Shift+F11".to_string()),
            ENV_DISABLE_SELECTION_HOOK => Some("true".to_string()),
            _ => None,
        };

        let env_wins = resolve_from(parse_file(&file_json).unwrap(), env_map, &[]).unwrap();
        assert_eq!(env_wins.instance(), Some("env-inst"));
        assert_eq!(env_wins.data_dir_override(), Some(Path::new(&env_dir)));
        assert_eq!(env_wins.cdp_port(), Some(20111));
        assert!(matches!(
            env_wins.shortcut_override(),
            Some(ShortcutOverride::Combo(_))
        ));
        assert!(env_wins.disable_selection_hook());

        let cli_wins = resolve_from(
            parse_file(&file_json).unwrap(),
            env_map,
            &[
                "--fw-launched".to_string(),
                "--fw-action".to_string(),
                "hide".to_string(),
                "--instance".to_string(),
                "cli-inst".to_string(),
                format!("--data-dir={cli_dir}"),
                "--cdp-port".to_string(),
                "20112".to_string(),
                "--shortcut=none".to_string(),
                "--disable-selection-hook=false".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(cli_wins.instance(), Some("cli-inst"));
        assert_eq!(cli_wins.data_dir_override(), Some(Path::new(&cli_dir)));
        assert_eq!(cli_wins.cdp_port(), Some(20112));
        assert_eq!(
            cli_wins.shortcut_override(),
            Some(&ShortcutOverride::Disabled)
        );
        assert!(!cli_wins.disable_selection_hook());
    }

    #[test]
    fn rejects_invalid_cli_and_env_overrides() {
        assert!(resolve_from(
            PartialOverrides::default(),
            |_| None,
            &["--instance".to_string()],
        )
        .is_err());
        assert!(resolve_from(
            PartialOverrides::default(),
            |_| None,
            &["--data-dir=relative/path".to_string()],
        )
        .is_err());
        assert!(resolve_from(
            PartialOverrides::default(),
            |_| None,
            &["--cdp-port".to_string(), "80".to_string()],
        )
        .is_err());
        assert!(resolve_from(
            PartialOverrides::default(),
            |k| (k == ENV_CDP_PORT).then(|| "abc".to_string()),
            &[],
        )
        .is_err());
        assert!(resolve_from(
            PartialOverrides::default(),
            |k| (k == ENV_DISABLE_SELECTION_HOOK).then(|| "maybe".to_string()),
            &[],
        )
        .is_err());
        assert!(resolve_from(
            PartialOverrides::default(),
            |_| None,
            &["--shortcut=NoModifier".to_string()],
        )
        .is_err());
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
            cdp_port: None,
            shortcut: None,
            disable_selection_hook: false,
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
            prop_assume!(!matches!(
                key.as_str(),
                "instance" | "dataDir" | "devServerPort" | "cdpPort" | "shortcut" | "disableSelectionHook"
            ));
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
