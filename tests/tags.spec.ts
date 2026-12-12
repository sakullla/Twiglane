// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  changelogClipboardBlockedReason,
  changelogFileName,
  CHANGELOG_CLIPBOARD_MAX_COMMITS,
  compareTagNamesDesc,
  localOnlyTags,
  remoteOnlyTags,
  tagVerifyKey,
  tagVerifyView,
  filterCounts,
  formatChangelogMarkdown,
  groupCommitsByType,
  isMergeCommitSummary,
  isRedundantTagNote,
  matchesTagFilter,
  parseTagIdentity,
  previousTag,
  sortTags,
  suggestNextVersion,
  suggestNextVersions,
  tagKind,
  tagRemoteState,
  tagRowSummary,
  tagSeriesList,
  tagTimestamp,
  validateTagName,
} from "../src/lib/tags";

const tag = (name: string, targetOid = "a".repeat(40)) => ({ name, targetOid });

describe("validateTagName", () => {
  it("合法名称返回 null", () => {
    expect(validateTagName("v1.2.3")).toBeNull();
    expect(validateTagName("release/2026-12")).toBeNull();
    expect(validateTagName("标签-一", ["v1.0.0"])).toBeNull();
  });

  it("空名称提示输入", () => {
    expect(validateTagName("")).toBe("请输入标签名称。");
  });

  it.each([
    ["-v1", "-"],
    ["v 1", "空白"],
    ["v\t1", "空白"],
    ["v\u0001", "控制字符"],
    ["v\u007f", "控制字符"],
    ["v~1", "~"],
    ["v^1", "^"],
    ["v:1", ":"],
    ["v?1", "?"],
    ["v*1", "*"],
    ["v[1", "["],
    ["v\\1", "\\"],
    ["v1..2", ".."],
    ["v@{1", "@{"],
    ["v1.", "以 . 结尾"],
    ["v1.lock", ".lock"],
  ])("镜像后端规则：%s 被拒绝", (name, reason) => {
    const message = validateTagName(name);
    expect(message).not.toBeNull();
    expect(message).toContain(reason);
  });

  it.each([
    [".hidden", "以 . 开头"],
    ["a/.b", "以 . 开头"],
    ["a/./b", "以 . 开头"],
    ["a//b", "//"],
    ["/a", "/ 开头或结尾"],
    ["release/", "/ 开头或结尾"],
    ["/", "/ 开头或结尾"],
    ["a.lock/b", ".lock"],
  ])("check-ref-format 分段规则：%s 被拒绝", (name, reason) => {
    const message = validateTagName(name);
    expect(message).not.toBeNull();
    expect(message).toContain(reason);
  });

  it("分段规则边界：分段内的点与 lock 片段允许", () => {
    expect(validateTagName("a/b.c")).toBeNull();
    expect(validateTagName("a/lock.b/c")).toBeNull();
    expect(validateTagName("a.lockx/b")).toBeNull();
  });

  it("边界：单个 @、中间的点与 lock 前缀都允许", () => {
    expect(validateTagName("@")).toBeNull();
    expect(validateTagName("v1.2")).toBeNull();
    expect(validateTagName("lock.v1")).toBeNull();
  });

  it("与已有标签重名时拒绝，大小写不同不算重名", () => {
    expect(validateTagName("v1.0.0", ["v0.9.0", "v1.0.0"])).toBe("已有名为 v1.0.0 的标签。");
    expect(validateTagName("V1.0.0", ["v1.0.0"])).toBeNull();
    expect(validateTagName("v1.0.0", new Set(["v1.0.0"]))).not.toBeNull();
  });
});

