const { isDeepStrictEqual } = require("node:util");
const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { serverContext } = require("../../spec/helpers/server-context");
const fs = require("fs");
const {
  resolveServer: resolveServerWithContext,
  installServer,
  latestServerVersion,
  toolchainVersion,
  toolPaths,
  shellcheckAsset,
  shfmtAsset,
} = require("../../lib/server");
const resolveServer = (configuredPath, logLevel = "info", managedServer = null) =>
  resolveServerWithContext(
    serverContext({ rootPath: specDirectory, managedServer }),
    configuredPath,
    logLevel,
  );

const main = require("../../lib/main");

const registerAdapter = () => {
  let adapter;
  const disposable = main.consumeIde({
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
  });
  return { adapter, disposable };
};

describe("ide-bash server resolution", () => {
  it("prefers the configured path and launches the start command", async () => {
    const launch = await resolveServer(process.execPath, "debug");
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, ["start"]);
    assert.equal(launch.env.BASH_IDE_LOG_LEVEL, "debug");
  });

  it("falls back to the bundled server module", async () => {
    const launch = await resolveServer("");
    assert.equal(launch.command, process.execPath);
    assert.equal(fs.existsSync(launch.args[0]), true);
    assert.equal(launch.args[1], "start");
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
    const metadata = require("bash-language-server/package.json");
    assert.equal(metadata.name, "bash-language-server");
    assert.equal(launch.version, metadata.version);
    assert.equal(
      fs.existsSync(require.resolve("bash-language-server/tree-sitter-bash.wasm")),
      true,
    );
  });

  it("keeps the bundled server when a managed toolchain is installed", async () => {
    const managed = { modulePath: "/managed/cli.js", version: "9.9.9" };
    const launch = await resolveServer("", "info", managed);
    assert.notEqual(launch.args[0], managed.modulePath);
    assert.equal(launch.args[0], await require("../../lib/build-server").bundledServerPath());
    assert.equal(launch.version, require("bash-language-server/package.json").version);
    assert.equal(
      (await resolveServer(process.execPath, "info", managed)).command,
      process.execPath,
    );
  });

  it("names the exact shellcheck asset for each platform", () => {
    // shellcheck ships a .tar.gz beside every .tar.xz, so nothing needs xz.
    assert.equal(
      shellcheckAsset({ platform: "linux", arch: "x64", version: "0.11.0" }),
      "shellcheck-v0.11.0.linux.x86_64.tar.gz",
    );
    assert.equal(
      shellcheckAsset({ platform: "darwin", arch: "arm64", version: "0.11.0" }),
      "shellcheck-v0.11.0.darwin.aarch64.tar.gz",
    );
    // One zip covers every Windows architecture.
    assert.equal(
      shellcheckAsset({ platform: "win32", arch: "x64", version: "0.11.0" }),
      "shellcheck-v0.11.0.zip",
    );
    assert.equal(shellcheckAsset({ platform: "aix", arch: "ppc64", version: "0.11.0" }), null);
  });

  it("names the exact shfmt asset for each platform", () => {
    assert.equal(
      shfmtAsset({ platform: "linux", arch: "x64", version: "3.13.1" }),
      "shfmt_v3.13.1_linux_amd64",
    );
    assert.equal(
      shfmtAsset({ platform: "win32", arch: "x64", version: "3.13.1" }),
      "shfmt_v3.13.1_windows_amd64.exe",
    );
    assert.equal(shfmtAsset({ platform: "aix", arch: "ppc64", version: "3.13.1" }), null);
  });

  it("reports no tools until something is installed", () => {
    assert.deepEqual(toolPaths(null), { shellcheck: null, shfmt: null });
    const tools = toolPaths({ directory: "/inst" });
    assert.ok(tools.shellcheck.includes("tools"));
    assert.ok(tools.shfmt.includes("tools"));
  });

  it("fetches and verifies both managed tools without inventing a server package", async () => {
    const calls = [];
    const storagePath = fs.mkdtempSync(require("path").join(require("os").tmpdir(), "bash-"));
    const releaseFor = (repo) => {
      const shellcheck = repo === "koalaman/shellcheck";
      const version = shellcheck ? "0.11.0" : "3.13.1";
      const name = shellcheck
        ? shellcheckAsset({ platform: process.platform, arch: process.arch, version })
        : shfmtAsset({ platform: process.platform, arch: process.arch, version });
      return {
        version,
        tag: `v${version}`,
        assets: [
          { name, url: `https://x/${shellcheck ? "shellcheck" : "shfmt"}`, digest: "sha256:abc" },
        ],
      };
    };
    const api = {
      setServerInstallationStatus: (status) => calls.push(["status", status]),
      latestGithubRelease: async (repo) => releaseFor(repo),
      githubReleaseByTag: async (repo, tag) => {
        calls.push(["release", repo, tag]);
        return releaseFor(repo);
      },
      downloadFile: async (url, destination, options = {}) => {
        calls.push(["download", url, options]);
        if (url.endsWith("/shellcheck")) {
          const nested = require("path").join(destination, "release");
          fs.mkdirSync(nested, { recursive: true });
          fs.writeFileSync(
            require("path").join(
              nested,
              process.platform === "win32" ? "shellcheck.exe" : "shellcheck",
            ),
            "x",
          );
        } else {
          fs.writeFileSync(destination, "x");
        }
        return destination;
      },
      makeFileExecutable: async () => {},
    };

    const version = await latestServerVersion(api);
    assert.equal(version, "0.11.0.3.13.1");
    assert.equal(
      toolchainVersion({ shellcheck: { version: "0.11.0" }, shfmt: { version: "3.13.1" } }),
      version,
    );
    const result = await installServer({ storagePath, version, api });

    assert.deepEqual(result, {
      version,
      tools: { shellcheck: "0.11.0", shfmt: "3.13.1" },
    });
    assert.ok(
      calls.some((call) => isDeepStrictEqual(call, ["release", "koalaman/shellcheck", "v0.11.0"])),
    );
    assert.ok(calls.some((call) => isDeepStrictEqual(call, ["release", "mvdan/sh", "v3.13.1"])));
    const downloads = calls.filter(([kind]) => kind === "download");
    assert.equal(downloads.length, 2);
    assert.equal(
      downloads.every(([, , options]) => options.digest === "sha256:abc"),
      true,
    );
    assert.equal(
      downloads.find(([, url]) => url.endsWith("/shellcheck"))[2].type,
      process.platform === "win32" ? "zip" : "gzip-tar",
    );
    fs.rmSync(storagePath, { recursive: true, force: true });
  });

  it("fails closed when a required tool asset or digest is missing", async () => {
    const storagePath = fs.mkdtempSync(require("path").join(require("os").tmpdir(), "bash-"));
    const release = (repo) => ({
      version: repo === "koalaman/shellcheck" ? "0.11.0" : "3.13.1",
      assets: [],
    });
    const api = {
      setServerInstallationStatus() {},
      latestGithubRelease: async (repo) => release(repo),
    };
    await assert.rejects(installServer({ storagePath, api }), { message: /release asset/ });

    const shellcheckName = shellcheckAsset({
      platform: process.platform,
      arch: process.arch,
      version: "0.11.0",
    });
    api.latestGithubRelease = async (repo) => ({
      version: repo === "koalaman/shellcheck" ? "0.11.0" : "3.13.1",
      assets: [{ name: shellcheckName, url: "https://x/tool" }],
    });
    await assert.rejects(installServer({ storagePath, api }), { message: /digest/ });
    fs.rmSync(storagePath, { recursive: true, force: true });
  });
});

