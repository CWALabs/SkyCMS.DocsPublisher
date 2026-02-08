#!/usr/bin/env node

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const docsRoot = path.resolve("Docs");
const maxHtmlBytes = 1_048_576;
const retryableStatusCodes = new Set([429, 502, 503, 504]);
const maxRetries = 3;
const retryDelayMs = 1000;

function getEnvConfig(env) {
  return {
    apiUrl: env.SKYCMS_API_URL,
    apiKey: env.SKYCMS_API_KEY,
    tenantHost: env.SKYCMS_TENANT_HOST || ""
  };
}

async function runImport(diffFile, config) {
  if (!diffFile) {
    throw new Error("Usage: import-docs.js <diff-file>");
  }

  if (!config.apiUrl || !config.apiKey) {
    throw new Error("SKYCMS_API_URL and SKYCMS_API_KEY are required.");
  }

  const mapPath = path.resolve(".skycms", "docs-import-map.json");
  const mapData = loadMap(mapPath);
  mapData.items = mapData.items || {};
  mapData.assets = mapData.assets || {};

  const diffLines = fs
    .readFileSync(diffFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const md = tryGetMarkdownParser();

  const summary = {
    created: 0,
    updated: 0,
    deleted: 0,
    renamed: 0,
    skipped: 0,
    failed: 0,
    assetsUploaded: 0
  };

  for (const line of diffLines) {
    const parsed = parseDiffLine(line);
    if (!parsed) {
      continue;
    }

    try {
      if (parsed.type === "delete") {
        const sourceKey = toSourceKey(parsed.path);
        await deleteItem(config, sourceKey);
        delete mapData.items[sourceKey];
        summary.deleted += 1;
        continue;
      }

      if (parsed.type === "rename") {
        const title = tryGetTitleFromFile(parsed.newPath);
        await renameItem(config, parsed.oldPath, parsed.newPath, title);
        const oldKey = toSourceKey(parsed.oldPath);
        const newKey = toSourceKey(parsed.newPath);
        if (mapData.items[oldKey]) {
          mapData.items[newKey] = mapData.items[oldKey];
          delete mapData.items[oldKey];
        }

        const renameMeta = tryGetMetadataFromFile(parsed.newPath, newKey);
        if (renameMeta) {
          mapData.items[newKey] = {
            hash: renameMeta.hash,
            lastSyncedUtc: new Date().toISOString(),
            urlPath: renameMeta.urlPath
          };
        }

        summary.renamed += 1;
        continue;
      }

      if (parsed.type === "asset") {
        const uploadResult = await ensureAssetUploaded(config, mapData, parsed.path);
        if (!uploadResult.ok) {
          summary.failed += 1;
          console.error(`[docs-import] asset upload failed: ${parsed.path}`);
          continue;
        }

        if (uploadResult.uploaded) {
          summary.assetsUploaded += 1;
        }
        continue;
      }

      if (parsed.type === "upsert") {
        const sourceKey = toSourceKey(parsed.path);
        const rawMarkdown = fs.readFileSync(parsed.path, "utf8");
        const parsedFrontMatter = parseFrontMatter(rawMarkdown);
        const hash = sha256(rawMarkdown);

        if (mapData.items[sourceKey]?.hash === hash) {
          const currentUrl = resolveUrlPath(sourceKey, getFrontMatterValue(parsedFrontMatter.data, "url_path", "urlpath", "url"));
          if (mapData.items[sourceKey]?.urlPath === currentUrl) {
            summary.skipped += 1;
            continue;
          }
        }

        const metadata = parsedFrontMatter.data;
        const markdown = parsedFrontMatter.content;
        const html = md.render(markdown);
        const urlPath = resolveUrlPath(sourceKey, getFrontMatterValue(metadata, "url_path", "urlpath", "url"));
        const title = deriveTitle(parsed.path, markdown, getFrontMatterValue(metadata, "title"));
        const introduction = normalizeString(getFrontMatterValue(metadata, "summary", "description"));
        const published = normalizePublished(getFrontMatterValue(metadata, "published"));
        const publishedAt = normalizeString(getFrontMatterValue(metadata, "published_at", "publishedat"));
        const bannerImage = normalizeString(getFrontMatterValue(metadata, "banner_image", "bannerimage", "banner"));
        const articleType = normalizeString(getFrontMatterValue(metadata, "article_type", "articletype")) || "General";

        const htmlBytes = Buffer.byteLength(html, "utf8");
        if (htmlBytes > maxHtmlBytes) {
          throw new Error(`HTML exceeds ${maxHtmlBytes} bytes for ${parsed.path}`);
        }

        const assetsResult = await uploadAssetsForDocument(config, mapData, parsed.path, html, summary);
        if (!assetsResult) {
          summary.failed += 1;
          continue;
        }

        const result = await upsertItem(config, sourceKey, {
          title,
          urlPath,
          html,
          templateKey: "docs-page",
          published,
          articleType,
          introduction,
          bannerImage,
          assetBasePath: "/pub/docs",
          rewriteLinks: true,
          ...(publishedAt ? { publishedAt } : {}),
          source: {
            path: parsed.path.replace(/\\/g, "/"),
            hash: hash
          }
        });

        if (result.status === "created") {
          summary.created += 1;
        } else if (result.status === "updated") {
          summary.updated += 1;
        }

        mapData.items[sourceKey] = {
          hash,
          lastSyncedUtc: new Date().toISOString(),
          urlPath
        };
      }
    } catch (error) {
      summary.failed += 1;
      console.error(`[docs-import] ${parsed.path ?? parsed.oldPath ?? "unknown"}:`, error.message ?? error);
    }
  }

  saveMap(mapPath, mapData);
  console.log(
    `[docs-import] created=${summary.created} updated=${summary.updated} deleted=${summary.deleted} renamed=${summary.renamed} ` +
    `skipped=${summary.skipped} failed=${summary.failed} assets=${summary.assetsUploaded}`
  );

  return summary;
}

function parseDiffLine(line) {
  const parts = line.split("\t");
  if (parts.length < 2) {
    return null;
  }

  const status = parts[0];
  const pathToCheck = parts[1] || "";

  if (!isDocsPath(pathToCheck) && !(status.startsWith("R") && isDocsPath(parts[2] || ""))) {
    return null;
  }

  if (status.startsWith("R") && parts.length >= 3) {
    if (!isMarkdownFile(parts[1]) && !isMarkdownFile(parts[2])) {
      return null;
    }

    return { type: "rename", oldPath: parts[1], newPath: parts[2] };
  }

  if (status === "D") {
    if (!isMarkdownFile(parts[1])) {
      return null;
    }

    return { type: "delete", path: parts[1] };
  }

  if (status === "A" || status === "M") {
    if (isMarkdownFile(parts[1])) {
      return { type: "upsert", path: parts[1] };
    }

    if (isDocsPath(parts[1])) {
      return { type: "asset", path: parts[1] };
    }
  }

  return null;
}

function toSourceKey(filePath) {
  const normalized = filePath.replace(/\\/g, "/");
  const rel = normalized.toLowerCase().startsWith("docs/") ? normalized.slice(5) : normalized;
  return `docs/${rel}`.toLowerCase();
}

function toUrlPath(sourceKey) {
  let urlPath = sourceKey.replace(/^docs\//, "docs/");
  urlPath = urlPath.replace(/\/index\.md$/i, "");
  urlPath = urlPath.replace(/\/index\.markdown$/i, "");
  urlPath = urlPath.replace(/\.md$/i, "");
  urlPath = urlPath.replace(/\.markdown$/i, "");
  return urlPath;
}

function sha256(content) {
  return `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`;
}

function deriveTitle(filePath, markdown, frontMatterTitle) {
  if (frontMatterTitle) {
    return frontMatterTitle;
  }

  const baseName = path.basename(filePath, path.extname(filePath));
  const match = markdown.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : baseName;
}

function tryGetTitleFromFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return deriveTitle(filePath, "");
    }

    const rawMarkdown = fs.readFileSync(filePath, "utf8");
    const parsedFrontMatter = parseFrontMatter(rawMarkdown);
    return deriveTitle(filePath, parsedFrontMatter.content, parsedFrontMatter.data.title);
  } catch (error) {
    return deriveTitle(filePath, "");
  }
}

