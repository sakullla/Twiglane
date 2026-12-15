<script lang="ts">
  import type { DiffAlgorithm, OpenedRepository, StashRecord, StatusSnapshot } from "../types";
  import type { ExternalToolContext, ExternalToolRequest } from "../external-tools";
  import Modal from "./Modal.svelte";
  import StashPanel from "./StashPanel.svelte";

  interface Props {
    opened: OpenedRepository;
    disabled: boolean;
    nextId: () => number;
    onClose: () => void;
    onGeneration: (generation: number) => void;
    onSnapshot: (snapshot: StatusSnapshot) => void;
    onFailure: (error: unknown) => void;
    onNotice: (message: string) => void;
    onOpenChanges: (path: string) => void;
    /** 关闭后焦点去处（命令面板打开时由外壳传入）。 */
    returnFocus?: HTMLElement | null;
    /** 保存范围里的文件右键（或菜单键 / Shift+F10）：由外壳给出与改动列表一致的文件操作。 */
    onFileContextMenu?: (path: string, kind: "tracked" | "untracked" | "ignored", point: { x: number; y: number }) => void;
    /** 局部 Stash（R3）：从改动列表选中单个或多个文件打开时限定保存路径范围。 */
    initialPaths?: string[] | null;
    /** R6：从历史储藏徽标打开时自动展开并滚动定位到该储藏记录预览。 */
    initialOid?: string | null;
    /** R14 临时保存文件行「用外部对比工具查看」：请求已带两个版本（stash 提交的父提交与自身），外壳补上 repoPath。 */
    onOpenExternalDiff?: (request: ExternalToolRequest) => void;
    externalTools?: ExternalToolContext | null;
    externalDiffDisabledReason?: string | null;
    /** R2：当前设置的 Diff 算法（缺省 myers），透传给储藏文件差异预览。 */
    diffAlgorithm?: DiffAlgorithm;
    /** R4：导出单条储藏记录为 .patch 补丁（交由外壳打开 PatchModal）。 */
    onExportStashPatch?: (record: StashRecord) => void;
    /** R4：储藏记录增删后通知外壳即时刷新工作台储藏计数。 */
    onStashChanged?: () => void;
  }

  let {
    opened,
    disabled,
    nextId,
    onClose,
    onGeneration,
    onSnapshot,
    onFailure,
    onNotice,
    onOpenChanges,
    onFileContextMenu,
    initialPaths = null,
    initialOid = null,
    returnFocus = null,
    onOpenExternalDiff,
    externalTools = null,
    externalDiffDisabledReason = null,
    diffAlgorithm = "myers",
    onExportStashPatch,
    onStashChanged,
  }: Props = $props();
</script>

<Modal
  title="临时保存"
  titleId="stash-modal-title"
  icon="archive"
  size="xl"
  task="stash"
  {returnFocus}
  onClose={onClose}
>
  <StashPanel
    {opened}
    {disabled}
    {nextId}
    {onGeneration}
    {onSnapshot}
    {onFailure}
    {onNotice}
    {onOpenChanges}
    {onFileContextMenu}
    {initialPaths}
    {initialOid}
    {onOpenExternalDiff}
    {externalTools}
    {externalDiffDisabledReason}
    {diffAlgorithm}
    {onExportStashPatch}
    {onStashChanged}
    embedded
  />
  {#snippet footer()}
    <span class="spacer"></span>
    <button type="button" class="btn btn-secondary" onclick={onClose}>关闭</button>
  {/snippet}
</Modal>