describe("suggestNextVersion", () => {
  it("取版本最高者末位加 1，保留 v 前缀", () => {
    expect(suggestNextVersion([tag("v1.2.3"), tag("v1.10.0"), tag("v1.9.9")])).toBe("v1.10.1");
  });

  it("按数值而非字典序比较，列表顺序不影响结果", () => {
    expect(suggestNextVersion([tag("v0.9.0"), tag("v0.10.0")])).toBe("v0.10.1");
    expect(suggestNextVersion([tag("2.0.0"), tag("v10.0.0")])).toBe("v10.0.1");
  });

  it("无前缀版本号保持无前缀", () => {
    expect(suggestNextVersion([tag("1.2.9")])).toBe("1.2.10");
  });

  it("忽略预发布、四段和其它命名", () => {
    expect(suggestNextVersion([tag("v2.0.0-rc.1"), tag("v1.0.0"), tag("release"), tag("v3.0.0.1")])).toBe("v1.0.1");
  });

  it("超大数字不丢精度", () => {
    expect(suggestNextVersion([tag("v1.0.9007199254740993")])).toBe("v1.0.9007199254740994");
  });

  it("没有可识别的版本号或空列表时返回 null", () => {
    expect(suggestNextVersion([])).toBeNull();
    expect(suggestNextVersion([tag("release"), tag("v1.2"), tag("V1.2.3")])).toBeNull();
  });

  it("版本相同时取列表靠前的前缀", () => {
    expect(suggestNextVersion([tag("1.0.0"), tag("v1.0.0")])).toBe("1.0.1");
  });
});

describe("previousTag", () => {
  const list = [tag("v3"), tag("v2"), tag("v1")];

  it("返回列表中的下一项", () => {
    expect(previousTag(list, "v3")?.name).toBe("v2");
    expect(previousTag(list, "v2")?.name).toBe("v1");
  });

  it("最后一项、找不到或空列表时返回 null", () => {
    expect(previousTag(list, "v1")).toBeNull();
    expect(previousTag(list, "missing")).toBeNull();
    expect(previousTag([], "v1")).toBeNull();
  });
});

describe("tagTimestamp 与 sortTags", () => {
  const timed = (name: string, createdAt: number, taggedAt?: number | null) => ({
    name,
    targetOid: "a".repeat(40),
    createdAt,
    taggedAt,
  });

  it("tagTimestamp 优先取 taggedAt，缺失回落 createdAt，无效或非正数归 0", () => {
    expect(tagTimestamp(timed("a", 100, 200))).toBe(200);
    expect(tagTimestamp(timed("b", 100, null))).toBe(100);
    expect(tagTimestamp(timed("c", 100, undefined))).toBe(100);
    expect(tagTimestamp(timed("d", 100, 0))).toBe(0);
    expect(tagTimestamp(timed("e", 0, null))).toBe(0);
    expect(tagTimestamp(timed("f", -50, null))).toBe(0);
    expect(tagTimestamp(timed("g", Number.NaN, null))).toBe(0);
    expect(tagTimestamp(timed("h", Number.POSITIVE_INFINITY, null))).toBe(0);
  });

  it("默认按时间倒序排列，优先 taggedAt，使多版本段最新标签排在最前", () => {
    // 模拟后端 -version:refname 返回：2.1.0 在前，但 1.2.0 晚创建；1.1.0 为附注标签且 taggedAt 最新
    const input = [
      timed("2.1.0", 1_700_000_100, null),
      timed("1.2.0", 1_700_000_200, null),
      timed("1.1.0", 1_700_000_050, 1_700_000_300),
    ];
    expect(sortTags(input).map((item) => item.name)).toEqual(["1.1.0", "1.2.0", "2.1.0"]);
    expect(sortTags(input, "time").map((item) => item.name)).toEqual(["1.1.0", "1.2.0", "2.1.0"]);
    // 不修改入参数组
    expect(input.map((item) => item.name)).toEqual(["2.1.0", "1.2.0", "1.1.0"]);
  });

  it("缺失或 0 时间戳稳定置后，同时间按输入顺序（版本倒序）兜底", () => {
    const input = [
      timed("v3.0.0", 0, null),
      timed("v2.1.0", 1_700_000_100, null),
      timed("v2.0.0", 1_700_000_100, null),
      timed("v1.5.0", 0, 0),
      timed("v1.2.0", 1_700_000_200, null),
      timed("v1.0.0", Number.NaN, null),
    ];
    expect(sortTags(input, "time").map((item) => item.name)).toEqual([
      "v1.2.0",
      "v2.1.0",
      "v2.0.0",
      "v3.0.0",
      "v1.5.0",
      "v1.0.0",
    ]);
  });

  it("version 模式保持输入顺序（-version:refname）且返回新数组", () => {
    const input = [timed("2.1.0", 1_700_000_100), timed("1.2.0", 1_700_000_200)];
    const sorted = sortTags(input, "version");
    expect(sorted).not.toBe(input);
    expect(sorted.map((item) => item.name)).toEqual(["2.1.0", "1.2.0"]);
  });

  it("suggestNextVersion 不受时间倒序排序影响，始终取最高语义版本号递增", () => {
    const input = [timed("2.1.0", 1_700_000_100), timed("1.2.0", 1_700_000_200)];
    const byTime = sortTags(input, "time");
    expect(byTime[0].name).toBe("1.2.0");
    expect(suggestNextVersion(byTime)).toBe("2.1.1");
    expect(suggestNextVersion(input)).toBe("2.1.1");
    expect(suggestNextVersions(byTime)).toEqual([
      { kind: "patch", label: "补丁", version: "2.1.1" },
      { kind: "minor", label: "次版本", version: "2.2.0" },
      { kind: "major", label: "主版本", version: "3.0.0" },
    ]);
  });
});