function tryGetMetadataFromFile(filePath, sourceKey) {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }

    const rawMarkdown = fs.readFileSync(filePath, "utf8");
    const parsedFrontMatter = parseFrontMatter(rawMarkdown);
    const urlPath = resolveUrlPath(sourceKey, getFrontMatterValue(parsedFrontMatter.data, "url_path", "urlpath", "url"));

    return {
      hash: sha256(rawMarkdown),
      urlPath
    };
  } catch (error) {
    return null;
  }
}

function tryGetMarkdownParser() {
  try {
    const MarkdownIt = require("markdown-it");
    return new MarkdownIt();
  } catch (error) {
    console.error("markdown-it is required. Install with: npm install -g markdown-it");
    throw error;
  }
}

function loadMap(filePath) {
  if (!fs.existsSync(filePath)) {
    return { items: {}, assets: {} };
  }

  const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
  data.items = data.items || {};
  data.assets = data.assets || {};
  return data;
}

function saveMap(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

async function upsertItem(config, sourceKey, payload) {
  const response = await fetchWithRetry(`${config.apiUrl}/_api/import/docs/items/${encodeURIComponent(sourceKey)}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
      "x-origin-hostname": config.tenantHost || ""
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Upsert failed: ${response.status} ${text}`);
  }

  return response.json();
}

