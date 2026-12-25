import { readFileSync } from "node:fs";
export class Notice extends Error {}
// A write without a receipt. It may have succeeded and is never repeated.
export class Unsure extends Notice {}
// BB loads these same files as skills. The server bundle lives in dist/.
// The bot's name and character come from the settings of its owner.
export function readSkill(name: string, values: Record<string, string> = {}) {
  const root = new URL(
    import.meta.url.endsWith(".ts") ? "./" : "../",
    import.meta.url,
  );
  const md = readFileSync(
    new URL("skills/" + name + "/SKILL.md", root),
    "utf8",
  );
  const body = md
    .match(/^---\n[\s\S]+?\n---\n\n# [^\n]+\n\n([\s\S]+)$/u)?.[1]
    ?.trim();
  if (!body) throw new Error("Missing Telegram skill: " + name);
  return body.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? "").trim();
}