describe("tagKind", () => {
  it("按 annotated 字段判定，缺失时为 unknown", () => {
    expect(tagKind({ annotated: true })).toBe("annotated");
    expect(tagKind({ annotated: false })).toBe("lightweight");
    expect(tagKind({})).toBe("unknown");
    expect(tagKind({ annotated: undefined })).toBe("unknown");
  });
});

describe("远程状态与筛选计数", () => {
  const local = "a".repeat(40);
  const other = "b".repeat(40);
  const tags = [tag("pushed", local), tag("unpushed", local), tag("diverged", local), tag("unpushed-2", local)];
  const remote = new Map([["pushed", local], ["diverged", other], ["remote-only", other]]);

  it("tagRemoteState 区分已推送、未推送、远程不同与未知", () => {
    expect(tagRemoteState(tags[0], remote)).toBe("pushed");
    expect(tagRemoteState(tags[1], remote)).toBe("unpushed");
    expect(tagRemoteState(tags[2], remote)).toBe("diverged");
    expect(tagRemoteState(tags[0], null)).toBe("unknown");
  });

  it("filterCounts 统计三个筛选，只在远程的标签不计入", () => {
    expect(filterCounts(tags, remote)).toEqual({ all: 4, unpushed: 2, diverged: 1 });
  });

  it("远程状态未知时后两项为 null", () => {
    expect(filterCounts(tags, null)).toEqual({ all: 4, unpushed: null, diverged: null });
  });

  it("空列表和远程为空时计数为 0", () => {
    expect(filterCounts([], new Map())).toEqual({ all: 0, unpushed: 0, diverged: 0 });
    expect(filterCounts(tags, new Map())).toEqual({ all: 4, unpushed: 4, diverged: 0 });
  });

  it("matchesTagFilter：全部总是命中，未知时其它筛选都不命中", () => {
    expect(matchesTagFilter(tags[0], "all", null)).toBe(true);
    expect(matchesTagFilter(tags[1], "unpushed", null)).toBe(false);
    expect(matchesTagFilter(tags[1], "unpushed", remote)).toBe(true);
    expect(matchesTagFilter(tags[2], "diverged", remote)).toBe(true);
    expect(matchesTagFilter(tags[0], "diverged", remote)).toBe(false);
  });
});

