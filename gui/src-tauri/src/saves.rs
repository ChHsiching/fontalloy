//! Stream a completed build to its own one-shot destination.

use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

#[derive(serde::Serialize)]
pub(crate) struct Ticket {
    token: String,
    path: String,
}

pub(crate) struct Destination {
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

    pub(crate) fn take(&self, token: &str) -> Result<Destination, String> {
        self.targets
            .lock()
            .map_err(|_| "无法读取保存位置")?
            .remove(token)
            .ok_or_else(|| "保存位置已失效，请重新选择".into())
    }
}

impl Destination {
    // The URL comes exclusively from the bundled sidecar's startup line.
    // Keep the transfer on loopback even when the host has an HTTP proxy.
    pub(crate) fn save(
        self,
        url: &str,
        id: &str,
        face_index: Option<u16>,
        sha256: &str,
    ) -> Result<bool, String> {
        if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("合成任务无效，请重新合成".into());
        }
        if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("合成报告不完整，请重新合成".into());
        }
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(600))
            .build()
            .map_err(|_| "无法连接本地合成服务")?;
        // A numeric member index is the only optional path component.
        let path = match face_index {
            Some(index) => format!("{url}/builds/{id}/faces/{index}/font"),
            None => format!("{url}/builds/{id}/font"),
        };
        let response = client
            .get(path)
            .send()
            .map_err(|_| "无法读取合成结果，请重试")?;
        if response.status() != reqwest::StatusCode::OK {
            return Err("合成结果不可用，请重新合成".into());
        }
        self.write(response, sha256)
    }

    fn write(self, mut source: impl Read, sha256: &str) -> Result<bool, String> {
        let path = self.path;
        let directory = path.parent().ok_or("无法找到输出目录")?;
        if let Ok(existing) = path.canonicalize() {
            if !self.overwrite {
                return Ok(false);
            }
            if self
                .sources
                .iter()
                .any(|input| input.canonicalize().is_ok_and(|source| source == existing))
            {
                return Err("无法覆盖正在使用的源字体，请换一个文件名".into());
            }
        }
        // A full disk or a failed write must leave any prior font intact.
        // No-clobber publication also protects a file created after the probe.
        let explain = |err: std::io::Error| {
            if err.kind() == ErrorKind::PermissionDenied {
                "没有写入权限，请另存到其他位置。".to_string()
            } else if !directory.is_dir() {
                "输出目录不可用，请另存到其他位置。".to_string()
            } else {
                format!("无法写入 {}: {err}", path.display())
            }
        };
        let mut staged = tempfile::NamedTempFile::new_in(directory).map_err(explain)?;
        let mut digest = Sha256::new();
        let mut buffer = [0; 64 * 1024];
        loop {
            let size = source
                .read(&mut buffer)
                .map_err(|_| "读取合成结果中断，请重试")?;
            if size == 0 {
                break;
            }
            digest.update(&buffer[..size]);
            staged.write_all(&buffer[..size]).map_err(explain)?;
        }
        if !format!("{:x}", digest.finalize()).eq_ignore_ascii_case(sha256) {
            return Err("字体文件与合成报告不一致，未保存，请重新合成".into());
        }
        staged.as_file().sync_all().map_err(explain)?;
        if self.overwrite {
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

    fn write(saves: &Saves, ticket: &Ticket, bytes: &[u8]) -> Result<bool, String> {
        let digest = format!("{:x}", Sha256::digest(bytes));
        saves.take(&ticket.token)?.write(bytes, &digest)
    }

    #[test]
    fn overlapping_saves_do_not_steal_other_builds_paths() {
        let saves = Saves::default();
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("A.ttf");
        let b = dir.path().join("B.ttc");
        let first = saves.park(a.clone(), false, vec![]).unwrap();
        let second = saves.park(b.clone(), false, vec![]).unwrap();
        assert!(write(&saves, &first, b"one").unwrap());
        assert!(write(&saves, &second, b"two").unwrap());
        assert!(write(&saves, &first, b"twice").is_err());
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
        assert!(!write(&saves, &first, b"late").unwrap());
        let source = dir.path().join(".").join("demo.ttf");
        let second = saves.park(output.clone(), true, vec![source]).unwrap();
        assert!(write(&saves, &second, b"bad").is_err());
        assert_eq!(fs::read(&output).unwrap(), b"original");
        let approved = saves.park(output.clone(), true, vec![]).unwrap();
        assert!(write(&saves, &approved, b"replacement").unwrap());
        assert_eq!(fs::read(output).unwrap(), b"replacement");
        assert!(output_path("dir", "../other.ttf").is_err());
    }

    #[test]
    fn unusable_output_folder_offers_another_location_without_a_temp_path() {
        let dir = tempfile::tempdir().unwrap();
        let blocked = dir.path().join("moved-folder");
        fs::write(&blocked, b"occupied").unwrap();
        let saves = Saves::default();
        let ticket = saves.park(blocked.join("out.ttf"), false, vec![]).unwrap();
        let message = write(&saves, &ticket, b"font").unwrap_err();
        assert_eq!(message, "输出目录不可用，请另存到其他位置。");
        assert_eq!(fs::read(blocked).unwrap(), b"occupied");
    }

    #[test]
    fn streams_the_requested_build_from_the_sidecar() {
        check_stream(None, "font");
        check_stream(Some(0), "faces/0/font");
        check_stream(Some(19), "faces/19/font");
    }

    fn check_stream(index: Option<u16>, suffix: &'static str) {
        use std::io::{BufRead, BufReader};
        use std::net::TcpListener;

        let id = "1234567890abcdef1234567890abcdef";
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let bytes: Vec<_> = (0..=255_u8).cycle().take(256 * 1024 + 3).collect();
        let expected = format!("{:x}", Sha256::digest(&bytes));
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut lines = BufReader::new(&stream).lines();
            assert_eq!(
                lines.next().unwrap().unwrap(),
                format!("GET /builds/{id}/{suffix} HTTP/1.1")
            );
            for line in lines {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
                bytes.len()
            )
            .unwrap();
            stream.write_all(&bytes).unwrap();
            bytes
        });
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.ttc");
        let target = Destination {
            path: path.clone(),
            overwrite: false,
            sources: vec![],
        };
        assert!(target.save(&url, id, index, &expected).unwrap());
        assert_eq!(fs::read(path).unwrap(), server.join().unwrap());
    }

    #[test]
    fn failed_or_incomplete_transfers_leave_no_partial_output() {
        struct Disconnect;
        impl Read for Disconnect {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(ErrorKind::ConnectionReset.into())
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.ttf");
        let target = || Destination {
            path: path.clone(),
            overwrite: true,
            sources: vec![],
        };
        let expected = format!("{:x}", Sha256::digest(b"complete"));
        assert!(target().write(&b"partial"[..], &expected).is_err());
        assert!(!path.exists());
        fs::write(&path, b"previous").unwrap();
        let interrupted = (&b"complete"[..]).chain(Disconnect);
        assert!(target().write(interrupted, &expected).is_err());
        assert!(target().write(&b"corrupt!"[..], &expected).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"previous");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
