import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const contentRoot = path.join(projectRoot, "content", "docs");
const outputFile = path.join(projectRoot, "lib", "docs.generated.ts");
const blogContentRoot = path.join(projectRoot, "content", "blog");
const blogOutputFile = path.join(projectRoot, "lib", "blog.generated.ts");
const standardsContentRoot = path.resolve(projectRoot, "..", "docs", "standards");
const standardsOutputFile = path.join(projectRoot, "lib", "standards.generated.ts");
const whitepaperContentRoot = path.join(projectRoot, "content", "whitepaper");
const whitepaperOutputFile = path.join(projectRoot, "lib", "whitepaper.generated.ts");

function parseFrontMatter(source, filename) {
  const match = source.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) throw new Error(`${filename}: missing front matter`);
  const metadata = Object.fromEntries(
    match[1].split("\n").filter(Boolean).map((line) => {
      const separator = line.indexOf(":");
      if (separator < 0) throw new Error(`${filename}: invalid front matter line: ${line}`);
      return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
    }),
  );
  return { metadata, body: match[2].trim() };
}

function publicationDate(value, filename, field) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? "")) {
    throw new Error(`${filename}: ${field} must use YYYY-MM-DD`);
  }
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`${filename}: ${field} is not a calendar date`);
  }
  return value;
}

function parseDocument(source, locale, filename) {
  const { metadata, body } = parseFrontMatter(source, filename);
  const slug = filename.replace(/\.md$/, "");
  const required = ["title", "description", "section", "order", "status"];
  for (const field of required) if (!metadata[field]) throw new Error(`${filename}: missing ${field}`);
  return {
    locale,
    slug,
    title: metadata.title,
    description: metadata.description,
    section: metadata.section,
    order: Number(metadata.order),
    status: metadata.status,
    updated: publicationDate(metadata.updated, filename, "updated"),
    body,
  };
}

function parseBlogPost(source, locale, filename) {
  const { metadata, body } = parseFrontMatter(source, filename);
  const slug = filename.replace(/\.md$/, "");
  const required = ["title", "description", "published", "author", "category"];
  for (const field of required) if (!metadata[field]) throw new Error(`${filename}: missing ${field}`);
  return {
    locale,
    slug,
    title: metadata.title,
    description: metadata.description,
    published: publicationDate(metadata.published, filename, "published"),
    author: metadata.author,
    category: metadata.category,
    body,
  };
}

function parseWhitepaper(source, locale, filename) {
  const { metadata, body } = parseFrontMatter(source, filename);
  const slug = filename.replace(/\.md$/, "");
  const required = [
    "title",
    "subtitle",
    "description",
    "edition",
    "published",
    "author",
    "volume",
    "order",
    "label",
    "audience",
    "pdf",
    "pdfFilename",
    "pages",
  ];
  for (const field of required) if (!metadata[field]) throw new Error(`${filename}: missing ${field}`);
  const order = Number(metadata.order);
  const pages = Number(metadata.pages);
  if (!Number.isFinite(order) || !Number.isFinite(pages)) {
    throw new Error(`${filename}: order and pages must be numbers`);
  }
  return {
    locale,
    slug,
    title: metadata.title,
    subtitle: metadata.subtitle,
    description: metadata.description,
    edition: metadata.edition,
    published: publicationDate(metadata.published, filename, "published"),
    author: metadata.author,
    volume: metadata.volume,
    order,
    label: metadata.label,
    audience: metadata.audience,
    pdf: metadata.pdf,
    pdfFilename: metadata.pdfFilename,
    pages,
    body,
  };
}

function extractStandardSummary(body, fallback) {
  const cleaned = body
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .find((block) => (
      block.length > 0
      && !block.startsWith(">")
      && !block.startsWith("#")
      && !block.startsWith("```")
      && !block.startsWith("|")
      && !block.startsWith("- ")
      && !block.startsWith("1. ")
    ));
  if (!cleaned) return fallback;
  const plain = cleaned
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > 180 ? `${plain.slice(0, 177).trimEnd()}…` : plain;
}

