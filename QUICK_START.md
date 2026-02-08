# Quick Start

## 1) Add content
- Put Markdown files under `Docs/`
- Use `index.md` for folder landing pages
- Put assets beside their pages (example: `Docs/Getting-Started/img/logo.png`)

## 2) Configure secrets
Set these GitHub repository secrets:
- `SKYCMS_API_URL` (example: `https://editor.example.com`)
- `SKYCMS_API_KEY`
- `SKYCMS_TENANT_HOST` (optional; required for multi-tenant)

Example GitHub secrets setup (text guide):
1) Open your repo in GitHub
2) Go to Settings -> Secrets and variables -> Actions
3) Add each secret listed above

## 3) Push and publish
The workflow runs on every push that touches `Docs/**` or `.skycms/**`.

## Front matter support
You can add front matter to any Markdown file:
```yaml
---
title: Getting Started
summary: Short intro
published: true
url_path: docs/getting-started
banner_image: /pub/docs/getting-started/hero.png
article_type: General
published_at: 2026-02-08T00:00:00Z
---
```

Front matter cheat sheet:
- `title`: Page title
- `summary`: Intro text
- `published`: true/false
- `published_at`: ISO 8601 timestamp
- `url_path`: Custom path under `docs/`
- `banner_image`: Banner image URL
- `article_type`: Article type (default: `General`)

## Notes
- Relative links are rewritten to SkyCMS URLs
- Assets are uploaded under `/pub/docs`
- Hashes are stored in `.skycms/docs-import-map.json`

## Troubleshooting
- `401 Unauthorized`: check API key values
- `403 Forbidden`: verify service account roles
- `413 Payload Too Large`: split large pages
- `429 Too Many Requests`: increase rate limits or reduce commit frequency

## Running tests
If you edit the importer script, run:
```
cd JestTests
npm install
npm test
```
