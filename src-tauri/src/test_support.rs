//! 仅测试期使用的源码扫描辅助。
//!
//! 多个模块的「生产代码不得绕过受控入口」回归测试共用同一套 Rust 源文件
//! 收集逻辑，避免各写一份递归扫描。

use std::fs;
use std::path::{Path, PathBuf};

pub(crate) fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let entries = fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("读取源码目录 {} 失败: {e}", dir.display()));
    for entry in entries {
        let path = entry.expect("读取目录项失败").path();
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}