function extractStandardUpdated(source, filename) {
  // A dated specification is a source record. Neither git checkout nor an
  // unpacked source archive owns its publication date.
  const updated = source.match(/^>\s*(?:\*\*)?(?:Last updated|最后更新)[：:](?:\*\*)?\s*(\S+)/im);
  const dated = source.match(/^>\s*(?:\*\*)?(?:Date|日期)[：:](?:\*\*)?\s*(\S+)/im);
  return publicationDate(updated?.[1] ?? dated?.[1], filename, "standard date");
}

function parseStandard(source, locale, filename) {
  const titleMatch = source.match(/^#\s+(.+)$/m);
  if (!titleMatch) throw new Error(`${filename}: missing level-one title`);
  const slug = filename.replace(/\.md$/, "");
  const title = titleMatch[1].trim();
  const body = source.replace(/^#\s+.+\n+/, "").trim();
  const sourcePath = locale === "zh"
    ? `docs/standards/zh-CN/${filename}`
    : `docs/standards/${filename}`;
  const fallbackDesc = locale === "zh"
    ? `${title}：Morphz 开放规范草案。`
    : `${title}: a Morphz Open Standards draft.`;
  const description = extractStandardSummary(body, fallbackDesc);
  const updated = extractStandardUpdated(source, filename);
  return { locale, slug, title, description, updated, sourcePath, body };
}

const documents = [];
for (const locale of ["zh", "en"]) {
  const directory = path.join(contentRoot, locale);
  for (const filename of (await readdir(directory)).filter((name) => name.endsWith(".md")).sort()) {
    const filePath = path.join(directory, filename);
    documents.push(parseDocument(await readFile(filePath, "utf8"), locale, filename));
  }
}

await mkdir(path.dirname(outputFile), { recursive: true });
await writeFile(outputFile, `// Generated by scripts/generate-docs.mjs. Do not edit.\nexport const generatedDocs = ${JSON.stringify(documents, null, 2)} as const;\n`);

const blogPosts = [];
for (const locale of ["zh", "en"]) {
  const directory = path.join(blogContentRoot, locale);
  for (const filename of (await readdir(directory)).filter((name) => name.endsWith(".md")).sort()) {
    blogPosts.push(parseBlogPost(await readFile(path.join(directory, filename), "utf8"), locale, filename));
  }
}

await writeFile(blogOutputFile, `// Generated by scripts/generate-docs.mjs. Do not edit.\nexport const generatedBlogs = ${JSON.stringify(blogPosts, null, 2)} as const;\n`);

const standardDocuments = [];
for (const [locale, directory] of [["en", standardsContentRoot], ["zh", path.join(standardsContentRoot, "zh-CN")]]) {
  for (const filename of (await readdir(directory)).filter((name) => name.endsWith(".md") && name !== "README.md" && name !== "IPR_STATUS.md").sort()) {
    const filePath = path.join(directory, filename);
    standardDocuments.push(parseStandard(await readFile(filePath, "utf8"), locale, filename));
  }
}

await writeFile(standardsOutputFile, `// Generated by scripts/generate-docs.mjs. Do not edit.\nexport const generatedStandards = ${JSON.stringify(standardDocuments, null, 2)} as const;\n`);

const whitepapers = [];
for (const locale of ["zh", "en"]) {
  const directory = path.join(whitepaperContentRoot, locale);
  for (const filename of (await readdir(directory)).filter((name) => name.endsWith(".md")).sort()) {
    whitepapers.push(parseWhitepaper(await readFile(path.join(directory, filename), "utf8"), locale, filename));
  }
}

await writeFile(whitepaperOutputFile, `// Generated by scripts/generate-docs.mjs. Do not edit.\nexport const generatedWhitepapers = ${JSON.stringify(whitepapers, null, 2)} as const;\n`);
console.log(`Generated ${documents.length} documentation pages, ${blogPosts.length} blog pages, ${standardDocuments.length} standards pages, and ${whitepapers.length} whitepapers.`);