describe("多系列与非三段版本识别（parseTagIdentity / previousTag / suggestNextVersions）", () => {
  it("识别路径、@ 包、连字符前缀，以及两段/四段/CalVer/单段递增与预发布", () => {
    expect(parseTagIdentity("plugin-sdk/v0.12.0")).toMatchObject({
      series: "plugin-sdk",
      separator: "/",
      shortName: "v0.12.0",
      scheme: "semver3",
      prerelease: null,
    });
    expect(parseTagIdentity("@scope/pkg@1.2.3")).toMatchObject({
      series: "@scope/pkg",
      separator: "@",
      shortName: "1.2.3",
      scheme: "semver3",
    });
    expect(parseTagIdentity("frontend-v2.1")).toMatchObject({
      series: "frontend",
      separator: "-",
      shortName: "v2.1",
      scheme: "version2",
    });
    expect(parseTagIdentity("v1.5.0-rc.1")).toMatchObject({
      series: "",
      shortName: "v1.5.0-rc.1",
      scheme: "semver3",
      prerelease: "rc.1",
    });
    expect(parseTagIdentity("2026-12-10")).toMatchObject({
      series: "",
      scheme: "calver",
      dateSeparator: "-",
      prerelease: null,
    });
    expect(parseTagIdentity("v1.2.3.4")).toMatchObject({
      series: "",
      scheme: "version4",
    });
    expect(parseTagIdentity("build-108")).toMatchObject({
      series: "build",
      separator: "-",
      shortName: "108",
      scheme: "counter",
    });
  });

  it("previousTag 同系列匹配：v1.5.0 跳过 plugin-sdk/* 精准对齐 v1.4.1，正式版跳过同系列预发布", () => {
    const monorepo = [
      tag("v1.5.0"),
      tag("v1.5.0-rc.2"),
      tag("plugin-sdk/v0.12.0"),
      tag("plugin-sdk/v0.11.0"),
      tag("v1.4.1"),
    ];
    expect(previousTag(monorepo, "v1.5.0")?.name).toBe("v1.4.1");
    expect(previousTag(monorepo, "v1.5.0-rc.2")?.name).toBe("v1.4.1");
    expect(previousTag(monorepo, "plugin-sdk/v0.12.0")?.name).toBe("plugin-sdk/v0.11.0");
    expect(previousTag(monorepo, "plugin-sdk/v0.11.0")).toBeNull();
    expect(tagSeriesList(monorepo)).toEqual([
      { id: "", label: "主版本", count: 3 },
      { id: "plugin-sdk", label: "plugin-sdk", count: 2 },
    ]);
  });

  it("suggestNextVersions 支持两段、四段、CalVer、单段构建号与指定多前缀系列", () => {
    expect(suggestNextVersions([tag("v1.5"), tag("v1.4")]).map((i) => i.version)).toEqual(["v1.6", "v2.0"]);
    expect(suggestNextVersions([tag("v1.2.3.4")]).map((i) => i.version)).toEqual(["v1.2.3.5", "v1.2.4.0", "v1.3.0.0"]);
    expect(suggestNextVersions([tag("build-108"), tag("build-107")]).map((i) => i.version)).toEqual(["build-109"]);
    const fixedDate = new Date(2026, 11, 11);
    expect(suggestNextVersions([tag("2026-12-09")], { now: fixedDate })[0]?.version).toBe("2026-12-11");
    expect(suggestNextVersions([tag("2026-12-11")], { now: fixedDate })[0]?.version).toBe("2026-12-11-1");
    expect(
      suggestNextVersions([tag("v1.5.0"), tag("plugin-sdk/v0.12.0")], { series: "plugin-sdk" }).map((i) => i.version),
    ).toEqual(["plugin-sdk/v0.12.1", "plugin-sdk/v0.13.0", "plugin-sdk/v1.0.0"]);
  });

  it("识别重复附注、合并提交与 Conventional Commits 分组及 Markdown 生成", () => {
    expect(isRedundantTagNote({ name: "v1.5.0", message: "v1.5.0", body: "" })).toBe(true);
    expect(isRedundantTagNote({ name: "v1.5.1", message: "release v1.5.1", body: "" })).toBe(true);
    expect(isRedundantTagNote({ name: "plugin-sdk/v0.12.0", message: "plugin-sdk v0.12.0", body: "" })).toBe(true);
    expect(isRedundantTagNote({ name: "v1.5.0", message: "重大架构升级", body: "" })).toBe(false);
    expect(
      tagRowSummary({ name: "v1.5.0", annotated: true, message: "v1.5.0", commitSubject: "docs: add release notes" }),
    ).toEqual({ text: "docs: add release notes", isCommit: true });

    expect(isMergeCommitSummary("Merge pull request #233 from sakullla/develop")).toBe(true);
    expect(isMergeCommitSummary("feat(ui): add base picker")).toBe(false);

    const commits = [
      { oid: "1".repeat(40), shortOid: "1111111", summary: "feat!: drop legacy api", authorName: "a", authorEmail: "a@test.local", authoredAt: 1, parents: [], labels: [] },
      { oid: "2".repeat(40), shortOid: "2222222", summary: "feat(tags): support series", authorName: "a", authorEmail: "a@test.local", authoredAt: 1, parents: [], labels: [] },
      { oid: "3".repeat(40), shortOid: "3333333", summary: "fix(panel): fence mutations", authorName: "a", authorEmail: "a@test.local", authoredAt: 1, parents: [], labels: [] },
      { oid: "4".repeat(40), shortOid: "4444444", summary: "docs: update readme", authorName: "a", authorEmail: "a@test.local", authoredAt: 1, parents: [], labels: [] },
    ];
    const groups = groupCommitsByType(commits);
    expect(groups.map((g) => g.id)).toEqual(["breaking", "feat", "fix", "docs"]);
    const md = formatChangelogMarkdown(commits, "v1.5.0", true);
    expect(md).toContain("## v1.5.0");
    expect(md).toContain("### 新功能 (1)");
    expect(md).toContain("fix(panel): fence mutations");
  });

  it("识别后缀变体系列（如 2.1.71-his、2.0.82-hiselectron、1.1.19-hisapp），不误判为预发布", () => {
    expect(parseTagIdentity("2.1.71-his")).toMatchObject({
      series: "his",
      seriesPosition: "suffix",
      separator: "-",
      shortName: "2.1.71",
      scheme: "semver3",
      prerelease: null,
    });
    expect(parseTagIdentity("2.0.82-hiselectron")).toMatchObject({
      series: "hiselectron",
      seriesPosition: "suffix",
      separator: "-",
      shortName: "2.0.82",
      prerelease: null,
    });
    expect(parseTagIdentity("1.1.19-hisapp")).toMatchObject({
      series: "hisapp",
      seriesPosition: "suffix",
      separator: "-",
      shortName: "1.1.19",
      prerelease: null,
    });
    expect(parseTagIdentity("2.1.71-his-rc.1")).toMatchObject({
      series: "his",
      seriesPosition: "suffix",
      separator: "-",
      prerelease: "rc.1",
    });
    // 真正的 SemVer 预发布与 git describe 哈希仍归属主版本
    expect(parseTagIdentity("v1.5.0-beta.2")).toMatchObject({ series: "", seriesPosition: "none", prerelease: "beta.2" });
    expect(parseTagIdentity("v1.5.0-g1a2b3c4")).toMatchObject({ series: "", seriesPosition: "none", prerelease: "g1a2b3c4" });

    const mixed = [
      tag("2.1.71-his"),
      tag("2.0.82-hiselectron"),
      tag("1.1.19-hisapp"),
      tag("2.1.70-his"),
      tag("2.0.81-hiselectron"),
      tag("2.1.59"),
    ];
    expect(tagSeriesList(mixed)).toEqual([
      { id: "", label: "主版本", count: 1 },
      { id: "his", label: "his", count: 2 },
      { id: "hiselectron", label: "hiselectron", count: 2 },
      { id: "hisapp", label: "hisapp", count: 1 },
    ]);
    expect(previousTag(mixed, "2.1.71-his")?.name).toBe("2.1.70-his");
    expect(previousTag(mixed, "2.0.82-hiselectron")?.name).toBe("2.0.81-hiselectron");
    expect(previousTag(mixed, "1.1.19-hisapp")).toBeNull();
    expect(suggestNextVersions(mixed, { series: "his" }).map((i) => i.version)).toEqual([
      "2.1.72-his",
      "2.2.0-his",
      "3.0.0-his",
    ]);
    expect(suggestNextVersions(mixed, { series: "hiselectron" }).map((i) => i.version)).toEqual([
      "2.0.83-hiselectron",
      "2.1.0-hiselectron",
      "3.0.0-hiselectron",
    ]);
  });
});

