import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import { hostSyncMessage, type HostSyncResult } from "../src/lib/remote-worktree";

/* ------------------------------------------------------------------ *
 * host-sync v1 的前端契约：deep link 只带会话引用，同步结果只描述状态；
 * 配置与密码都不经过 URL 或界面文案。真正的会话、关联与写入行为断言在
 * Rust 侧（src-tauri/crates/twiglane-remote/src/remote_ssh_sync.rs）与 Cliora 的对应模块里。
 *
 * 本版本只有 helper 级入口（--host-sync-v1）：应用内 IPC 接收接线延后到 T6，
 * 因此这里不断言、也不 mock 任何 host-sync 的 IPC 命令。
 * ------------------------------------------------------------------ */
const read = (path: string) => readFileSync(path, "utf8");

const fixture = JSON.parse(read("tests/fixtures/remote-host-sync/v1.json"));

// @vitest-environment node

it("SSH 前端契约：命令参数、无秘密字段与同步回执", async () => {
  await runSteps([
    ["deep link 只携带一次性会话引用，链接里没有配置或秘密", () => {
      const url = new URL(fixture.deepLink);
      expect(url.protocol).toBe("twiglane:");
      const hostSync = url.searchParams.getAll("hostSync");
      expect(hostSync).toEqual([fixture.sessionRef]);
      expect(fixture.sessionRef).toMatch(/^[0-9a-f]{64}$/);
      // 链接里除了会话引用之外的字段都是审查身份，不含主机配置或密码。
      const forbidden = ["password", "secret", "identityFile", "defaultPath", "authMethod", "host=", "user="];
      for (const field of forbidden) expect(fixture.deepLink).not.toContain(field);
      expect(fixture.deepLink).not.toContain(fixture.secretSentinel);
    }],
    ["审查链接只把 hostSync 当作可选的 64 位十六进制引用", () => {
      const review = read("src-tauri/crates/twiglane-remote/src/remote_worktree/review.rs");
      expect(review).toContain('values.remove("hostSync")');
      expect(review).toContain('result.host_sync.as_deref().is_some_and(|v| !hex(v, 64))');
      // 返回事件只回审查事实：同步引用不外溢。
      expect(review).not.toContain('.append_pair("hostSync"');
    }],
    ["同步回执只描述状态，不把密码或配置回显到界面文案", () => {
      for (const item of fixture.cases) {
        const result = item.receive as HostSyncResult;
        const message = hostSyncMessage(result);
        expect(message.length).toBeGreaterThan(0);
        expect(message).not.toContain(fixture.secretSentinel);
        expect(message).not.toMatch(/password|密码[:：]\s*\S/);
        // 回执本身也没有秘密字段：只有 state。
        for (const receipt of result.receipts) {
          expect(Object.keys(receipt).sort()).toEqual(["kind", "state"]);
        }
      }
    }],
    ["部分失败、未知与未关联冲突都必须说清下一步", () => {
      const partial = fixture.cases.find((item: { name: string }) => item.name === "partial").receive as HostSyncResult;
      expect(hostSyncMessage(partial)).toContain("配置已保存");
      expect(hostSyncMessage(partial)).toContain("原密码仍保留");
      expect(partial.sessionClosed).toBe(false);
      const unknown = fixture.cases.find((item: { name: string }) => item.name === "unknown").receive as HostSyncResult;
      expect(hostSyncMessage(unknown)).toContain("无法比较");
      const association = fixture.cases.find((item: { name: string }) => item.name === "association-required").receive as HostSyncResult;
      expect(hostSyncMessage(association)).toContain("需要先选定");
      expect(association.sessionClosed).toBe(false);
      // 同地址但已关联到别的共享标识：只报冲突，不声明任何写入。
      const conflict = fixture.cases.find((item: { name: string }) => item.name === "association-conflict").receive as HostSyncResult;
      expect(conflict.result).toBe("association_conflict");
      expect(conflict.receipts).toEqual([]);
      expect(conflict.sessionClosed).toBe(false);
      expect(hostSyncMessage(conflict)).toContain("另一个共享标识");
      expect(hostSyncMessage(conflict)).toContain("没有写入任何内容");
    }],
    ["前端每个动作只经一条命令，参数保持 camelCase", () => {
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
    }],
    ["DTO 只有布尔 hasPassword，没有秘密字段", () => {
      const types = read("src/lib/types.ts");
      expect(types).toContain("hasPassword?: boolean;");
      const start = types.indexOf("export interface SshTarget {");
      const end = types.indexOf("}", start);
      const block = types.slice(start, end);
      expect(block).not.toMatch(/password\s*:/);
      expect(block).not.toMatch(/secret\s*:/);
      expect(block).toContain("revision: number;");
      expect(block).toContain("sharedHostId: string | null;");
    }],
  ]);
}, 6 * STEP_TIMEOUT);
