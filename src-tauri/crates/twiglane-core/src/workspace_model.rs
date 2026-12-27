//! 项目工作区的数据格式。读写与校验在桌面端的 workspaces 模块，设置文件只保存这些结构。

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManifestLocation {
    pub host_id: String,
    pub path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManifestRepository {
    pub id: String,
    pub name: String,
    pub locations: Vec<ManifestLocation>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub schema_version: u32,
    pub workspace_id: String,
    pub name: String,
    pub revision: u64,
    pub repositories: Vec<ManifestRepository>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub manifest: Manifest,
    pub source_path: Option<String>,
    pub digest: Option<String>,
    pub error: Option<String>,
    #[serde(default)]
    pub favorites: HashSet<String>,
    /// Verified canonical checkout -> Git common directory; never exported to the shared file.
    #[serde(default)]
    pub bindings: BTreeMap<String, String>,
}