describe("R3 仅远程 / 本地多余标签", () => {
  const local = [tag("v1.0.0"), tag("v2.0.0", "b".repeat(40)), tag("v3.0.0", "c".repeat(40))];
  const remote = [
    { name: "v1.0.0", oid: "a".repeat(40) },
    { name: "v9.0.0", oid: "9".repeat(40), objectOid: "8".repeat(40) },
    { name: "v10.0.0", oid: "1".repeat(40) },
    { name: "v2.0.0", oid: "f".repeat(40) },
  ];

  it("仅远程存在的标签按版本号倒序，带上远程引用值；远程未知时为空", () => {
    expect(remoteOnlyTags(local, remote)).toEqual([
      { name: "v10.0.0", oid: "1".repeat(40), objectOid: null },
      { name: "v9.0.0", oid: "9".repeat(40), objectOid: "8".repeat(40) },
    ]);
    expect(remoteOnlyTags(local, null)).toEqual([]);
    expect(["v2", "v10", "v9"].sort(compareTagNamesDesc)).toEqual(["v10", "v9", "v2"]);
  });

  it("本地多余：远程没有的本地标签（远程不同的不算）；远程未知时为空", () => {
    const remoteMap = new Map(remote.map((item) => [item.name, item.oid]));
    expect(localOnlyTags(local, remoteMap).map((item) => item.name)).toEqual(["v3.0.0"]);
    expect(localOnlyTags(local, null)).toEqual([]);
  });

  it("仅远程筛选不命中本地标签", () => {
    expect(matchesTagFilter(local[2], "remoteOnly", new Map())).toBe(false);
  });
});