async function deleteItem(config, sourceKey) {
  const response = await fetchWithRetry(`${config.apiUrl}/_api/import/docs/items/${encodeURIComponent(sourceKey)}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "x-origin-hostname": config.tenantHost || ""
    }
  });

  if (!response.ok && response.status !== 404) {
    const text = await response.text();
    throw new Error(`Delete failed: ${response.status} ${text}`);
  }
}

async function renameItem(config, oldPath, newPath, toTitle) {
  const response = await fetchWithRetry(`${config.apiUrl}/_api/import/docs/rename`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
      "x-origin-hostname": config.tenantHost || ""
    },
    body: JSON.stringify({
      fromPath: toSourceKey(oldPath),
      toPath: toSourceKey(newPath),
      toTitle: toTitle || deriveTitle(newPath, "")
    })
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Rename failed: ${response.status} ${text}`);
  }
}

async function uploadAssetsForDocument(config, mapData, markdownPath, html, summary) {
  const links = findLocalAssetLinks(html);
  if (links.length === 0) {
    return true;
  }

  const uploaded = new Set();
  for (const link of links) {
    const assetPath = resolveAssetPath(markdownPath, link);
    if (!assetPath) {
      continue;
    }

    if (uploaded.has(assetPath)) {
      continue;
    }

    uploaded.add(assetPath);
    const result = await ensureAssetUploaded(config, mapData, assetPath);
    if (!result.ok) {
      console.error(`[docs-import] asset upload failed: ${assetPath}`);
      return false;
    }

    if (result.uploaded) {
      summary.assetsUploaded += 1;
    }
  }

  return true;
}

async function uploadAssetFromPath(config, filePath, mapData) {
  const localMap = mapData || { assets: {} };
  const result = await ensureAssetUploaded(config, localMap, filePath);
  return result.ok && (result.uploaded || result.skipped);
}

async function ensureAssetUploaded(config, mapData, filePath) {
  const meta = getAssetMetadata(filePath);
  if (!meta) {
    return { ok: false, uploaded: false, skipped: false };
  }

  const existing = mapData.assets[meta.key];
  if (existing && existing.hash === meta.hash) {
    return { ok: true, uploaded: false, skipped: true };
  }

  const uploaded = await uploadAsset(config, meta.absolutePath, meta.relativePath);
  if (!uploaded) {
    return { ok: false, uploaded: false, skipped: false };
  }

  mapData.assets[meta.key] = {
    hash: meta.hash,
    lastSyncedUtc: new Date().toISOString()
  };

  return { ok: true, uploaded: true, skipped: false };
}

function getAssetMetadata(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }

  const absolutePath = path.resolve(filePath);
  const relativePath = path.relative(docsRoot, absolutePath).replace(/\\/g, "/");

  if (!relativePath || relativePath.startsWith("..")) {
    return null;
  }

  const key = `docs/${relativePath}`;
  const buffer = fs.readFileSync(absolutePath);

  return {
    key,
    hash: sha256(buffer),
    absolutePath,
    relativePath
  };
}

async function uploadAsset(config, absolutePath, relativePath) {
  const fileBuffer = fs.readFileSync(absolutePath);
  const formData = new FormData();
  const fileName = path.basename(absolutePath);
  const blob = new Blob([fileBuffer]);

  formData.append("file", blob, fileName);
  formData.append("relativePath", relativePath);

  const response = await fetchWithRetry(`${config.apiUrl}/_api/import/docs/assets`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "x-origin-hostname": config.tenantHost || ""
    },
    body: formData
  });

  if (!response.ok) {
    const text = await response.text();
    console.error(`[docs-import] asset upload failed: ${response.status} ${text}`);
    return false;
  }

  return true;
}

async function fetchWithRetry(url, options) {
  let attempt = 0;

  while (true) {
    const response = await fetch(url, options);
    if (!retryableStatusCodes.has(response.status) || attempt >= maxRetries) {
      return response;
    }

    const delay = retryDelayMs * Math.pow(2, attempt);
    await new Promise((resolve) => setTimeout(resolve, delay));
    attempt += 1;
  }
}

