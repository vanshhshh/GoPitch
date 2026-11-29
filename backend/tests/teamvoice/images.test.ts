import { describe, expect, it, vi } from "vitest";
import { renderPng, themeFor } from "../../src/teamvoice/services/images";

vi.setConfig({ testTimeout: 60_000 });

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("image cards (satori + sharp, no paid APIs)", () => {
  it("renders a square post card and a LinkedIn-sized banner as PNG", async () => {
    const card = await renderPng("card", "Rated out of 10 cats: follow-up timing", "Demo Chaotic", themeFor("member-1"));
    expect(card.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(card.readUInt32BE(16)).toBe(1200);
    expect(card.readUInt32BE(20)).toBe(1200);

    const banner = await renderPng("banner", "Deadpan notes on fundraising", "Growth Associate at GoPitch", "lilac");
    expect(banner.readUInt32BE(16)).toBe(1584);
    expect(banner.readUInt32BE(20)).toBe(396);
  });
});
