import { REPO_URL } from "./contact";

// What search engines and link previews read. Every URL here is absolute,
// because a crawler or a chat app reads it without the page around it, and is
// the release's own domain whatever `VITE_BASE_PATH` says.

/** The site's origin, with no trailing slash. */
export const SITE_URL = "https://kip.hafa.cc";

/** The name every page shares with link previews. */
export const SITE_NAME = "kip";

/** What the landing page and the structured data say kip is. */
export const SITE_DESCRIPTION =
  "kip lets you list a spare room or your whole place, mark the dates it's free, and let friends stay for nothing.";

/** The preview image, 1200 by 630, in `static/`. */
export const OG_IMAGE = {
  url: `${SITE_URL}/og.png`,
  width: 1200,
  height: 630,
  alt: "kip: spare rooms and empty flats, shared between friends, for free",
} as const;

/** The pages a search engine may list, as paths from the root. */
export const PUBLIC_PATHS = [
  "/",
  "/about/",
  "/help/",
  "/support/",
  "/privacy/",
  "/terms/",
] as const;

/** A path a page with a preview may have: a public one, or a share link's. */
export type PagePath = (typeof PUBLIC_PATHS)[number] | "/portal/";

/** A path's absolute address. */
export function pageUrl(path: PagePath): string {
  return `${SITE_URL}${path}`;
}

/** The structured data the landing page carries. */
export const SITE_JSON_LD = {
  "@context": "https://schema.org",
  "@type": "WebApplication",
  name: SITE_NAME,
  url: `${SITE_URL}/`,
  description: SITE_DESCRIPTION,
  applicationCategory: "TravelApplication",
  operatingSystem: "Any",
  browserRequirements: "Requires JavaScript",
  isAccessibleForFree: true,
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  sameAs: [REPO_URL],
  license: `${REPO_URL}/blob/main/LICENSE`,
} as const;