function parseFrontMatter(markdown) {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { data: {}, content: markdown };
  }

  const endIndex = normalized.indexOf("\n---", 4);
  if (endIndex === -1) {
    return { data: {}, content: markdown };
  }

  const frontMatterBlock = normalized.slice(4, endIndex).trim();
  const content = normalized.slice(endIndex + 4).replace(/^\n+/, "");
  const data = parseFrontMatterBlock(frontMatterBlock);
  return { data, content };
}

function parseFrontMatterBlock(block) {
  const data = {};
  const lines = block.split("\n");
  let currentListKey = null;

  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }

    const listMatch = line.match(/^\s*-\s*(.+)$/);
    if (listMatch && currentListKey) {
      data[currentListKey].push(listMatch[1].trim());
      continue;
    }

    const match = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) {
      currentListKey = null;
      continue;
    }

    const key = match[1].toLowerCase();
    const value = match[2].trim();

    if (!value) {
      data[key] = [];
      currentListKey = key;
      continue;
    }

    currentListKey = null;
    data[key] = parseFrontMatterValue(value);
  }

  return data;
}

function parseFrontMatterValue(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }

  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }

  return trimmed;
}

function normalizeString(value) {
  if (!value) {
    return undefined;
  }

  return String(value).trim();
}

function getFrontMatterValue(data, ...keys) {
  if (!data) {
    return undefined;
  }

  for (const key of keys) {
    const normalized = String(key).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(data, normalized)) {
      return data[normalized];
    }
  }

  return undefined;
}

function normalizePublished(value) {
  if (value === undefined || value === null) {
    return true;
  }

  if (typeof value === "boolean") {
    return value;
  }

  return String(value).toLowerCase() === "true";
}

function resolveUrlPath(sourceKey, override) {
  if (override) {
    const normalized = String(override).trim();
    if (normalized) {
      return normalized.replace(/^\//, "");
    }
  }

  return toUrlPath(sourceKey);
}

function isDocsPath(filePath) {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  return normalized.startsWith("docs/");
}

function isMarkdownFile(filePath) {
  const normalized = filePath.toLowerCase();
  return normalized.endsWith(".md") || normalized.endsWith(".markdown");
}

function findLocalAssetLinks(html) {
  const links = [];
  const regex = /(src|href)=["']([^"']+)["']/gi;
  let match;

  while ((match = regex.exec(html)) !== null) {
    const value = match[2];
    if (!value) {
      continue;
    }

    if (isExternalOrAbsolute(value)) {
      continue;
    }

    if (isMarkdownLink(value)) {
      continue;
    }

    links.push(value);
  }

  return links;
}

function resolveAssetPath(markdownPath, assetLink) {
  const cleaned = stripQueryAndHash(assetLink);
  if (!cleaned) {
    return null;
  }

  const normalized = cleaned.replace(/\\/g, "/");
  if (normalized.startsWith("/")) {
    return null;
  }

  const baseDir = path.dirname(markdownPath);
  return path.resolve(baseDir, normalized);
}

function stripQueryAndHash(value) {
  return value.split("#")[0].split("?")[0].trim();
}

function isExternalOrAbsolute(value) {
  const trimmed = value.trim().toLowerCase();
  return (
    trimmed.startsWith("#") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("tel:") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("data:")
  );
}

function isMarkdownLink(value) {
  const normalized = value.split("#")[0].split("?")[0].toLowerCase();
  return normalized.endsWith(".md") || normalized.endsWith(".markdown");
}

async function main() {
  const diffFile = process.argv[2];
  const config = getEnvConfig(process.env);
  await runImport(diffFile, config);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  getEnvConfig,
  runImport,
  parseDiffLine,
  toSourceKey,
  toUrlPath,
  sha256,
  deriveTitle,
  tryGetTitleFromFile,
  tryGetMetadataFromFile,
  parseFrontMatter,
  parseFrontMatterBlock,
  parseFrontMatterValue,
  normalizeString,
  getFrontMatterValue,
  normalizePublished,
  resolveUrlPath,
  isDocsPath,
  isMarkdownFile,
  findLocalAssetLinks,
  resolveAssetPath,
  stripQueryAndHash,
  isExternalOrAbsolute,
  isMarkdownLink,
  fetchWithRetry,
  getAssetMetadata,
  ensureAssetUploaded,
  uploadAssetFromPath,
  uploadAsset,
  uploadAssetsForDocument
};