describe("ide-bash adapter", () => {
  let adapter;
  let disposable;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-bash");
    ({ adapter, disposable } = registerAdapter());
    await adapter.resolveServer(serverContext({ rootPath: specDirectory, managedServer: null }));
  });

  afterEach(async () => {
    disposable.dispose();
    await lumine.packages.deactivatePackage("ide-bash");
  });

  it("registers with the language-server service", async () => {
    assert.equal(adapter.id, "ide-bash");
    assert.deepEqual(adapter.grammarScopes, ["source.shell"]);
    assert.deepEqual(adapter.settingsKeyPaths, ["ide-bash"]);
    assert.deepEqual(adapter.restartKeyPaths, ["ide-bash.serverPath", "ide-bash.bashIde.logLevel"]);
    assert.equal(adapter.bundledServer, true);
    assert.equal(adapter.managedServerDisplayName, "Bash Toolchain");
    const launch = await adapter.resolveServer(serverContext({ rootPath: specDirectory }));
    assert.equal(launch.cwd, specDirectory);
    assert.equal(launch.transport, "stdio");
  });

  it("answers the bashIde configuration section", () => {
    lumine.config.set("ide-bash.bashIde.backgroundAnalysisMaxFiles", 120);
    lumine.config.set("ide-bash.bashIde.includeAllWorkspaceSymbols", true);
    lumine.config.set("ide-bash.bashIde.shellcheckArguments", ["--severity=warning"]);

    const settings = adapter.getSettings().bashIde;
    assert.equal(settings.backgroundAnalysisMaxFiles, 120);
    assert.equal(settings.includeAllWorkspaceSymbols, true);
    assert.deepEqual(settings.shellcheckArguments, ["--severity=warning"]);
    assert.equal(settings.shellcheckExternalSources, true);
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });

  it("leaves external tools available for grammar-scoped feature overrides", () => {
    assert.equal(adapter.getSettings().bashIde.shellcheckPath, "shellcheck");
    assert.equal(adapter.getSettings().bashIde.shfmt.path, "shfmt");

    lumine.config.set("ide-bash.features.diagnostics", false);
    lumine.config.set("ide-bash.features.format", false);
    const settings = adapter.getSettings().bashIde;
    assert.equal(settings.enableSourceErrorDiagnostics, false);
    assert.equal(settings.shellcheckPath, "shellcheck");
    assert.equal(settings.shfmt.path, "shfmt");
  });

  it("prefers managed tools by default and preserves explicit paths or disablement", async () => {
    const managed = { directory: require("path").join(specDirectory, "managed"), version: "1.0.0" };
    const launch = await adapter.resolveServer(
      serverContext({ rootPath: specDirectory, managedServer: managed }),
    );
    let settings = adapter.getSettings({ launch }).bashIde;
    assert.equal(settings.shellcheckPath, toolPaths(managed).shellcheck);
    assert.equal(settings.shfmt.path, toolPaths(managed).shfmt);

    lumine.config.set("ide-bash.bashIde.shellcheckPath", "/custom/shellcheck");
    lumine.config.set("ide-bash.bashIde.shfmt.enabled", false);
    settings = adapter.getSettings({ launch }).bashIde;
    assert.equal(settings.shellcheckPath, "/custom/shellcheck");
    assert.equal(settings.shfmt.path, "");
  });

  it("keeps tool paths with their launch across concurrent resolutions and service edges", async () => {
    const managed = { directory: require("path").join(specDirectory, "managed") };
    const installed = await adapter.resolveServer(
      serverContext({ rootPath: specDirectory, managedServer: managed }),
    );
    const fallback = await adapter.resolveServer(
      serverContext({ rootPath: specDirectory, managedServer: null }),
    );
    const second = registerAdapter();
    try {
      assert.equal(
        adapter.getSettings({ launch: installed }).bashIde.shellcheckPath,
        toolPaths(managed).shellcheck,
      );
      assert.equal(adapter.getSettings({ launch: fallback }).bashIde.shellcheckPath, "shellcheck");
      assert.equal(
        second.adapter.getSettings({ launch: installed }).bashIde.shellcheckPath,
        "shellcheck",
      );
    } finally {
      second.disposable.dispose();
    }
  });

  it("transcribes shfmt settings", () => {
    lumine.config.set("ide-bash.bashIde.shfmt.languageDialect", "posix");
    lumine.config.set("ide-bash.bashIde.shfmt.caseIndent", true);
    lumine.config.set("ide-bash.bashIde.shfmt.simplifyCode", true);

    const { shfmt } = adapter.getSettings().bashIde;
    assert.equal(shfmt.languageDialect, "posix");
    assert.equal(shfmt.caseIndent, true);
    assert.equal(shfmt.simplifyCode, true);
  });

  it("offers switches for exactly the capabilities the server advertises", () => {
    const { configSchema } = require("../../package.json");
    assert.deepEqual(Object.keys(configSchema.features.properties), [
      "diagnostics",
      "autocomplete",
      "hover",
      "definition",
      "references",
      "symbols",
      "format",
      "rename",
      "codeActions",
    ]);
  });
});

