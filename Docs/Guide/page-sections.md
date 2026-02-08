---
title: Page Sections
summary: How to structure content for the best results in SkyCMS.
published: true
url_path: docs/page-sections
---

# Page Sections

This page is an example of Markdown formatted for optimal publishing with SkyCMS.

## Title
- Use a single H1 (`#`) at the top of each page.
- The importer uses the H1 as a fallback title if front matter `title` is missing.

## Summary
- Add a short `summary` in front matter for the introduction text.
- Keep it to 1-2 sentences.

## Sections
Use clear headings in order:

### Section heading
Write short paragraphs and keep lists concise.

- Use bullet lists for steps
- Keep code blocks small

## Images and Assets
Use relative links so the importer can upload and rewrite:

![Sample Asset](img/sample-asset.txt)

## Links
- Link to other pages with relative `.md` paths:
  - `./page-sections.md`
  - `../Getting-Started/index.md`

## Example Callout
> Tip: Keep page HTML under 1 MB after conversion.
