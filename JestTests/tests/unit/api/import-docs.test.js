const fs = require("fs");
const os = require("os");
const path = require("path");

jest.mock("markdown-it", () => {
  return function MarkdownIt() {
    return {
      render: (input) => `<p>${input}</p>`
    };
  };
}, { virtual: true });

const scriptPath = path.resolve(__dirname, "../../../..", ".skycms", "scripts", "import-docs.js");
const importer = require(scriptPath);

class FakeFormData {
  constructor() {
    this.items = [];
  }

  append(key, value, fileName) {
    this.items.push({ key, value, fileName });
  }
}

class FakeBlob {
  constructor(parts) {
    this.parts = parts;
  }
}

describe("import-docs helpers", () => {
  test("parseFrontMatter parses YAML block", () => {
    const markdown = [
      "---",
      "title: \"My Doc\"",
      "summary: Summary line",
      "tags:",
      "  - one",
      "  - two",
      "published: false",
      "url_path: docs/custom",
      "---",
      "# Heading",
      "Body"
    ].join("\n");

    const result = importer.parseFrontMatter(markdown);

    expect(result.data.title).toBe("My Doc");
    expect(result.data.summary).toBe("Summary line");
    expect(result.data.tags).toEqual(["one", "two"]);
    expect(result.data.published).toBe("false");
    expect(result.data.url_path).toBe("docs/custom");
    expect(result.content).toContain("# Heading");
  });

  test("parseFrontMatter returns original content when no block", () => {
    const markdown = "# Title\nBody";
    const result = importer.parseFrontMatter(markdown);

    expect(result.data).toEqual({});
    expect(result.content).toBe(markdown);
  });

  test("parseFrontMatterValue handles arrays", () => {
    const value = importer.parseFrontMatterValue("[one, two]");
    expect(value).toEqual(["one", "two"]);
  });

  test("normalizePublished defaults to true", () => {
    expect(importer.normalizePublished()).toBe(true);
    expect(importer.normalizePublished("true")).toBe(true);
    expect(importer.normalizePublished("false")).toBe(false);
  });

  test("resolveUrlPath honors override", () => {
    expect(importer.resolveUrlPath("docs/guide/index.md", "docs/custom")).toBe("docs/custom");
    expect(importer.resolveUrlPath("docs/guide/index.md")).toBe("docs/guide");
  });

  test("parseDiffLine routes docs entries", () => {
    expect(importer.parseDiffLine("M\tDocs/Guide/index.md").type).toBe("upsert");
    expect(importer.parseDiffLine("A\tDocs/Guide/logo.png").type).toBe("asset");
    expect(importer.parseDiffLine("D\tDocs/Old.md").type).toBe("delete");
    expect(importer.parseDiffLine("R100\tDocs/Old.md\tDocs/New.md").type).toBe("rename");
    expect(importer.parseDiffLine("M\tREADME.md")).toBeNull();
  });

  test("findLocalAssetLinks excludes external and markdown", () => {
    const html = [
      "<a href=\"https://example.com\">Link</a>",
      "<a href=\"/absolute/path\">Abs</a>",
      "<a href=\"doc.md\">Doc</a>",
      "<a href=\"#anchor\">Anchor</a>",
      "<img src=\"img/logo.png\" />"
    ].join("");

    const links = importer.findLocalAssetLinks(html);
    expect(links).toEqual(["img/logo.png"]);
  });

  test("resolveAssetPath resolves relative paths", () => {
    const resolved = importer.resolveAssetPath("Docs/Guide/index.md", "../img/logo.png");
    expect(resolved.replace(/\\/g, "/")).toContain("Docs/img/logo.png");
  });

  test("fetchWithRetry retries transient statuses", async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ status: 200 });

    global.fetch = fetchMock;

    const response = await importer.fetchWithRetry("https://example.com", {});

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("import-docs operations", () => {
  let originalCwd;
  let tempDir;
  let fetchMock;

  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "skycms-docs-"));
    process.chdir(tempDir);

    fs.mkdirSync(path.join(tempDir, "Docs", "Guide", "img"), { recursive: true });
    fs.mkdirSync(path.join(tempDir, ".skycms"), { recursive: true });

    fs.writeFileSync(path.join(tempDir, "Docs", "Guide", "index.md"), "# Guide\n![Logo](img/logo.png)");
    fs.writeFileSync(path.join(tempDir, "Docs", "Guide", "img", "logo.png"), "data");
    fs.writeFileSync(path.join(tempDir, ".skycms", "docs-import-map.json"), JSON.stringify({ items: {}, assets: {} }));
    fs.writeFileSync(path.join(tempDir, "diff.txt"), [
      "M\tDocs/Guide/index.md",
      "A\tDocs/Guide/img/logo.png"
    ].join("\n"));

    fetchMock = jest.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => "", json: async () => ({ status: "created" }) })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => "", json: async () => ({}) });

    global.fetch = fetchMock;
    global.FormData = FakeFormData;
    global.Blob = FakeBlob;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
    jest.resetAllMocks();
  });

  test("runImport processes upsert and asset flows", async () => {
    const config = { apiUrl: "https://api.test", apiKey: "key", tenantHost: "" };
    const summary = await importer.runImport(path.join(tempDir, "diff.txt"), config);

    expect(summary.created).toBe(1);
    expect(summary.assetsUploaded).toBe(1);
    expect(fetchMock).toHaveBeenCalled();
  });

  test("uploadAsset sends form data with headers", async () => {
    const config = { apiUrl: "https://api.test", apiKey: "key", tenantHost: "tenant" };

    const filePath = path.join(tempDir, "Docs", "Guide", "img", "logo.png");
    const result = await importer.uploadAsset(config, filePath, "Guide/img/logo.png");

    expect(result).toBe(true);
    const fetchArgs = fetchMock.mock.calls[0];
    expect(fetchArgs[0]).toContain("/_api/import/docs/assets");
    expect(fetchArgs[1].headers.Authorization).toBe("Bearer key");
    expect(fetchArgs[1].headers["x-origin-hostname"]).toBe("tenant");
  });
});