describe("ide-bash feature contracts", () => {
  const features = [
    "diagnostics",
    "autocomplete",
    "hover",
    "definition",
    "references",
    "symbols",
    "format",
    "rename",
    "codeActions",
  ];
  const definitions = require("../../package.json").configSchema.features.properties;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-bash");
  });

  afterEach(async () => {
    for (const feature of features) lumine.config.unset(`ide-bash.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-bash");
  });

  for (const feature of features) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      assert.equal(definitions[feature].type, "boolean");
      assert.equal(definitions[feature].default, true);
      const keyPath = `ide-bash.features.${feature}`;
      assert.equal(lumine.config.get(keyPath), true);
      lumine.config.set(keyPath, false);
      assert.equal(lumine.config.get(keyPath), false);
    });
  }
});

describe("ide-bash shared server resolution", () => {
  describe("managed toolchain priority", () => {
    let adapter;
    let disposable;

    beforeEach(async () => {
      const current = await lumine.packages.activatePackage("ide-bash");
      disposable = current.mainModule.consumeIde({
        registerAdapter(registered) {
          adapter = registered;
          return { dispose() {} };
        },
      });
    });

    afterEach(async () => {
      lumine.config.unset("ide-bash.serverPath");
      disposable.dispose();
      await lumine.packages.deactivatePackage("ide-bash");
    });

    it("uses the configured server without reading an invalid managed toolchain", async () => {
      const getManagedServer = mock.fn(() => {
        throw new Error("The managed installation is corrupt.");
      });
      lumine.config.set("ide-bash.serverPath", process.execPath);
      const launch = await adapter.resolveServer(
        serverContext({ rootPath: specDirectory, getManagedServer }),
      );
      assert.equal(launch.command, process.execPath);
      assert.equal(getManagedServer.mock.callCount(), 0);
      assert.equal(adapter.getSettings({ launch }).bashIde.shellcheckPath, "shellcheck");
      assert.equal(adapter.getSettings({ launch }).bashIde.shfmt.path, "shfmt");
    });

    it("reports an invalid toolchain when launching the bundled server", async () => {
      const getManagedServer = mock.fn(() => {
        throw new Error("The managed installation is corrupt.");
      });
      await assert.rejects(
        adapter.resolveServer(serverContext({ rootPath: specDirectory, getManagedServer })),
        { message: "The managed installation is corrupt." },
      );
      assert.deepEqual(
        getManagedServer.mock.calls.map((call) => call.arguments),
        [[]],
      );
    });
  });

  it("preserves an unavailable selection as null", async () => {
    const { resolveServer: resolveWithContext } = require("../../lib/server");
    const resolver = { select: mock.fn(async () => null) };
    assert.equal(await resolveWithContext({ rootPath: specDirectory, resolver }, ""), null);
  });
});