describe("R5 签名验证显示", () => {
  it("未验证的签名标签为中性「已签名」，未签名且无结果时不显示", () => {
    expect(tagVerifyView(null, true)).toMatchObject({ label: "已签名", tone: "neutral", verified: false });
    expect(tagVerifyView(undefined, false)).toBeNull();
  });

  it("验证后显示有效（含签名者）/ 无效 / 无法验证及原因", () => {
    expect(tagVerifyView({ status: "valid", signer: "Alice <a@example.com>", reason: null, note: "" }, true)).toMatchObject({
      label: "签名有效",
      tone: "ok",
      title: "签名有效 · 签名者：Alice <a@example.com>",
      verified: true,
    });
    expect(tagVerifyView({ status: "invalid", reason: "bad_signature", note: "" }, true)?.title).toContain("可能已被篡改");
    // SSH：吊销与命名空间限制也报 bad_signature，文案不能只说篡改。
    const ssh = tagVerifyView({ status: "invalid", reason: "bad_signature", note: "", format: "ssh" }, true);
    expect(ssh?.label).toBe("签名无效");
    expect(ssh?.reason).toContain("吊销");
    expect(ssh?.reason).toContain("不允许用于 Git 签名");
    expect(ssh?.reason).not.toContain("可能已被篡改");
    expect(tagVerifyView({ status: "unverifiable", reason: "missing_key", note: "" }, true)).toMatchObject({ label: "无法验证", tone: "warn" });
    expect(tagVerifyView({ status: "unverifiable", reason: "no_allowed_signers", note: "" }, true)?.title).toContain("gpg.ssh.allowedSignersFile");
    expect(tagVerifyView({ status: "unverifiable", reason: "tool_missing", note: "" }, true)?.title).toContain("gpg 或 ssh-keygen");
    expect(tagVerifyView({ status: "unverifiable", reason: "weird", note: "自定义说明" }, true)?.title).toContain("自定义说明");
  });

  it("结果带出签名者与原因字段；远端仓库注明按远端主机的密钥环境验证", () => {
    expect(tagVerifyView({ status: "valid", signer: " Alice ", reason: null, note: "" }, true)).toMatchObject({ signer: "Alice", reason: null, environment: null });
    const local = tagVerifyView({ status: "unverifiable", reason: "missing_key", note: "" }, true);
    expect(local?.reason).toBe("本机没有签名者的公钥，无法验证");
    const remote = tagVerifyView({ status: "unverifiable", reason: "missing_key", note: "" }, true, { remote: true });
    expect(remote?.reason).toBe("远端主机没有签名者的公钥，无法验证");
    expect(remote?.environment).toContain("远端主机");
    expect(remote?.title).toContain("按远端主机上的 gpg / ssh-keygen 与密钥环境验证");
    expect(tagVerifyView({ status: "valid", signer: "Bob", reason: null, note: "" }, true, { remote: true })?.title).toContain("远端主机");
  });

  it("缓存键随标签对象变化（移动后结果失效）", () => {
    expect(tagVerifyKey({ name: "v1", targetOid: "a", objectOid: "t1" })).not.toBe(tagVerifyKey({ name: "v1", targetOid: "a", objectOid: "t2" }));
    expect(tagVerifyKey({ name: "v1", targetOid: "a" })).toBe("v1\u0000a");
  });
});

describe("R6 变更日志导出辅助", () => {
  it("超过剪贴板上限时给出改为保存文件的原因", () => {
    expect(changelogClipboardBlockedReason(CHANGELOG_CLIPBOARD_MAX_COMMITS)).toBeNull();
    expect(changelogClipboardBlockedReason(null)).toBeNull();
    expect(changelogClipboardBlockedReason(CHANGELOG_CLIPBOARD_MAX_COMMITS + 1)).toContain("请保存为文件");
  });

  it("默认文件名去掉路径分隔符", () => {
    expect(changelogFileName("plugin-sdk/v0.12.0")).toBe("CHANGELOG-plugin-sdk-v0.12.0.md");
    expect(changelogFileName("v1.0.0", "text")).toBe("CHANGELOG-v1.0.0.txt");
  });
});
