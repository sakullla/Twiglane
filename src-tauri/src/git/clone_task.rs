//! 仅保留克隆本次调用的控制句柄，不按仓库取消，也不把 stderr 透传到界面。
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, Weak};

use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::shutdown::Shutdown;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
    #[default]
    Preparing,
    Receiving,
    Resolving,
    Checkout,
    Submodules,
    Opening,
    Checking,
    Unsupported,
}

#[derive(Clone, Default, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    pub phase: Phase,
    pub percent: Option<u8>,
    pub path: Option<String>,
    pub cancelling: bool,
}

#[derive(Default)]
pub(crate) struct Task {
    progress: Mutex<Progress>,
    pub cancel: Arc<Shutdown>,
}

static TASKS: LazyLock<Mutex<HashMap<String, Weak<Task>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

impl Task {
    pub fn register(key: String) -> Result<Arc<Self>, AppError> {
        let mut tasks = TASKS.lock().unwrap();
        tasks.retain(|_, task| task.strong_count() != 0);
        if tasks.contains_key(&key) {
            return Err(AppError::new("busy", "这个克隆请求仍在执行。"));
        }
        let task = Arc::new(Self::default());
        tasks.insert(key, Arc::downgrade(&task));
        Ok(task)
    }

    pub fn get(key: &str) -> Option<Arc<Self>> {
        TASKS.lock().unwrap().get(key).and_then(Weak::upgrade)
    }

    pub fn request_cancel(&self) -> bool {
        let mut progress = self.progress.lock().unwrap();
        if matches!(progress.phase, Phase::Unsupported | Phase::Opening) {
            return false;
        }
        if !progress.cancelling {
            progress.cancelling = true;
            self.cancel.cancel();
        }
        true
    }

    pub fn snapshot(&self) -> Progress {
        self.progress.lock().unwrap().clone()
    }

    pub fn set_path(&self, path: String) {
        self.progress.lock().unwrap().path = Some(path);
    }

    pub fn advance(&self, phase: Phase, percent: Option<u8>) {
        let mut progress = self.progress.lock().unwrap();
        progress.phase = phase;
        progress.percent = percent.filter(|value| *value <= 100);
    }
}

/// Git 用 CR 刷新同一行，也会在分块边界拆开数字。只识别本地 Git 的固定前缀，
/// 不接受 remote: 或路径等任意文本作为阶段。限制单行缓冲长度。
#[derive(Default)]
pub(super) struct ProgressReader {
    line: Vec<u8>,
}

impl ProgressReader {
    pub fn feed(&mut self, task: &Task, bytes: &[u8]) {
        for &byte in bytes {
            if matches!(byte, b'\r' | b'\n') {
                if let Ok(line) = std::str::from_utf8(&self.line) {
                    if let Some((phase, percent)) = parse(line) {
                        task.advance(phase, percent);
                    }
                }
                self.line.clear();
            } else if self.line.len() < 128 {
                self.line.push(byte);
            }
        }
    }
}

fn parse(line: &str) -> Option<(Phase, Option<u8>)> {
    if line.starts_with("Submodule '") || line.starts_with("Submodule path '") {
        return Some((Phase::Submodules, None));
    }
    let (label, detail) = line.split_once(':')?;
    let phase = match label {
        "Receiving objects" => Phase::Receiving,
        "Resolving deltas" => Phase::Resolving,
        "Updating files" | "Checking out files" | "Filtering content" => Phase::Checkout,
        _ => return None,
    };
    let percent = detail.trim_start().split_once('%').and_then(|(n, _)| {
        n.parse::<u8>().ok().filter(|n| *n <= 100)
    });
    Some((phase, percent))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn clone_cancel_is_scoped_and_stale_ids_cannot_cancel_opening() {
        let first = Task::register("local:test-1".into()).unwrap();
        let second = Task::register("remote:test-1".into()).unwrap();
        assert!(Task::register("local:test-1".into()).is_err());
        assert!(first.request_cancel() && first.request_cancel());
        assert!(first.cancel.is_cancelled());
        assert!(!second.cancel.is_cancelled());
        second.advance(Phase::Opening, None);
        assert!(!second.request_cancel());
        drop(first);
        assert!(Task::get("local:test-1").is_none());
    }

    pub(crate) fn only_known_progress_is_forwarded_across_chunks() {
        let task = Task::default();
        let mut reader = ProgressReader::default();
        reader.feed(&task, b"remote: Receiving objects: 99%\rReceiving objects:   4");
        assert_eq!(task.snapshot(), Progress::default());
        reader.feed(&task, b"7% (4/8)\rremote: SECRET\n");
        assert_eq!(task.snapshot().percent, Some(47));
        assert_eq!(task.snapshot().phase, Phase::Receiving);
        reader.feed(&task, b"Resolving deltas: 102%\r");
        assert_eq!(task.snapshot().phase, Phase::Resolving);
        assert_eq!(task.snapshot().percent, None);
        reader.feed(&task, b"Updating files: 100%\nSubmodule 'SECRET' registered\n");
        assert_eq!(task.snapshot().phase, Phase::Submodules);
        assert!(!serde_json::to_string(&task.snapshot()).unwrap().contains("SECRET"));
    }
}
