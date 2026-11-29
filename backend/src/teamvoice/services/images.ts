/**
 * Free image generation: satori lays out a simple branded card as SVG (text converted to
 * paths using the bundled Inter font, so no system fonts are needed on Render), then sharp
 * rasterizes it to PNG. No paid image APIs.
 */
import * as fs from "fs";
import * as path from "path";
import { pool } from "../../lib/db";
import { now } from "../db";

type Node = { type: string; props: { style?: Record<string, unknown>; children?: Node[] | Node | string } };

let fonts: { name: string; data: Buffer; weight: 400 | 700; style: "normal" }[] | null = null;

function loadFonts() {
  if (!fonts) {
    const dir = path.join(path.dirname(require.resolve("@fontsource/inter/package.json")), "files");
    fonts = [
      { name: "Inter", data: fs.readFileSync(path.join(dir, "inter-latin-400-normal.woff")), weight: 400, style: "normal" },
      { name: "Inter", data: fs.readFileSync(path.join(dir, "inter-latin-700-normal.woff")), weight: 700, style: "normal" },
    ];
  }
  return fonts;
}

export const CARD_THEMES = {
  blush: { bg: "#FBE7EC", ink: "#3B1F2B", accent: "#E0567A" },
  lilac: { bg: "#ECE6FB", ink: "#251B3D", accent: "#7B5CE0" },
  matcha: { bg: "#E6F2E3", ink: "#1E2E1B", accent: "#4E9A44" },
  butter: { bg: "#FFF4D6", ink: "#3A2E10", accent: "#D99A1E" },
} as const;
export type CardTheme = keyof typeof CARD_THEMES;

export const TEMPLATES = {
  card: { width: 1200, height: 1200 },
  banner: { width: 1584, height: 396 },
} as const;
export type TemplateName = keyof typeof TEMPLATES;

function el(type: string, style: Record<string, unknown>, children?: Node[] | Node | string): Node {
  return { type, props: { style, children } };
}

function layout(template: TemplateName, title: string, subtitle: string, theme: CardTheme): Node {
  const t = CARD_THEMES[theme];
  const isBanner = template === "banner";
  return el(
    "div",
    {
      width: "100%",
      height: "100%",
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
      backgroundColor: t.bg,
      color: t.ink,
      padding: isBanner ? "48px 96px" : "96px",
      fontFamily: "Inter",
    },
    [
      el("div", { display: "flex", width: isBanner ? 24 : 72, height: isBanner ? 24 : 12, borderRadius: 12, backgroundColor: t.accent }),
      el("div", { display: "flex", flexDirection: "column", gap: isBanner ? 8 : 28 }, [
        el("div", { fontSize: isBanner ? 52 : 76, fontWeight: 700, lineHeight: 1.1, letterSpacing: "-0.02em" }, title),
        el("div", { fontSize: isBanner ? 26 : 36, fontWeight: 400, opacity: 0.8 }, subtitle),
      ]),
      el("div", { display: "flex", fontSize: isBanner ? 20 : 28, fontWeight: 700, color: t.accent }, "GoPitch"),
    ]
  );
}

export async function renderPng(template: TemplateName, title: string, subtitle: string, theme: CardTheme): Promise<Buffer> {
  const { width, height } = TEMPLATES[template];
  // Loaded on first use: the native sharp module is only needed when a card is rendered.
  const satori = (await import("satori")).default;
  const sharp = (await import("sharp")).default;
  // satori's element type expects React nodes; this plain object tree is the documented equivalent.
  const svg = await satori(layout(template, title.slice(0, 140), subtitle.slice(0, 120), theme) as unknown as Parameters<typeof satori>[0], {
    width,
    height,
    fonts: loadFonts(),
  });
  return sharp(Buffer.from(svg)).png().toBuffer();
}

export function themeFor(seed: string): CardTheme {
  const keys = Object.keys(CARD_THEMES) as CardTheme[];
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return keys[h % keys.length]!;
}

export async function createImageAsset(opts: { template: TemplateName; title: string; subtitle: string; theme: CardTheme; altText: string }): Promise<string> {
  const png = await renderPng(opts.template, opts.title, opts.subtitle, opts.theme);
  const { width, height } = TEMPLATES[opts.template];
  const row = (
    await pool.query("INSERT INTO tv_image_assets (template, png, width, height, alt_text, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [
      opts.template,
      png,
      width,
      height,
      opts.altText,
      now(),
    ])
  ).rows[0];
  return row.id;
}

export async function getImageAsset(id: string): Promise<{ png: Buffer; alt_text: string } | null> {
  const row = (await pool.query("SELECT png, alt_text FROM tv_image_assets WHERE id = $1", [id])).rows[0];
  if (!row) return null;
  return { png: Buffer.from(row.png), alt_text: row.alt_text };
}
