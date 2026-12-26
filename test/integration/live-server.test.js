const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const main = require("../../lib/main");
const { LiveLspClient, fileUri, positionParams } = require("../../spec/helpers/live-lsp-client");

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

const nodeExecutable = (directory, name, body) => {
  const script = path.join(directory, `${name}.js`);
  fs.writeFileSync(script, `#!/usr/bin/env node\n${body}`);
  if (process.platform !== "win32") {
    fs.chmodSync(script, 0o755);
    return script;
  }
  const wrapper = path.join(directory, `${name}.cmd`);
  fs.writeFileSync(wrapper, `@"${process.execPath}" "${script}" %*\r\n`);
  return wrapper;
};

describe("ide-bash bundled server", () => {
  let adapter, client, disposable, rootPath;

  beforeEach(
    async () => {
      await lumine.packages.activatePackage("ide-bash");
      ({ adapter, disposable } = registerAdapter());
      rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-bash-live-"));
      client = new LiveLspClient(adapter, rootPath);
    },
    { timeout: 20000 },
  );

  afterEach(
    async () => {
      await client.stop();
      disposable.dispose();
      fs.rmSync(rootPath, { recursive: true, force: true });
      await lumine.packages.deactivatePackage("ide-bash");
    },
    { timeout: 20000 },
  );

  it(
    "exercises every advertised feature, external tools, and the document lifecycle",
    { timeout: 20000 },
    async () => {
      // Node cannot spawn .cmd files with shell:false on Windows. The adapter and
      // server still run there; deterministic external-tool executables are used
      // on the Linux integration runner, where the complete feature contract is
      // enforced. Windows exercises the same requests with the optional tools off.
      const canRunFixtureTools = process.platform !== "win32";
      const shellcheck = nodeExecutable(
        rootPath,
        "shellcheck",
        `let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  const comments = input.includes("echo $greeting")
    ? [{
        file: "-", line: 5, endLine: 5, column: 8, endColumn: 17,
        level: "warning", code: 2086, message: "Double quote to prevent globbing.",
        fix: { replacements: [{
          precedence: 0, line: 5, endLine: 5, column: 8, endColumn: 17,
          insertionPoint: "afterEnd", replacement: '"$greeting"'
        }] }
      }]
    : [];
  process.stdout.write(JSON.stringify({ comments }));
});
`,
      );
      const shfmt = nodeExecutable(
        rootPath,
        "shfmt",
        `let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => process.stdout.write(input.replace("  echo $greeting", "    echo $greeting")));
`,
      );
      lumine.config.set("ide-bash.bashIde.shellcheckEnabled", canRunFixtureTools);
      lumine.config.set("ide-bash.bashIde.shfmt.enabled", canRunFixtureTools);
      lumine.config.set("ide-bash.bashIde.shellcheckPath", canRunFixtureTools ? shellcheck : "");
      lumine.config.set("ide-bash.bashIde.shfmt.path", canRunFixtureTools ? shfmt : "");
      lumine.config.set("ide-bash.bashIde.includeAllWorkspaceSymbols", true);

      const filePath = path.join(rootPath, "fixture.sh");
      const source = [
        "#!/usr/bin/env bash",
        "# Greeting shown to users",
        'greeting="hello"',
        "show_message() {",
        "  echo $greeting",
        "}",
        "show_message",
        "echo $greeting",
        "gr",
        "",
      ].join("\n");
      fs.writeFileSync(filePath, source);
      const uri = fileUri(filePath);
      const { capabilities } = await client.start();
      client.open(uri, "shellscript", source);

      assert.notEqual(capabilities.completionProvider, undefined);
      assert.equal(capabilities.hoverProvider, true);
      assert.equal(capabilities.definitionProvider, true);
      assert.equal(capabilities.referencesProvider, true);
      assert.equal(capabilities.documentHighlightProvider, true);
      assert.equal(capabilities.documentSymbolProvider, true);
      assert.equal(capabilities.workspaceSymbolProvider, true);
      assert.equal(capabilities.documentFormattingProvider, true);
      assert.equal(capabilities.renameProvider.prepareProvider, true);
      assert.deepEqual(capabilities.codeActionProvider.codeActionKinds, ["quickfix"]);

      const published = await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .find(({ params }) => (canRunFixtureTools ? params.diagnostics.length > 0 : true)),
        "initial diagnostics",
      );
      const diagnostic = published.params.diagnostics[0];
      if (canRunFixtureTools) {
        assert.equal(diagnostic.code, "SC2086");
        assert.ok(diagnostic.codeDescription.href.includes("SC2086"));
      } else {
        assert.deepEqual(published.params.diagnostics, []);
      }

      const completion = await client.request("textDocument/completion", positionParams(uri, 8, 2));
      const greetingCompletion = completion.find(({ label }) => label === "greeting");
      assert.notEqual(greetingCompletion, undefined);
      const resolved = await client.request("completionItem/resolve", greetingCompletion);
      assert.equal(resolved.label, "greeting");

      const hover = await client.request("textDocument/hover", positionParams(uri, 4, 10));
      assert.ok(hover.contents.value.includes("Greeting shown to users"));

      const definition = await client.request(
        "textDocument/definition",
        positionParams(uri, 4, 10),
      );
      assert.equal(definition[0].range.start.line, 2);

      const references = await client.request("textDocument/references", {
        ...positionParams(uri, 4, 10),
        context: { includeDeclaration: true },
      });
      assert.equal(references.length, 3);

      const highlights = await client.request(
        "textDocument/documentHighlight",
        positionParams(uri, 4, 10),
      );
      assert.equal(highlights.length, 3);

      const symbols = await client.request("textDocument/documentSymbol", {
        textDocument: { uri },
      });
      assert.deepEqual(
        symbols.map(({ name }) => name),
        ["greeting", "show_message"],
      );

      const workspaceSymbols = await client.request("workspace/symbol", {
        query: "show",
      });
      assert.equal(workspaceSymbols[0].name, "show_message");

      const edits = await client.request("textDocument/formatting", {
        textDocument: { uri },
        options: { tabSize: 2, insertSpaces: true },
      });
      if (canRunFixtureTools) assert.ok(edits[0].newText.includes("    echo $greeting"));
      else assert.equal(edits, null);

      const prepared = await client.request(
        "textDocument/prepareRename",
        positionParams(uri, 4, 10),
      );
      assert.equal(prepared.start.character, 8);
      const rename = await client.request("textDocument/rename", {
        ...positionParams(uri, 4, 10),
        newName: "salutation",
      });
      assert.deepEqual(
        rename.changes[uri].map(({ newText }) => newText),
        ["salutation", "salutation", "salutation"],
      );

      const actions = await client.request("textDocument/codeAction", {
        textDocument: { uri },
        range: diagnostic?.range || {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 0 },
        },
        context: { diagnostics: diagnostic ? [diagnostic] : [] },
      });
      if (canRunFixtureTools) {
        assert.equal(actions[0].title, "Apply fix for SC2086");
        assert.equal(actions[0].edit.changes[uri][0].newText, '"$greeting"');
      } else {
        assert.deepEqual(actions, []);
      }

      const beforeChange = client.messages("textDocument/publishDiagnostics").length;
      const fixed = source.replaceAll("echo $greeting", 'echo "$greeting"');
      client.change(uri, fixed);
      await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .slice(beforeChange)
            .find(({ params }) => params.version === 2 && params.diagnostics.length === 0),
        "cleared diagnostics after didChange",
      );

      const beforeClose = client.messages("textDocument/publishDiagnostics").length;
      client.closeDocument(uri);
      await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .slice(beforeClose)
            .find(({ params }) => params.diagnostics.length === 0),
        "cleared diagnostics after didClose",
      );
    },
  );
});
