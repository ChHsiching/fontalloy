//! Bind each raw IPC upload to one destination, even when builds finish together.

use std::collections::HashMap;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

#[derive(serde::Serialize)]
pub(crate) struct Ticket {
    token: String,
    path: String,
}

struct Destination {
    path: PathBuf,
    overwrite: bool,
    sources: Vec<PathBuf>,
}

#[derive(Default)]
pub(crate) struct Saves {
    next: AtomicU64,
    targets: Mutex<HashMap<String, Destination>>,
}

impl Saves {
    pub(crate) fn park(
        &self,
        path: PathBuf,
        overwrite: bool,
        sources: Vec<PathBuf>,
    ) -> Result<Ticket, String> {
        let token = self.next.fetch_add(1, Ordering::Relaxed).to_string();
        let ticket = Ticket {
            token: token.clone(),
            path: path.to_string_lossy().into_owned(),
        };
        self.targets.lock().map_err(|_| "无法记录保存位置")?.insert(
            token,
            Destination {
                path,
                overwrite,
                sources,
            },
        );
        Ok(ticket)
    }

    pub(crate) fn discard(&self, token: &str) {
        if let Ok(mut targets) = self.targets.lock() {
            targets.remove(token);
        }
    }

    pub(crate) fn write(&self, token: &str, bytes: &[u8]) -> Result<bool, String> {
        let target = self
            .targets
            .lock()
            .map_err(|_| "无法读取保存位置")?
            .remove(token)
            .ok_or("保存位置已失效，请重新选择")?;
        let path = target.path;
        let directory = path.parent().ok_or("无法找到输出目录")?;
        if let Ok(existing) = path.canonicalize() {
            if !target.overwrite {
                return Ok(false);
            }
            if target.sources.iter().any(|input| {
                input.canonicalize().is_ok_and(|source| source == existing)
            }) {
                return Err("无法覆盖正在使用的源字体，请换一个文件名".into());
            }
        }
        // A full disk or a failed write must leave any prior font intact.
        // No-clobber publication also protects a file created after the probe.
        let explain = |err| format!("无法写入 {}: {err}", path.display());
        let mut staged = tempfile::NamedTempFile::new_in(directory).map_err(explain)?;
        staged.write_all(bytes).map_err(explain)?;
        staged.as_file().sync_all().map_err(explain)?;
        if target.overwrite {
            staged.persist(&path).map_err(|e| explain(e.error))?;
        } else if let Err(err) = staged.persist_noclobber(&path) {
            if err.error.kind() == ErrorKind::AlreadyExists {
                return Ok(false);
            }
            return Err(explain(err.error));
        }
        Ok(true)
    }
}

pub(crate) fn output_path(dir: &str, name: &str) -> Result<PathBuf, String> {
    if Path::new(name).file_name() != Some(name.as_ref()) {
        return Err("请使用不含路径的字体名称".into());
    }
    Ok(Path::new(dir).join(name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn overlapping_saves_do_not_steal_other_builds_paths() {
        let saves = Saves::default();
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("A.ttf");
        let b = dir.path().join("B.ttc");
        let first = saves.park(a.clone(), false, vec![]).unwrap();
        let second = saves.park(b.clone(), false, vec![]).unwrap();
        assert!(saves.write(&first.token, b"one").unwrap());
        assert!(saves.write(&second.token, b"two").unwrap());
        assert!(saves.write(&first.token, b"twice").is_err());
        assert_eq!(fs::read(a).unwrap(), b"one");
        assert_eq!(fs::read(b).unwrap(), b"two");
    }

    #[test]
    fn protects_late_conflicts_and_source_files() {
        let saves = Saves::default();
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("demo.ttf");
        let first = saves.park(output.clone(), false, vec![]).unwrap();
        fs::write(&output, b"original").unwrap();
        assert!(!saves.write(&first.token, b"late").unwrap());
        let source = dir.path().join(".").join("demo.ttf");
        let second = saves.park(output.clone(), true, vec![source]).unwrap();
        assert!(saves.write(&second.token, b"bad").is_err());
        assert_eq!(fs::read(&output).unwrap(), b"original");
        let approved = saves.park(output.clone(), true, vec![]).unwrap();
        assert!(saves.write(&approved.token, b"replacement").unwrap());
        assert_eq!(fs::read(output).unwrap(), b"replacement");
        assert!(output_path("dir", "../other.ttf").is_err());
    }
}
