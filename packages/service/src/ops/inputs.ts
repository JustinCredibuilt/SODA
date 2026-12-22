import { z } from "zod";

/** Accepts true/false/1/0/yes/no strings (CLI flags, query strings) as well as booleans. */
export const bool = () =>
  z.preprocess((v) => {
    if (typeof v === "string") {
      const s = v.trim().toLowerCase();
      if (["true", "1", "yes", "y", "on", ""].includes(s)) return true;
      if (["false", "0", "no", "n", "off"].includes(s)) return false;
    }
    return v;
  }, z.boolean());

export const int = () => z.coerce.number().int();
export const siteKey = () => int().min(1).describe("Site key (from sites list)");
export const driveKey = () => int().min(1).describe("Library/drive key");
export const itemKey = () => int().min(1).describe("Item key (file or folder)");
export const principalKey = () => int().min(1).describe("Principal key (from people search)");
