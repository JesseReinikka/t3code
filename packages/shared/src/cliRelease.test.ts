import { describe, expect, it } from "vite-plus/test";

import {
  cliArchiveTarCommand,
  cliReleaseAssetUrl,
  cliReleaseBaseUrl,
  cliReleaseIndexPageUrl,
  isForkReleaseOf,
  newestCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it.each([
    ["0.1.16", undefined, "https://github.com/pingdotgg/t3code/releases/download"],
    [
      "0.1.17-nightly.20261220.3",
      undefined,
      "https://github.com/pingdotgg/t3code/releases/download",
    ],
    ["0.1.16-combined.2", undefined, "https://github.com/JesseReinikka/t3code/releases/download"],
    ["0.1.16-combined.2", "https://mirror.example/t3", "https://mirror.example/t3"],
  ])("downloads release %s with base URL %s from %s", (version, baseUrl, expected) => {
    expect(cliReleaseBaseUrl(version, baseUrl)).toBe(expected);
  });

  it.each([
    ["0.1.17", "pingdotgg/t3code"],
    ["0.1.17-nightly.20261220.3", "pingdotgg/t3code"],
    ["0.1.17-combined.1", "JesseReinikka/t3code"],
  ])("a build of %s lists the releases of %s", (version, repository) => {
    expect(cliReleaseIndexPageUrl(2, 100, version)).toBe(
      `https://api.github.com/repos/${repository}/releases?per_page=100&page=2`,
    );
  });

  it("keeps a signed mirror's token intact", () => {
    expect(
      cliReleaseAssetUrl("0.1.16", "SHA256SUMS", "https://mirror.example/t3/?token=abc/"),
    ).toBe("https://mirror.example/t3/v0.1.16/SHA256SUMS?token=abc/");
  });

  it.each([
    ["0.1.16-combined.2", "0.1.16", true],
    ["0.1.16-combined.2", "0.1.17", false],
    ["0.1.16-combined.2", "0.1.16-combined.1", false],
    ["0.1.16", "0.1.16", false],
  ])("fork release %s builds on upstream %s: %s", (version, upstream, expected) => {
    expect(isForkReleaseOf(version, upstream)).toBe(expected);
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "preview", { includeDrafts: true })).toBe(
      "1.2.4-preview.20260912.9",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });
});
