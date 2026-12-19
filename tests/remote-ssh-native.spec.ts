// @vitest-environment node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

/* ------------------------------------------------------------------ *
 * 远程 SSH 原生契约：前端只经这些命令读写；命令必须在 build.rs 与主窗口
 * capability 中登记；秘密只走钥匙串；Askpass、快照与安装脚本的边界写死在
 * 源码里，改掉任何一条都会在这里失败。
 * 真正的行为断言在 Rust 侧（src-tauri/src/remote_ssh/tests.rs）。
 * ------------------------------------------------------------------ */

const read = (path: string) => readFileSync(path, "utf8");

const COMMANDS = [
  "remote_ssh_settings",
  "set_remote_ssh_enabled",
  "remote_ssh_save_target",
  "remote_ssh_delete_target",
  "remote_ssh_set_password",
  "remote_ssh_delete_password",
  "remote_ssh_test",
  "remote_ssh_cancel",
  "remote_ssh_install_agent",
];

describe("远程 SSH 的命令边界", () => {
  it("前端每个动作只经一条命令，参数保持 camelCase", () => {
    const api = read("src/lib/api.ts");
    expect(api).toContain('invoke<RemoteSshSettings>("remote_ssh_settings")');
    expect(api).toContain('invoke<void>("set_remote_ssh_enabled", { enabled })');
    expect(api).toContain('invoke<SshTarget>("remote_ssh_save_target", { target })');
    expect(api).toContain('invoke<void>("remote_ssh_delete_target", { targetId })');
    expect(api).toContain('invoke<void>("remote_ssh_set_password", { targetId, password })');
    expect(api).toContain('invoke<void>("remote_ssh_delete_password", { targetId })');
    expect(api).toContain('invoke<SshProbe>("remote_ssh_test", { requestId, targetId })');
    expect(api).toContain('invoke<void>("remote_ssh_cancel", { requestId })');
    expect(api).toContain('call<SshInstallOutcome>("remote_ssh_install_agent", { request, onProgress })');
  });

  it("DTO 只有布尔 hasPassword，没有秘密字段", () => {
    const types = read("src/lib/types.ts");
    expect(types).toContain("hasPassword?: boolean;");
    const start = types.indexOf("export interface SshTarget {");
    const end = types.indexOf("}", start);
    const block = types.slice(start, end);
    expect(block).not.toMatch(/password\s*:/);
    expect(block).not.toMatch(/secret\s*:/);
    expect(block).toContain("revision: number;");
    expect(block).toContain("sharedHostId: string | null;");
  });

  it("命令在 build.rs 与主窗口 capability 中登记", () => {
    const build = read("src-tauri/build.rs");
    for (const command of COMMANDS) expect(build).toContain(`"${command}"`);
    const capabilities = read("src-tauri/capabilities/default.json");
    for (const command of COMMANDS) {
      expect(capabilities).toContain(`allow-${command.replace(/_/g, "-")}`);
    }
  });

  it("总开关在设置里缺省关闭，主机记录不含密码字段", () => {
    const state = read("src-tauri/src/state.rs");
    expect(state).toContain("pub struct RemoteSsh");
    expect(state).toMatch(/#\[serde\(default\)\]\r?\n\s+pub enabled: bool,/);
    const start = state.indexOf("pub struct SshTarget {");
    const end = state.indexOf("}", start);
    const block = state.slice(start, end);
    for (const field of [
      "display_name",
      "host",
      "port",
      "user",
      "auth_method",
      "identity_file",
      "ssh_config",
      "default_path",
      "enabled",
      "shared_host_id",
      "revision",
    ]) {
      expect(block).toContain(field);
    }
    expect(block).not.toMatch(/password/);
    expect(block).not.toMatch(/secret/);
  });

  it("SSH 密码用独立钥匙串命名空间，不复用 MR/PR 条目", () => {
    const credential = read("src-tauri/src/change_request/credential.rs");
    expect(credential).toContain('pub const KEYRING_SERVICE: &str = "twiglane.change-request";');
    expect(credential).toContain('pub const REMOTE_SSH_SERVICE: &str = "twiglane.remote-ssh";');
    expect(credential).toContain("pub fn remote_ssh()");
    const ssh = read("src-tauri/src/remote_ssh/mod.rs");
    expect(ssh).toContain("KeyringStore::remote_ssh()");
  });
});

describe("远端组件发行清单", () => {
  it("逐平台核对签名、Windows exe 与 macOS 原始二进制的摘要", () => {
    const root = mkdtempSync(join(tmpdir(), "twiglane-agent-manifest-"));
    const run = (action: "--write" | "--check") =>
      spawnSync(process.execPath, [
        "scripts/remote-worktree/agent-v2-manifest.mjs", action, root,
        "--version", "1.2.3", "--require-all",
      ], { encoding: "utf8" });
    try {
      const linux = ["Linux-x86_64", "Linux-aarch64"];
      const mac = ["macOS-x86_64", "macOS-aarch64"];
      const windows = join(root, "Windows-x86_64", "twiglane-agent-v2.exe");
      const macAsset = join(root, "macOS-x86_64", "twiglane-agent-v2.gz");
      const binary = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 10, 13, 127, 255]);
      const writeArtifact = (path: string) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, path.endsWith(".gz") ? gzipSync(binary) : binary);
        writeFileSync(`${path}.sig`, "c2ln");
        writeFileSync(`${path}.digest.sig`, "YXR0");
      };
      for (const target of linux) writeArtifact(join(root, target, "twiglane-agent-v2"));
      for (const target of mac) writeArtifact(join(root, target, "twiglane-agent-v2.gz"));
      const missing = run("--write");
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain("Windows-x86_64/twiglane-agent-v2.exe");
      writeArtifact(windows);
      expect(run("--write").status).toBe(0);
      expect(run("--check").status).toBe(0);
      const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
      expect(manifest.artifacts).toHaveLength(5);
      expect(manifest.artifacts.find((entry: { system: string }) => entry.system === "Windows")).toMatchObject({
        file: "Windows-x86_64/twiglane-agent-v2.exe",
        architecture: "x86_64",
        version: "1.2.3",
        signature: "c2ln",
        digestSignature: "YXR0",
      });
      const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
      const macZip = readFileSync(macAsset);
      expect(manifest.artifacts.find((entry: { file: string }) => entry.file.startsWith("macOS-x86_64/"))).toMatchObject({
        sha256: digest(binary),
        resourceSha256: digest(macZip),
        digestSignature: "YXR0",
      });
      const rawMac = macAsset.slice(0, -3);
      writeFileSync(rawMac, binary);
      expect(run("--check").status).toBe(1);
      unlinkSync(rawMac);
      macZip[4] ^= 1;
      writeFileSync(macAsset, macZip);
      expect(run("--check").status).toBe(1);
      writeArtifact(macAsset);
      writeFileSync(windows, "tampered");
      expect(run("--check").status).toBe(1);
      writeArtifact(windows);
      unlinkSync(`${windows}.digest.sig`);
      const missingSignature = run("--check");
      expect(missingSignature.status).toBe(1);
      expect(missingSignature.stderr).toContain(".exe.digest.sig");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("直接 OpenSSH 连接的边界", () => {
  it("连接配置来自 ssh -G 快照并冻结信任与跳板", () => {
    const config = read("src-tauri/src/remote_ssh/config.rs");
    expect(config).toContain('command.arg("-G")');
    expect(config).toContain("userknownhostsfile");
    expect(config).toContain("revokedhostkeys");
    expect(config).toContain("proxyjump");
    expect(config).toContain("StrictHostKeyChecking yes");
    expect(config).toContain("UpdateHostKeys no");
    expect(config).toContain("MAX_HOPS");
  });

  it("冻结配置在用户未设置时补心跳，断线约 45 秒内暴露", () => {
    const config = read("src-tauri/src/remote_ssh/config.rs");
    expect(config).toContain('KEEPALIVE_INTERVAL: &str = "15"');
    expect(config).toContain('KEEPALIVE_COUNT_MAX: &str = "3"');
    expect(config).toContain("serveraliveinterval");
    expect(config).toContain("serveralivecountmax");
  });

  it("原地重连与取消重连经独立命令，并在 build.rs 与主窗口 capability 中登记", () => {
    const port = read("src/lib/remote-worktree.ts");
    expect(port).toContain('call<RemoteOpenResult>("remote_worktree_reconnect", { sessionId, onProgress })');
    expect(port).toContain('invoke("remote_worktree_cancel_reconnect", { sessionId })');
    const build = read("src-tauri/build.rs");
    const capabilities = read("src-tauri/capabilities/default.json");
    for (const command of ["remote_worktree_reconnect", "remote_worktree_cancel_reconnect"]) {
      expect(build).toContain(`"${command}"`);
      expect(capabilities).toContain(`allow-${command.replace(/_/g, "-")}`);
    }
  });

  it("不查找也不调用 Cliora 连接器", () => {
    for (const path of [
      "src-tauri/src/remote_ssh/mod.rs",
      "src-tauri/src/remote_ssh/config.rs",
      "src-tauri/src/remote_ssh/transport.rs",
    ]) {
      const source = read(path);
      expect(source).not.toContain("--twiglane-remote-v1");
      expect(source).not.toContain("cliora-twiglane-connector");
      expect(source).not.toContain("CLIORA_TWIGLANE_TEST_DB");
    }
  });

  it("askpass 只回答密码与口令提示，绝不回答主机密钥问题", () => {
    const password = read("src-tauri/src/remote_ssh/password.rs");
    expect(password).toContain("TWIGLANE_SSH_ASKPASS_SECRET");
    expect(password).toContain("authenticity");
    expect(password).toContain("fingerprint");
    expect(password).toContain("yes/no");
    expect(password).toContain("0o600");
  });

  it("安装脚本先写临时文件、核对摘要、再原子替换", () => {
    const transport = read("src-tauri/src/remote_ssh/transport.rs");
    expect(transport).toContain(".incoming.$$");
    expect(transport).toContain("agent_digest_mismatch");
    expect(transport).toContain('"mv -f ');
    expect(transport).toContain("twiglane-agent-v2");
    expect(transport).toContain("agent/v2");
    // 只有校验过的十六进制摘要可以拼进远端命令。
    expect(transport).toContain("fn checked_hex");
  });

  it("按 system/architecture 选择签名产物，没有匹配项就明确失败", () => {
    const artifact = read("src-tauri/src/remote_ssh/artifact.rs");
    expect(artifact).toContain("pub(crate) fn normalize");
    expect(artifact).toContain("agent_artifact_unavailable");
    expect(artifact).toContain("agent_digest_mismatch");
    expect(artifact).toContain("agent_artifact_signature");
    expect(artifact).toContain("manifest.json");
    expect(artifact).toContain("MAX_ARTIFACT_BYTES");
    const ssh = read("src-tauri/src/remote_ssh/mod.rs");
    // 复用已安装组件前先握手；不兼容才进入确认安装。
    expect(ssh).toContain("agent_compatible");
    expect(ssh).toContain("install_required");
    expect(ssh).toContain("confirmationId");
  });
});
