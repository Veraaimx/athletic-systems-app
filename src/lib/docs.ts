import fs from "fs";
import path from "path";

// 04-athlete-profile.md is deliberately NOT loaded. It is a snapshot of one
// athlete's profile written by hand on 2026-07-10, and it was being injected
// into the system prompt of every call as part of the "constitution" — while
// the live profile (athlete_profile.data, edited in /profile) travels in the
// user message. The engine was reading two profiles that disagreed: the stale
// one still said yoga only Monday/Wednesday, running 1-2 times with no fixed
// days, and recomposition as a pillar, months after the athlete changed all
// three. A frozen copy framed as methodology outweighs live data framed as
// input. The live profile is the only profile; the file stays in docs/ as the
// reference for what a profile should cover.
const DOC_FILES = [
  "01-athletic-systems-manifesto.md",
  "02-athletic-systems-engine.md",
  "03-coach-behavior.md",
  "05-programming-engine.md",
];

// Docs are vendored into src/docs (synced from athletic-systems/docs via
// `npm run sync-docs`) so they ship with the deployed bundle on Vercel,
// instead of being read from outside the app/ project root.
const DOCS_DIR = path.join(process.cwd(), "src", "docs");

export function getDocsContext(): string {
  const sections = DOC_FILES.map((file) => {
    const fullPath = path.join(DOCS_DIR, file);
    const content = fs.readFileSync(fullPath, "utf-8");
    return `--- ${file} ---\n${content}`;
  });

  return sections.join("\n\n");
}
