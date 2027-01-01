/**
 * Static site generator for intentset.org. Every page is a Markset document
 * rendered by the Markset reference implementation and wrapped in a shell that
 * carries the header, the navigation, the section's rail and the footer.
 *
 * Five kinds of page: the content pages, written in site/content/*.md; the
 * normative documents, rendered from spec/ so the site cannot drift from the
 * specification; the worked example, rendered from examples/scheduling/ one
 * record per page; the agent guide, rendered from the generator `intentset
 * init` writes it with; and the conformance page, generated from tests/.
 *
 * Beside the pages: /guide.md and /llms.txt for agents, every schema under
 * /spec/ at the URL its $id names, sitemap.xml, robots.txt and a 404 page.
 *
 * Output: dist/ with relative links, so it works at any base path as well as on
 * the custom domain. Nothing rendered from a document carries a script; the one
 * script on a page is the shell's, and it only remembers the reader's color
 * scheme (SCHEME_SCRIPT).
 *
 *   pnpm run site
 */
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import type { Heading, Link, Nodes, Root } from "mdast";
import { agentGuide, USAGE } from "@intentset/cli";
import { type Diagnostic, parseDocument } from "@markset-lang/parser";
import { addHeadingIds, bodyAttributes, defaultStylesheetPath, renderHtml } from "@markset-lang/render-html";
import { type ChangelogEntry, parseChangelog } from "../scripts/changelog.ts";
import { ATLAS_ROOT, shopAtlas } from "./example-atlas.ts";
import { EXAMPLE_REQUEST, type ExamplePublication, publishExample } from "./example-publication.ts";
import { type PublishedKnowledge, publishedKnowledge } from "./knowledge.ts";
import { type ExampleRecord, loadRecords, readYaml, splitFrontmatter } from "./records.ts";

const root = resolve(import.meta.dirname, "..");

/** Repository and site URLs come from package.json so they cannot drift from the remote. */
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
  repository: { url: string };
  homepage: string;
  version: string;
};
export const REPO = pkg.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
export const CANONICAL = new URL(pkg.homepage).href;
/** The host the site is served from, for the CNAME file Pages reads. */
export const SITE_HOST = new URL(pkg.homepage).host;
/** The release the pages name, read from package.json as {{version}} so no page can name a stale one. */
export const VERSION = pkg.version;
/** Pages serves 404.html for any address it has nothing at; see shell() for why its links start at the root. */
export const NOT_FOUND = "404.html";

/**
 * The chat's address: the backend's `POST /ask` on its branch (amplify/backend.ts, SLICE-ASK). While it is null, the
 * site is built without the chat. Set in the change that launched the chat, with the privacy page. Since 2026-10-14 the
 * address is prod's: the API of the Amplify app intentset-chat (d2c2z3nz9gou1a) in Coral Reef's prod account
 * (amplify/environments.json), branch main.
 */
export const ASK_URL: string | null = "https://0ue3mcr2pe.execute-api.us-east-2.amazonaws.com/v1/ask";

/**
 * What a build may change from the defaults: the chat's address, so a test can build the site against a stub, and
 * the repository whose own model the published knowledge comes from, so a test can build it from a fixture.
 */
export interface BuildOptions {
  askUrl?: string | null;
  modelRoot?: string;
}

/** What siteInputs may read from elsewhere: the root of the model published knowledge is released from. */
export interface InputOptions {
  modelRoot?: string;
}
/**
 * A page's address: its output path without the trailing `index.html`, which a static host serves for a directory.
 * Every link the site writes uses it, so no address on the site ends in `index.html` (decided 2026-10-15).
 */
export function pageAddress(path: string): string {
  return path.replace(/(^|\/)index\.html$/, "$1");
}

/** Where a page lives once published: the address canonical, og:url and the sitemap give for it. */
export function canonicalUrl(path: string): string {
  return new URL(pageAddress(path), CANONICAL).href;
}

/**
 * The social card: what a link to the site previews as in a chat client, a feed
 * or a search result. `site/social-card.ts` draws it at this size from these
 * words; the build copies the committed file, so no deploy needs a browser.
 */
export const CARD = { width: 1200, height: 630, file: "social-card.png" };

/** The card's absolute address: whatever reads og:image has no page to resolve a relative one against. */
export function cardUrl(): string {
  return new URL(CARD.file, CANONICAL).href;
}

/** The two confirmed destinations outside this site. */
export const EXTERNAL = {
  markset: "https://markset.org/",
  coralReef: "https://coralreefventures.com/",
};

/**
 * The sibling site, linked from the footer (decided 2026-10-05), as markset.org
 * links this one. Intentset's records are Markset documents.
 */
export const SIBLING = { name: "Markset", url: EXTERNAL.markset };

export const SITE_NAME = "Intentset";

/**
 * The introduction, the deck "Introducing Intentset", published on the site itself in Markset (decided 2026-10-26)
 * rather than linked on claude.ai, so it is a content page like any other and nothing on it comes from another
 * origin. A slide is a card carrying `.slide` and its speaker notes are a folded NOTE callout beneath it, the pattern
 * of Markset's own deck example; everything that makes it a deck is its theme, site/deck.css, which this page alone
 * loads, and site/deck.js, which adds Present: one slide at a time, filling the screen.
 */
export const INTRODUCTION = {
  page: "introducing/index.html",
  stylesheet: "css/deck.css",
  script: "js/deck.js",
  pictures: "img/deck",
};

/**
 * The site's one example (2026-11-26, the user's decision): an invented online shop's accounts, whose password reset
 * rule Home, How it works and the deck tell, and the one `intentset init --example` writes (2026-11-26). The
 * conformance suite keeps Lantern, under examples/scheduling/, as its baseline, which no page shows.
 */
export const EXAMPLE_DIR = "examples/shop";

/** The page that opens every record of the example, and its rail label. */
export const EXAMPLE_TITLE = "The shop's model, record by record";

/**
 * The bar: three sections, by what a reader came to do (2026-11-26, the user's decisions, replacing the five of
 * 2026-10-05). How it works and Get started come first, because a newcomer asks what Intentset is and then how to
 * set it up; Reference holds the tools and the specifications, which Tools and Reference held apart until then.
 * Examples left the bar the same day: it held one example, now told on How it works and drawn by the review pages
 * under Reference. The roadmap left the bar and the site that day, and the slide deck left Start (2026-10-27)
 * for the footer's row. Home is the wordmark. Every page kept its URL; a page that left the site redirects
 * (REDIRECTS).
 */
export const NAV: Array<[string, string]> = [
  ["How it works", "how-it-works/index.html"],
  ["Get started", "start/index.html"],
  ["Reference", "tools/index.html"],
];

/** An entry in a rail: a page, as label and output path, or a group of entries under a label that is not a link. */
export type RailItem = [string, string] | { label: string; items: RailItem[] };
export interface Rail {
  title: string;
  items: RailItem[];
}

/** A rail's pages in the order it lists them, its groups opened. */
export function railLinks(rail: Rail): Array<[string, string]> {
  const flat = (items: RailItem[]): Array<[string, string]> =>
    items.flatMap((item) => (Array.isArray(item) ? [item] : flat(item.items)));
  return flat(rail.items);
}

/** The Changelog page, built from CHANGELOG.md, and the Atom feed of releases beside it (2026-11-27, #166). */
export const CHANGELOG_PAGE = "changelog/index.html";
export const CHANGELOG_FEED = "changelog.xml";

/**
 * The rails: the pages that belong to each bar item, listed beside every page
 * in that section. The bar cannot hold everything, and a page reached only from
 * a sentence is one most readers never find, so the rest are here. A test
 * requires every page to be in the bar, a rail or the footer's row.
 *
 * How it works (2026-11-26) is the explanation, then every record of the example
 * it follows, the shop, open on one page.
 *
 * Get started (2026-11-26) is one path: set up Intentset, add it to your CI, then
 * the two pages for once one capability works, each label the page's h1. The
 * setup page was "Try it on your code" until the user's decision of 2026-11-26:
 * it holds the real setup, and CI has a page of its own so the rail says where
 * it is.
 *
 * Reference (2026-11-26) holds the tools, with the review pages `intentset
 * serve` draws, shown on the shop's records, then the specifications,
 * conformance, the glossary and the changelog.
 */
export const RAILS: Rail[] = [
  {
    title: "How it works",
    items: [
      ["How it works", "how-it-works/index.html"],
      [EXAMPLE_TITLE, "example/index.html"],
    ],
  },
  {
    title: "Get started",
    items: [
      ["Set up Intentset", "start/index.html"],
      ["Add Intentset to your CI", "start/ci/index.html"],
      {
        label: "Once one capability works",
        items: [
          ["Model the whole product with many agents", "adopt/index.html"],
          ["Make agents' work safe to accept", "verify/index.html"],
        ],
      },
    ],
  },
  {
    title: "Reference",
    items: [
      {
        label: "Tools",
        items: [
          ["All tools", "tools/index.html"],
          ["The intentset command", "tools/cli/index.html"],
          ["What your agents read", "guide/index.html"],
          ["See your model in a browser", "tools/serve/index.html"],
        ],
      },
      {
        label: "Specifications",
        items: [
          ["All specifications", "specifications/index.html"],
          ["Core", "specifications/core/index.html"],
          ["Traceable VSA", "specifications/vsa/index.html"],
          ["Profile contract", "specifications/profile-contract/index.html"],
          ["TypeScript + Amplify Gen 2", "specifications/profile-typescript-amplify-gen2/index.html"],
          ["TypeScript + Next.js", "specifications/profile-typescript-nextjs/index.html"],
          ["Python", "specifications/profile-python/index.html"],
          ["Publication profile", "specifications/publication/index.html"],
          ["Export contract", "specifications/export/index.html"],
          ["List contract", "specifications/list/index.html"],
        ],
      },
      ["Conformance", "conformance/index.html"],
      ["Glossary", "glossary/index.html"],
      ["Changelog", CHANGELOG_PAGE],
    ],
  },
];

/** The published knowledge's index, in the Reference rail once publication releases a record. */
export const KNOWLEDGE_INDEX: [string, string] = ["Published knowledge", "knowledge/index.html"];

/** The rails of a build: RAILS, with the published knowledge's index in Reference when there is any. */
export function siteRails(knowledge: readonly PublishedKnowledge[]): typeof RAILS {
  if (knowledge.length === 0) return RAILS;
  return RAILS.map((rail) =>
    rail.title === "Reference" ? { ...rail, items: [...rail.items, KNOWLEDGE_INDEX] } : rail,
  );
}

/**
 * The rail a page sits in: the one listing it, or, for any other page of the example's review pages (a record's page),
 * or of published knowledge, Reference.
 */
export function railFor(path: string, rails: typeof RAILS = RAILS): Rail | undefined {
  return (
    rails.find((rail) => railLinks(rail).some(([, href]) => href === path)) ??
    (path.startsWith("knowledge/") ? rails.find((rail) => rail.title === "Reference") : undefined)
  );
}

/** The footer's row: the bar again, the slide deck (2026-11-26) and About, which are in no rail. */
export const FOOTER_LINKS: Array<[string, string]> = [
  ...NAV,
  ["Slides", INTRODUCTION.page],
  ["About", "about/index.html"],
];

/**
 * Pages that left the site (2026-11-26, the user's decision), each answered at its old address by a page that sends
 * the reader on, so a link from elsewhere still lands: the adoption log and the roadmap moved to the repository's
 * docs/, what reads a model is docs/consumers.md, the Markset page is markset.org, and Lantern's record pages are
 * its files. None is in the sitemap.
 */
export const REDIRECTS: Array<[string, string]> = [
  ["pilot/index.html", `${REPO}/blob/main/docs/adoption/log.md`],
  ["roadmap/index.html", `${REPO}/blob/main/docs/roadmap.md`],
  ["tools/readers/index.html", `${REPO}/blob/main/docs/consumers.md`],
  // The Markset page (until 2026-11-26): a visitor learning Intentset needs only that records are Markdown, which the
  // glossary says; the format itself is Markset's own site.
  ["markset/index.html", EXTERNAL.markset],
  // The shop's record pages and the Atlas's review pages, until the Atlas was published as `intentset serve` writes it
  // (2026-11-26): each now lives in the Atlas under example/atlas/, at the name the Atlas gives it.
  ["example/ADR-RESET-LINK-LIFETIME/index.html", `${CANONICAL}example/atlas/records/ADR-RESET-LINK-LIFETIME.html`],
  ["example/BEH-RESET-PASSWORD/index.html", `${CANONICAL}example/atlas/records/BEH-RESET-PASSWORD.html`],
  ["example/BEH-SIGN-IN/index.html", `${CANONICAL}example/atlas/records/BEH-SIGN-IN.html`],
  ["example/CAP-ACCOUNTS/index.html", `${CANONICAL}example/atlas/records/CAP-ACCOUNTS.html`],
  ["example/INT-SELF-SERVE/index.html", `${CANONICAL}example/atlas/records/INT-SELF-SERVE.html`],
  ["example/KB-RESET-PASSWORD/index.html", `${CANONICAL}example/atlas/records/KB-RESET-PASSWORD.html`],
  ["example/MEAS-ACCESS-TICKETS/index.html", `${CANONICAL}example/atlas/records/MEAS-ACCESS-TICKETS.html`],
  ["example/OUT-FEWER-LOCKOUTS/index.html", `${CANONICAL}example/atlas/records/OUT-FEWER-LOCKOUTS.html`],
  ["example/PRD-SHOP/index.html", `${CANONICAL}example/atlas/records/PRD-SHOP.html`],
  ["example/RULE-RESET-LINK-EXPIRY/index.html", `${CANONICAL}example/atlas/records/RULE-RESET-LINK-EXPIRY.html`],
  ["example/RULE-RESET-LINK-ONCE/index.html", `${CANONICAL}example/atlas/records/RULE-RESET-LINK-ONCE.html`],
  ["example/RULE-SIGN-IN-LOCKOUT/index.html", `${CANONICAL}example/atlas/records/RULE-SIGN-IN-LOCKOUT.html`],
  ["example/SCN-RESET-EXPIRED/index.html", `${CANONICAL}example/atlas/records/SCN-RESET-EXPIRED.html`],
  ["example/SLICE-ACCOUNT-RESET/index.html", `${CANONICAL}example/atlas/records/SLICE-ACCOUNT-RESET.html`],
  ["example/SLICE-ACCOUNT-SIGN-IN/index.html", `${CANONICAL}example/atlas/records/SLICE-ACCOUNT-SIGN-IN.html`],
  ["example/TEST-RESET-LINK-EXPIRY/index.html", `${CANONICAL}example/atlas/records/TEST-RESET-LINK-EXPIRY.html`],
  ["example/TEST-SIGN-IN-LOCKOUT/index.html", `${CANONICAL}example/atlas/records/TEST-SIGN-IN-LOCKOUT.html`],
  ["example/atlas/map/index.html", `${CANONICAL}example/atlas/map.html`],
  ["example/atlas/records/index.html", `${CANONICAL}example/atlas/records.html`],
  ["example/atlas/ownership/index.html", `${CANONICAL}example/atlas/ownership.html`],
  ["example/atlas/verification/index.html", `${CANONICAL}example/atlas/verification.html`],
  ["example/atlas/publication/index.html", `${CANONICAL}example/atlas/publication.html`],
  ["example/atlas/diagnostics/index.html", `${CANONICAL}example/atlas/diagnostics.html`],
  // Lantern's record pages, until the site's example became the shop (2026-11-26): each record is still in the
  // repository, where `intentset init --example` and the conformance suite read it.
  ["example/ADR-ASMT-SEAM/index.html", `${REPO}/blob/main/examples/scheduling/ADR-ASMT-SEAM.md`],
  ["example/BEH-ASMT-SCHEDULE/index.html", `${REPO}/blob/main/examples/scheduling/BEH-ASMT-SCHEDULE.md`],
  ["example/CAP-ASMT-ASSIGN/index.html", `${REPO}/blob/main/examples/scheduling/CAP-ASMT-ASSIGN.md`],
  ["example/CONTRACT-ASMT-SCHEDULE/index.html", `${REPO}/blob/main/examples/scheduling/CONTRACT-ASMT-SCHEDULE.md`],
  ["example/INT-PREPARE/index.html", `${REPO}/blob/main/examples/scheduling/INT-PREPARE.md`],
  ["example/KB-ASMT-SCHEDULE/index.html", `${REPO}/blob/main/examples/scheduling/KB-ASMT-SCHEDULE.md`],
  ["example/MEAS-PREPARE-ADOPTION/index.html", `${REPO}/blob/main/examples/scheduling/MEAS-PREPARE-ADOPTION.md`],
  ["example/MEAS-PREPARE-MINUTES/index.html", `${REPO}/blob/main/examples/scheduling/MEAS-PREPARE-MINUTES.md`],
  ["example/OUT-PREPARE/index.html", `${REPO}/blob/main/examples/scheduling/OUT-PREPARE.md`],
  ["example/PRD-LANTERN/index.html", `${REPO}/blob/main/examples/scheduling/PRD-LANTERN.md`],
  ["example/RULE-ASMT-AUTH/index.html", `${REPO}/blob/main/examples/scheduling/RULE-ASMT-AUTH.md`],
  ["example/RULE-ASMT-FUTURE/index.html", `${REPO}/blob/main/examples/scheduling/RULE-ASMT-FUTURE.md`],
  ["example/SCN-ASMT-SCHEDULE/index.html", `${REPO}/blob/main/examples/scheduling/SCN-ASMT-SCHEDULE.md`],
  ["example/SLICE-ASMT-SCHEDULE/index.html", `${REPO}/blob/main/examples/scheduling/SLICE-ASMT-SCHEDULE.md`],
  ["example/TEST-ASMT-SCHEDULE/index.html", `${REPO}/blob/main/examples/scheduling/TEST-ASMT-SCHEDULE.md`],
];

/** A page that sends its reader to `to`: a meta refresh, with the link for anything that does not follow one. */
export function redirectPage(to: string): string {
  const href = esc(to);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Moved</title>
<meta name="robots" content="noindex">
<link rel="canonical" href="${href}">
<meta http-equiv="refresh" content="0; url=${href}">
</head>
<body>
<p>This page has moved to <a href="${href}">${href}</a>.</p>
</body>
</html>
`;
}

/**
 * Pages that exist only with the chat: the privacy page, which describes what the chat keeps (approved 2026-10-09).
 * Built, and linked from the footer's row, only when the site is built with the chat's address; the chat's corpus
 * always carries them, since only the chat reads it.
 */
export const CHAT_PAGES: Array<[string, string]> = [["privacy/index.html", "privacy.md"]];

/**
 * The footer's one line, the family's (decided 2026-10-06, the same on
 * markset.org): the name, what it is in one sentence (the approved tagline),
 * the source, the company and the sibling site.
 */
export const FOOTER = {
  statement: "Every promise your product makes, beside the code that keeps it.",
  repository: "Source on GitHub",
  company: "A Coral Reef Ventures project",
};

/** What the social card says: Home's headline, without a period (a test holds the two together). */
export const CARD_STATEMENT = "Every promise your product makes, beside the code that keeps it";

/** The card's words, for a reader who gets its alternative text instead of the picture. */
export const CARD_ALT = `${SITE_NAME}: ${CARD_STATEMENT}`;

/** The normative documents, each rendered from its single source under /specifications/. */
export const SPECS: Array<{ slug: string; file: string }> = [
  { slug: "core", file: "core-0.4.md" },
  { slug: "vsa", file: "vsa-0.4.md" },
  { slug: "profile-contract", file: "profile-contract.md" },
  { slug: "profile-typescript-amplify-gen2", file: "profile-typescript-amplify-gen2-0.4.md" },
  { slug: "profile-typescript-nextjs", file: "profile-typescript-nextjs-0.4.md" },
  { slug: "profile-python", file: "profile-python-0.4.md" },
  { slug: "publication", file: "publication.md" },
  { slug: "export", file: "export.md" },
  { slug: "list", file: "list.md" },
];

/**
 * What a specification says about itself, in its frontmatter (Core §1's change
 * policy): its title, its ID, its status, the date its text last changed and
 * the reference release that implements that revision. The page's banner and
 * the specifications index's cards are rendered from it, so neither can drift
 * from the document.
 */
export interface SpecMeta {
  title: string;
  id: string;
  status: string;
  revision: string;
  implementation: string;
}

export const SPEC_META_KEYS = ["title", "id", "status", "revision", "implementation"] as const;

/** Read a specification's frontmatter. Throws when a key is missing or is not text, so a build cannot ship a blank banner. */
export function readSpecMeta(source: string, file: string): SpecMeta {
  const { yaml } = splitFrontmatter(source);
  const meta = readYaml(yaml);
  for (const key of SPEC_META_KEYS) {
    if (typeof meta[key] !== "string" || meta[key] === "") throw new Error(`${file}: frontmatter has no ${key}`);
  }
  return meta as unknown as SpecMeta;
}

/** The content pages: output path and source file under site/content/. */
export const CONTENT_PAGES: Array<[string, string]> = [
  ["index.html", "index.md"],
  ["how-it-works/index.html", "how-it-works.md"],
  [INTRODUCTION.page, "introducing.md"],
  ["start/index.html", "start.md"],
  ["start/ci/index.html", "ci.md"],
  ["adopt/index.html", "adopt.md"],
  ["verify/index.html", "verify.md"],
  ["tools/index.html", "tools.md"],
  ["tools/cli/index.html", "cli.md"],
  ["tools/serve/index.html", "serve.md"],
  ["specifications/index.html", "specifications.md"],
  ["glossary/index.html", "glossary.md"],
  ["about/index.html", "about.md"],
  [NOT_FOUND, "404.md"],
];

/**
 * The agent guide as the site serves it: what `intentset init` writes to
 * .intentset/agents.md, from the same generator, with a placeholder where a
 * repository's scope goes. A static copy cannot know a repository's scope,
 * which is why init generates the real one.
 */
export const GUIDE_SCOPE = "<the scope in .intentset/config.yaml>";
export function siteGuide(): string {
  return agentGuide([GUIDE_SCOPE]);
}

export interface Page {
  /** Output path relative to dist/, e.g. "start/index.html". */
  path: string;
  title: string;
  description: string;
  /** Rendered <main> content. */
  body: string;
  bodyAttributes: string;
  /**
   * Stylesheets and scripts this page alone loads, from the site's root: the Atlas's map has both (ADR 0015), and so
   * does the introduction, its deck theme and Present.
   */
  styles?: string[];
  scripts?: string[];
  /**
   * A page no rail lists, shown in the rail under the entry that lists it elsewhere: a record's page sits under
   * Records, marked as where the reader is, with the record named beneath it as the page.
   */
  railPlace?: { under: string; label: string };
  /**
   * Where a page is generated from, when it is not the site's own writing: a normative document rendered from spec/,
   * the conformance page generated from tests/, or the Changelog rendered from CHANGELOG.md, which names the products that
   * adopted each release. The naming rule in CLAUDE.md exempts these by how they are made
   * (decision of 2026-11-25), and site/test/family.test.ts reads this field rather than a list of addresses.
   */
  generatedFrom?: "spec" | "tests";
}

/**
 * Build into outDir. The tree is written to a staging directory unique to this
 * build and renamed into place, so a reader (or the watch server) never sees a
 * half-written site and a failed build leaves the previous one intact.
 */
export async function build(outDir: string = join(root, "dist"), options: BuildOptions = {}): Promise<string[]> {
  const tag = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const staging = `${outDir}.staging-${tag}`;
  const previous = `${outDir}.previous-${tag}`;
  try {
    const written = await writeSite(staging, options.askUrl === undefined ? ASK_URL : options.askUrl, {
      modelRoot: options.modelRoot,
    });
    const hadPrevious = await rename(outDir, previous).then(
      () => true,
      () => false, // absent on a first build
    );
    try {
      await rename(staging, outDir);
    } catch (error) {
      if (hadPrevious) await rename(previous, outDir);
      throw error;
    }
    return written;
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(previous, { recursive: true, force: true });
  }
}

/**
 * What the pages are made from: each specification's frontmatter and rendered
 * page, the example's records, the knowledge records publication
 * releases from this repository's own model (site/knowledge.ts), and the tokens
 * the content pages substitute. The site and the chat's corpus (site/corpus.ts)
 * both read it, so the chat answers from exactly what the site publishes.
 */
export async function siteInputs(options: InputOptions = {}): Promise<{
  metas: SpecMeta[];
  specs: Page[];
  records: ExampleRecord[];
  knowledge: PublishedKnowledge[];
  tokens: Record<string, string>;
}> {
  const metas = await Promise.all(
    SPECS.map(async (spec) => {
      const file = join("spec", spec.file);
      return readSpecMeta(await readFile(join(root, file), "utf8"), file);
    }),
  );
  const specs = await Promise.all(SPECS.map((spec, i) => specPage(spec, metas[i])));
  const records = await loadRecords(join(root, EXAMPLE_DIR));
  const knowledge = await publishedKnowledge(options.modelRoot ?? root);
  // The specifications index's cards: each document's title, from its frontmatter. `spec.core.title` and so on. The
  // cards carry no status, ID or revision (2026-11-26, the user's decision): each document's page says those.
  const specTokens: Record<string, string> = {};
  for (const [i, spec] of SPECS.entries()) specTokens[`spec.${spec.slug}.title`] = cardTitle(metas[i]);
  const tokens = {
    ...specTokens,
    repo: REPO,
    markset: EXTERNAL.markset,
    coral: EXTERNAL.coralReef,
    version: VERSION,
    // The command's own help, so the CLI page cannot drift from it.
    usage: USAGE,
    // The Markset page's CTA points into the Core specification's section on
    // Markset profiles. The anchor is read from the rendered document rather
    // than written by hand, so renumbering the section cannot break the link.
    coreMarksetSection: sectionAnchor(specs[0], /markset/i),
  };
  return { metas, specs, records, knowledge, tokens };
}

/** A content page's source with its tokens substituted. Throws on a token left over. */
export async function contentSource(file: string, tokens: Record<string, string>): Promise<string> {
  const source = join(root, "site", "content", file);
  let text = await readFile(source, "utf8");
  for (const [name, value] of Object.entries(tokens)) text = text.replaceAll(`{{${name}}}`, value);
  const leftover = /\{\{[\w.-]+\}\}/.exec(text);
  if (leftover) throw new Error(`${relative(root, source)}: unsubstituted token ${leftover[0]}`);
  return text;
}

async function writeSite(out: string, askUrl: string | null, inputs: InputOptions = {}): Promise<string[]> {
  await mkdir(join(out, "css"), { recursive: true });
  // The chat's panel (site/chat/, SLICE-ASK), only when the site is built with its address.
  if (askUrl !== null) {
    await mkdir(join(out, "chat"), { recursive: true });
    for (const file of ["panel.js", "panel.css"]) await cp(join(root, "site", "chat", file), join(out, "chat", file));
  }
  // Pages reads the custom domain from a CNAME file at the root of what it
  // serves. The host comes from package.json's homepage, so there is one place
  // to change it.
  await writeFile(join(out, "CNAME"), `${SITE_HOST}\n`);
  await cp(defaultStylesheetPath, join(out, "css", "markset.css"));
  await cp(join(root, "site", "site.css"), join(out, "css", "site.css"));
  await cp(join(root, "site", "deck.css"), join(out, INTRODUCTION.stylesheet));
  await mkdir(join(out, "js"), { recursive: true });
  await cp(join(root, "site", "deck.js"), join(out, INTRODUCTION.script));
  // The pictures deck.css draws on the slides, as masks in the slide's ink.
  await cp(join(root, "site", "deck"), join(out, INTRODUCTION.pictures), { recursive: true });
  await cp(join(root, "site", "icon.svg"), join(out, "icon.svg"));
  // The social card, drawn by hand with `pnpm run social-card` and committed, so
  // neither CI nor a deploy needs a browser to produce it. See site/social-card.ts.
  await cp(join(root, "site", CARD.file), join(out, CARD.file));
  // Every schema at the address its $id names (https://intentset.org/spec/...),
  // so a validator that dereferences one finds it.
  await mkdir(join(out, "spec"), { recursive: true });
  for (const name of (await readdir(join(root, "spec"))).filter((f) => f.endsWith(".schema.json")).sort()) {
    await cp(join(root, "spec", name), join(out, "spec", name));
  }
  // For agents: the guide as a file, and llms.txt, the conventional place an
  // agent looks first on a site, pointing at it.
  await writeFile(join(out, "guide.md"), siteGuide());
  await writeFile(join(out, "llms.txt"), llmsTxt());
  await writeFile(join(out, "robots.txt"), robotsTxt());
  await writeFile(join(out, CHANGELOG_FEED), await changelogFeed());

  const { pages, rails } = await sitePages(askUrl, inputs);

  const written: string[] = [];
  for (const page of pages) {
    const file = join(out, page.path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, shell(page, askUrl, rails));
    written.push(page.path);
  }
  await writeFile(join(out, "sitemap.xml"), sitemapXml(written));
  for (const [path, to] of REDIRECTS) {
    await mkdir(dirname(join(out, path)), { recursive: true });
    await writeFile(join(out, path), redirectPage(to));
  }
  // The shop's Atlas, exactly as `intentset serve` writes it, in its own look and navigation (2026-11-26): not in the
  // site's shell, not in the sitemap (every page of it says noindex), and opened from tools/serve/ in a new tab.
  for (const [path, text] of await shopAtlas(join(root, EXAMPLE_DIR))) {
    const file = join(out, ATLAS_ROOT, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  return written;
}

/** Every page the site writes, before its shell: what build() writes, for a test that reads each page's <main>. */
export async function sitePages(
  askUrl: string | null = ASK_URL,
  inputs: InputOptions = {},
): Promise<{ pages: Page[]; rails: typeof RAILS }> {
  const { specs, records, knowledge, tokens } = await siteInputs(inputs);
  const publication = await publishExample(join(root, EXAMPLE_DIR));
  const rails = siteRails(knowledge);
  const pages: Page[] = [
    ...(await Promise.all(
      [...CONTENT_PAGES, ...(askUrl === null ? [] : CHAT_PAGES)].map(([path, file]) => contentPage(path, file, tokens)),
    )),
    ...specs,
    guidePage(),
    await conformancePage(),
    await changelogPage(),
    exampleIndex(records, publication),
    ...(knowledge.length === 0 ? [] : [knowledgeIndex(knowledge)]),
    ...knowledge.map((entry) => knowledgePage(entry, knowledge)),
  ];
  return { pages, rails };
}

/** /llms.txt: what an agent needs to keep a model, and where the guide is. */
function llmsTxt(): string {
  const site = CANONICAL.replace(/\/$/, "");
  return `# ${SITE_NAME}

> Product intent, behavior, implementation ownership, verification and published knowledge, kept connected as
> readable Markdown records in the repository. The records are written by the coding agents that change the code and
> reviewed by people.

To keep a repository's model current, read the agent guide and follow it. In a repository that has run
\`intentset init\`, the same guide is at \`.intentset/agents.md\` with the repository's own scope: read that copy
when it exists. The records are Markset documents, so Markset's authoring guide covers their syntax.

- [Agent guide](${site}/guide.md): before and after a change, the record format, and what an agent never does
- [Specifications](${site}/specifications/): the source of truth
- [The intentset command](${site}/tools/cli/): every command, option and exit code
- [Add Intentset to your CI](${site}/start/ci/): the job that runs the checks on every pull request, and how to make it required
- [Model the whole product with many agents](${site}/adopt/): how one person runs an adoption through many agents, and how to set that up
- [Make agents' work safe to accept](${site}/verify/): the checks that let a change carry its own proof, and how to set them up
- [Markset authoring guide](${EXTERNAL.markset}guide.md): the document syntax the records are written in
`;
}

/** /robots.txt: everything may be crawled, and the sitemap says what there is. */
function robotsTxt(): string {
  return `User-agent: *\nAllow: /\n\nSitemap: ${new URL("sitemap.xml", CANONICAL).href}\n`;
}

/**
 * /sitemap.xml: every page the build wrote, at its canonical address, and
 * nothing else. No lastmod: a build cannot know when a page last changed, and
 * one stamped with the build's own date claims every page changed every time.
 */
function sitemapXml(paths: string[]): string {
  const urls = paths
    .filter((path) => path !== NOT_FOUND)
    .sort()
    .map((path) => `<url><loc>${esc(canonicalUrl(path))}</loc></url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

// ---------------------------------------------------------------------------

/**
 * Links that open in a new tab, by the page they are on and the href as written: the shop's Atlas, which is a tool to
 * try rather than a page of the site, so a reader keeps the explanation open beside it (2026-11-26). Markset has no
 * syntax for a target, so the rendered link gains one here.
 */
export const NEW_TAB: Record<string, readonly string[]> = { "tools/serve/index.html": ["../../example/atlas/"] };

/** A content page: site/content/<file>, tokens substituted, rendered and wrapped. */
async function contentPage(path: string, file: string, tokens: Record<string, string>): Promise<Page> {
  const text = await contentSource(file, tokens);
  const extra = path === INTRODUCTION.page ? { styles: [INTRODUCTION.stylesheet], scripts: [INTRODUCTION.script] } : {};
  const page = renderPage(path, text, join(root, "site", "content", file), extra);
  let body = page.body;
  for (const href of NEW_TAB[path] ?? []) {
    const plain = `<a href="${href}">`;
    if (!body.includes(plain)) throw new Error(`${path}: no link to ${href} to open in a new tab`);
    body = body.replaceAll(plain, `<a href="${href}" target="_blank" rel="noopener">`);
  }
  return { ...page, body };
}

function renderPage(
  path: string,
  source: string,
  file: string,
  extra: Partial<Page> = {},
  transform?: (tree: Root) => void,
): Page {
  const parsed = parseDocument(source);
  failOnErrors(parsed.diagnostics, file);
  transform?.(parsed.ast as Root);
  const ast = addHeadingIds(parsed.ast);
  return {
    path,
    title: firstHeading(ast) ?? basename(file, ".md"),
    description: firstParagraph(ast),
    body: termTips(renderHtml(ast, { diagrams: false, charts: false })),
    bodyAttributes: bodyAttributes(ast.frontmatter ?? null),
    ...extra,
  };
}

/**
 * A term a reader may not know, written `[slice]{.term tip="…"}` in a page's source. Markset makes the span's `tip` a
 * `data-tip`; this turns it into a tooltip reached by pointer, keyboard or tap, with no script, since no script runs
 * inside `<main>`. The term takes focus, the tip is its accessible description (hidden, so a screen reader reads it on
 * focus rather than inline as well), and site.css shows it on hover and on focus. Ids are numbered per page.
 */
export function termTips(html: string): string {
  let count = 0;
  return html.replace(
    /<span class="ms-span term" data-tip="([^"]*)">([\s\S]*?)<\/span>/g,
    (_match, tip: string, text: string) => {
      count += 1;
      const id = `term-tip-${count}`;
      return `<span class="term" tabindex="0" aria-describedby="${id}">${text}<span class="term-tip" id="${id}" role="tooltip">${tip}</span></span>`;
    },
  );
}

/**
 * A normative document, rendered from spec/. Links between
 * the documents become links between their pages; a link to anything else in
 * the repository goes to the repository.
 */
async function specPage(spec: { slug: string; file: string }, meta: SpecMeta): Promise<Page> {
  return documentPage(`specifications/${spec.slug}/index.html`, join("spec", spec.file), meta);
}

/**
 * A page rendered from a document elsewhere carries a line saying where it comes
 * from. It goes under the h1, not above it: a reader meets the page's name
 * first, and a paragraph ahead of the title reads as text nobody introduced.
 */
export function underHeading(body: string, banner: string): string {
  const end = body.indexOf("</h1>");
  return end === -1 ? body + banner : `${body.slice(0, end + 5)}\n${banner}${body.slice(end + 5)}`;
}

async function documentPage(path: string, file: string, meta: SpecMeta): Promise<Page> {
  const absolute = join(root, file);
  const parsed = parseDocument(await readFile(absolute, "utf8"));
  failOnErrors(parsed.diagnostics, absolute);
  rewriteLinks(parsed.ast, file);
  const ast = addHeadingIds(parsed.ast);
  const banner = `<p class="site-source"><code>${esc(meta.id)}</code> · revision ${esc(meta.revision)} · implemented by ${esc(meta.implementation)} · Rendered from <a href="${REPO}/blob/main/${file}"><code>${esc(file)}</code></a> in the repository.</p>\n`;
  return {
    path,
    title: firstHeading(ast) ?? basename(file, ".md"),
    description: firstParagraph(ast),
    body: underHeading(renderHtml(ast, { diagrams: false, charts: false }), banner),
    bodyAttributes: bodyAttributes(ast.frontmatter ?? null),
    generatedFrom: "spec",
  };
}

/** A card's heading on the specifications index: the document's title without the project's name or its version. */
export function cardTitle(meta: SpecMeta): string {
  return meta.title.replace(/^Intentset /, "").replace(/ v\d+\.\d+$/, "");
}

/**
 * The agent guide, rendered: the same text as /guide.md, with a line saying what
 * it is and where the file is.
 */
function guidePage(): Page {
  const page = renderPage("guide/index.html", siteGuide(), join(root, "packages", "cli", "src", "agents.ts"));
  const banner = `<p class="site-source">The guide <code>intentset init</code> writes to <code>.intentset/agents.md</code>, generated by the same code, with <code>${esc(GUIDE_SCOPE)}</code> where your repository's scope goes. As a file for an agent: <a href="../guide.md">guide.md</a>.</p>\n`;
  return { ...page, body: underHeading(page.body, banner) };
}

interface Case {
  section: string;
  name: string;
  level?: string;
  valid?: boolean;
  diagnostics?: string[];
}

/** The order the conformance page lists the sections in: the specifications' order. */
const SUITE_SECTIONS = ["core", "vsa", "evidence", "export", "publication", "list"];

/**
 * The conformance page, generated from tests/ so it cannot drift from the suite:
 * what each section holds, every code a case expects and how many cases expect
 * it, and the export consumer fixtures. Generated as Markset source and
 * rendered, like the example index. It does not render the cases themselves,
 * which are whole repository trees.
 */
async function conformancePage(): Promise<Page> {
  const files = (await readdir(join(root, "tests"))).filter((f) => f.endsWith(".json")).sort();
  const sections = new Map<string, Case[]>();
  for (const file of files) {
    sections.set(basename(file, ".json"), JSON.parse(await readFile(join(root, "tests", file), "utf8")) as Case[]);
  }
  const order = [...sections.keys()].sort(
    (a, b) => rank(SUITE_SECTIONS, a) - rank(SUITE_SECTIONS, b) || a.localeCompare(b),
  );
  const total = [...sections.values()].reduce((n, cases) => n + cases.length, 0);
  const sectionRows = order.map((name) => {
    const cases = sections.get(name) ?? [];
    const valid = cases.filter((c) => c.valid === true).length;
    const invalid = cases.filter((c) => c.valid === false).length;
    const codes = new Set(cases.flatMap((c) => c.diagnostics ?? []));
    return `| [\`${name}.json\`](${REPO}/blob/main/tests/${name}.json) | ${cases.length} | ${valid} | ${invalid} | ${codes.size} |`;
  });
  const codes = new Map<string, { sections: Set<string>; cases: number }>();
  for (const name of order) {
    for (const c of sections.get(name) ?? []) {
      for (const code of new Set(c.diagnostics ?? [])) {
        const entry = codes.get(code) ?? { sections: new Set<string>(), cases: 0 };
        entry.sections.add(name);
        entry.cases++;
        codes.set(code, entry);
      }
    }
  }
  const codeRows = [...codes.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, entry]) => `| \`${code}\` | ${[...entry.sections].join(", ")} | ${entry.cases} |`);
  const manifest = JSON.parse(await readFile(join(root, "tests", "consumer", "manifest.json"), "utf8")) as {
    contract: string;
    cases: Array<{ expect: { accept: boolean } }>;
  };
  const accepted = manifest.cases.filter((c) => c.expect.accept).length;
  const source = `---
markset: true
---

# The conformance suite.

{.lead}
Every check in the specifications is held to cases: ${total} of them in ${order.length} sections, each naming the diagnostics an implementation must report for one repository. They are published as data, for implementations that are not this one.

:::tabs
### npm
\`\`\`sh
npm install --save-dev @intentset/conformance-suite
\`\`\`

### pnpm
\`\`\`sh
pnpm add --save-dev @intentset/conformance-suite
\`\`\`
:::

The package holds the cases, the schemas and the worked example they are built from, and no code an implementation must use. A case's \`diagnostics\` are compared as a multiset of codes, errors and warnings alike; messages, locations and remediation are the implementation's own. The canonical copy is \`tests/\` in the [repository](${REPO}), where the reference implementation runs every case.

## Sections

| Section | Cases | Valid | Invalid | Codes |
|---|---|---|---|---|
${sectionRows.join("\n")}

## Every code a case expects

The number of cases that expect each code at least once. The [specifications](../specifications/) define what each code means.

| Code | Sections | Cases |
|---|---|---|
${codeRows.join("\n")}

## Testing a consumer of the export

A tool that imports an export rather than producing one is checked against ${manifest.cases.length} envelopes for \`${manifest.contract}\`: ${accepted} it must accept and ${manifest.cases.length - accepted} it must reject. Every rejected envelope is an accepted one with one deliberate defect, and several are valid against the schema, so a schema validator alone is not a consumer. The [export contract](../specifications/export/) says what a consumer checks.
`;
  return renderPage("conformance/index.html", source, join(root, "tests", "index.json"), { generatedFrom: "tests" });
}

/** An entry's anchor on the Changelog page, and so its id and link in the feed. */
export function changelogAnchor(version: string): string {
  return `v${version}`;
}

async function readChangelog(): Promise<string> {
  return readFile(join(root, "CHANGELOG.md"), "utf8");
}

/**
 * The Changelog, rendered from CHANGELOG.md as it is (2026-11-27, #166): every release, newest first, the summary of
 * each from 0.18.0 above its detail. Each release's heading carries the anchor `v<version>`, which is what the feed's
 * entries link to. It names the products that adopted a release, so it is exempt from the naming rule by how it is
 * made, as the specifications are.
 */
async function changelogPage(): Promise<Page> {
  const file = join(root, "CHANGELOG.md");
  const source = `---\nmarkset: true\n---\n\n${await readChangelog()}`;
  const page = renderPage(CHANGELOG_PAGE, source, file);
  const banner = `<p class="site-source">Rendered from <a href="${REPO}/blob/main/CHANGELOG.md"><code>CHANGELOG.md</code></a> in the repository · <a href="../${CHANGELOG_FEED}">Atom feed of releases</a></p>\n`;
  const headings = /<h2 id="[^"]*">(\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?) — \d{4}-\d{2}-\d{2}<\/h2>/g;
  const body = page.body.replace(headings, (heading, version: string) =>
    heading.replace(/id="[^"]*"/, `id="${changelogAnchor(version)}"`),
  );
  return { ...page, body: underHeading(body, banner) };
}

/** XML 1.0 forbids most control characters, whatever escaping is done. */
function xml(value: string): string {
  const allowed = (code: number) => code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
  return esc([...value].filter((char) => allowed(char.codePointAt(0) as number)).join(""));
}

/** What a release's feed entry says: its summary from 0.18.0, and the first paragraph of the entry before that. */
function feedContent(entry: ChangelogEntry): string {
  const markdown = entry.summary ?? entry.body.split(/\n\s*\n/)[0];
  const parsed = parseDocument(`---\nmarkset: true\n---\n\n${markdown}\n`);
  failOnErrors(parsed.diagnostics, `CHANGELOG.md ${entry.heading}`);
  // A feed reader shows the HTML inside its own page, where the headings' ids would collide with the reader's own.
  return renderHtml(parsed.ast, { diagrams: false, charts: false }).replace(/ id="[^"]*"/g, "");
}

/** The feed text for a list of entries: one Atom entry per release, newest first as the changelog is written. */
export function atomFeed(entries: ChangelogEntry[], render: (entry: ChangelogEntry) => string = feedContent): string {
  const released = entries.filter((entry) => entry.date !== null);
  const page = canonicalUrl(CHANGELOG_PAGE);
  const updated = (date: string) => `${date}T00:00:00Z`;
  const items = released
    .map((entry) => {
      const link = `${page}#${changelogAnchor(entry.version)}`;
      return `<entry>
<title>${xml(`${SITE_NAME} ${entry.version}`)}</title>
<id>${xml(link)}</id>
<link rel="alternate" type="text/html" href="${xml(link)}"/>
<updated>${updated(entry.date as string)}</updated>
<content type="html">${xml(render(entry))}</content>
</entry>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>${xml(`${SITE_NAME} releases`)}</title>
<id>${xml(page)}</id>
<link rel="self" type="application/atom+xml" href="${xml(new URL(CHANGELOG_FEED, CANONICAL).href)}"/>
<link rel="alternate" type="text/html" href="${xml(page)}"/>
<updated>${updated(released[0]?.date ?? "1970-01-01")}</updated>
<author><name>${xml(SITE_NAME)}</name></author>
${items}
</feed>
`;
}

async function changelogFeed(): Promise<string> {
  return atomFeed(parseChangelog(await readChangelog()));
}

function rank(order: string[], name: string): number {
  const at = order.indexOf(name);
  return at === -1 ? order.length : at;
}

/** Point a document's relative links at the site where it has a page, and at the repository otherwise. */
function rewriteLinks(tree: Root, file: string): void {
  const dir = posix.dirname(file.split("\\").join("/"));
  visit(tree, (node) => {
    if (node.type !== "link") return;
    const link = node as Link;
    if (/^[a-z][a-z0-9+.-]*:/i.test(link.url) || link.url.startsWith("#") || link.url.startsWith("//")) return;
    const [target, fragment = ""] = link.url.split("#");
    const inRepo = posix.normalize(posix.join(dir, target));
    const spec = SPECS.find((s) => posix.join("spec", s.file) === inRepo);
    if (spec) {
      link.url = `../${spec.slug}/${fragment ? `#${fragment}` : ""}`;
    } else {
      link.url = `${REPO}/blob/main/${inRepo}${fragment ? `#${fragment}` : ""}`;
    }
  });
}

/** The id of the first level-two heading in a rendered page whose text matches. */
function sectionAnchor(page: Page, pattern: RegExp): string {
  for (const [, id, text] of page.body.matchAll(/<h2 id="([^"]+)">([^<]*)</g)) {
    if (pattern.test(text)) return id;
  }
  throw new Error(`${page.path}: no section matches ${pattern}`);
}

// ---------------------------------------------------------------------------

/**
 * The acts the shop's model is read in, each a step of the model's own chain,
 * with the records that belong to it. A reader who follows them in order has
 * followed one promise from the reason the product is changing to the sentence a
 * customer is shown. The page used to be thirteen headings over fifteen links,
 * which said what the records were called and nothing about what they do.
 */
export const EXAMPLE_ACTS: Array<{ title: string; lead: string; records: string[] }> = [
  {
    title: "Why the product is changing",
    lead: "A model starts with the reason, not the feature. The shop wants customers who cannot sign in to get back into their accounts without contacting support, and without the accounts becoming easier for anyone else to get into. The measure says how that will be judged: support tickets about getting into an account, per thousand customers. Its baseline reads `unknown`, which a record may say, and a reviewer can see.",
    records: ["PRD-SHOP", "INT-SELF-SERVE", "OUT-FEWER-LOCKOUTS", "MEAS-ACCESS-TICKETS"],
  },
  {
    title: "What the product promises",
    lead: "Two behaviors, each a promise that says how it fails: signing in, and resetting a forgotten password. Three rules govern them, each written once. One is the rule [How it works](../how-it-works/) follows: a reset link stops working an hour after it is sent. The scenario is one worked case of it, an expired link refused.",
    records: [
      "CAP-ACCOUNTS",
      "BEH-SIGN-IN",
      "BEH-RESET-PASSWORD",
      "RULE-RESET-LINK-EXPIRY",
      "RULE-RESET-LINK-ONCE",
      "RULE-SIGN-IN-LOCKOUT",
      "SCN-RESET-EXPIRED",
    ],
  },
  {
    title: "Where it is built, and why",
    lead: "Each behavior has one slice of the code that delivers it, so a change to that code shows which promises it can affect. The decision record says why reset links last an hour, and what to check first when customers report links that have expired. The review lists it whenever the reset code changes, so the reasoning is in front of whoever changes it.",
    records: ["SLICE-ACCOUNT-RESET", "SLICE-ACCOUNT-SIGN-IN", "ADR-RESET-LINK-LIFETIME"],
  },
  {
    title: "How it is checked",
    lead: "Each verification record names the test that holds a rule, by its file and its title. The shop's tests run when this site is built, and the Atlas shows what they said, including a pass that no longer holds and a rule no test checks.",
    records: ["TEST-RESET-LINK-EXPIRY", "TEST-SIGN-IN-LOCKOUT"],
  },
  {
    title: "What a customer is told",
    lead: "The help article is written for customers and kept beside the behavior and rules it explains. A person reviewed it against its three sources, so a change to what any of them promises holds it for review before it is published again. It carries two tips for the shop's own screens. The last fold is what `intentset publish` writes for it.",
    records: ["KB-RESET-PASSWORD"],
  },
];

/** A record's field table: its frontmatter as a reader reads it, the links included. */
function recordFields(record: ExampleRecord, ref: (id: string) => string): string {
  const rows: Array<[string, string]> = [
    ["ID", `\`${record.id}\``],
    ["Type", md(record.type)],
    ["Status", `[${md(record.status)}]{.badge}`],
    ["Owner", md(record.owner)],
    ["Visibility", md(record.visibility)],
    ["Audiences", record.audiences.map(md).join(", ")],
  ];
  if (record.parent) rows.push(["Parent", ref(record.parent)]);
  for (const [name, targets] of record.links) rows.push([relationLabel(name), targets.map(ref).join(", ")]);
  if (record.review) {
    const { by, at, pins } = record.review;
    rows.push(["Reviewed", `${md(by)}, ${md(at)}, pinned to ${pins.map(ref).join(", ")}`]);
  }
  for (const [id, tip] of record.tips) rows.push(["Tip", `${ref(id)} · ${md(tip)}`]);
  return ["| Field | Value |", "|---|---|", ...rows.map(([k, v]) => `| ${k} | ${v} |`)].join("\n");
}

/**
 * A record, open on the page rather than a link to somewhere else. Markset's
 * folding callout is a `<details>` with a `<summary>` (Markset §4.1), so a
 * reader sees the whole example at a glance and opens any record where it
 * stands, and it folds with no script, which `<main>` may not carry anyway.
 * The record's own `# Title` is dropped, because the summary already carries it
 * and a page has one h1; its sections are demoted to h4, under the act's h2.
 */
function foldedRecord(record: ExampleRecord, ref: (id: string) => string): string {
  const body = record.body
    .trim()
    .replace(/^#\s+.*\n*/, "")
    .replace(/^##(#*)\s/gm, "####$1 ");
  const inside = [
    recordFields(record, ref),
    body,
    `[Open \`${record.id}\` in the Atlas](atlas/records/${record.id}.html)`,
  ].join("\n\n");
  const quoted = inside
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n");
  return `{.record-fold}\n> [!NOTE]- \`${record.id}\` · ${md(record.title)}\n${quoted}`;
}

/**
 * What publication writes for the example, open on the page after the last act
 * as the records are: the generated document and the help file, as written, so
 * a reader sees provenance in place of frontmatter, the withheld sources counted
 * rather than named, and each tip keyed by the ID a control carries.
 */
function publicationFold(publication: ExamplePublication): string {
  const r = EXAMPLE_REQUEST;
  const inside = [
    `What \`intentset publish\` writes for the ${r.visibility} projection, audience ${r.audience}, ${r.product} ${r.release}, role ${r.role}, edition ${r.edition}, from the example as it stands. The document keeps the record's body and replaces its frontmatter with provenance: the three sources it was reviewed against are internal, so they are counted and not named. The help file carries the two tips, keyed by the ID a control in the product carries, and names the document each comes from.`,
    `\`\`\`markdown\n${publication.document.trimEnd()}\n\`\`\``,
    `\`\`\`json\n${publication.help.trimEnd()}\n\`\`\``,
  ].join("\n\n");
  const quoted = inside
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n");
  return `{.record-fold .publication-fold}\n> [!NOTE]- \`intentset publish\` · The document and the help file, as written\n${quoted}`;
}

/**
 * The shop's model: the five acts, each explained and then opened, in the
 * model's own order, and after the last what publication writes. Generated as
 * Markset source and rendered, so the page is a Markset document like every
 * other one.
 */
function exampleIndex(records: ExampleRecord[], publication: ExamplePublication): Page {
  const byId = new Map(records.map((r) => [r.id, r]));
  const ids = new Set(records.map((r) => r.id));
  const ref = (id: string) => (ids.has(id) ? `[${id}](atlas/records/${id}.html)` : `\`${id}\``);
  const listed = new Set(EXAMPLE_ACTS.flatMap((act) => act.records));
  for (const record of records) {
    if (!listed.has(record.id)) throw new Error(`${record.id} is in the example but in no act of the walkthrough`);
  }
  const acts = EXAMPLE_ACTS.map((act, index) => {
    const folds = act.records.map((id) => {
      const record = byId.get(id);
      if (!record) throw new Error(`the walkthrough names ${id}, which the example does not hold`);
      return foldedRecord(record, ref);
    });
    if (index === EXAMPLE_ACTS.length - 1) folds.push(publicationFold(publication));
    return `## ${index + 1}. ${act.title}\n\n${act.lead}\n\n${folds.join("\n\n")}`;
  }).join("\n\n***\n\n");

  const types = new Set(records.map((r) => r.type)).size;
  const behaviors = records.filter((r) => r.type === "behavior").length;
  const approved = records.filter((r) => r.status === "approved").length;
  const source = `---
markset: true
---

{.eyebrow}
How it works · The example

# ${EXAMPLE_TITLE}

{.lead}
Every record of the shop's accounts, open on one page: ${records.length} short Markdown files that connect why the accounts are changing to what they promise, the code that keeps each promise, the tests that check it and what customers are told. Read the ${EXAMPLE_ACTS.length} steps in order, and open any record to see what a person writes and what an agent reads.

[[Open the shop's model in the Atlas](atlas/)]{.button .primary} [[What the Atlas is](../tools/serve/)]{.button}

:::metrics
| Count | Value |
|---|---|
| Records | ${records.length} |
| Record types | ${types} |
| Behaviors | ${behaviors} |
| Records approved | ${approved} |
:::

> [!NOTE]
> The shop's code and tests sit beside its records in the repository. [The Atlas](atlas/) shows what those tests said when this site was built: one rule has no test, one pass is stale because the code changed after its tests ran, and the sign-in behavior is still a draft.

***

${acts}

***

## The same records, for review

[The Atlas](atlas/) is these records as \`intentset serve\` shows them on a team's own machine: the product as a tree, what needs attention, a map, and a page per record. [See your model in a browser](../tools/serve/) says what it is and how to run it.

[[Set up Intentset](../start/)]{.button .primary} [[See how it works](../how-it-works/)]{.button}
`;
  return renderPage("example/index.html", source, join(root, EXAMPLE_DIR, "index.md"));
}

/** The address of a published knowledge record's page, relative to the site's root. */
export function knowledgePath(id: string): string {
  return `knowledge/${id}/index.html`;
}

/**
 * The published knowledge: every record a public publication releases from this repository's own model, listed.
 * Built only when there is one.
 */
function knowledgeIndex(knowledge: PublishedKnowledge[]): Page {
  const items = knowledge.map(({ record }) => `- [${md(record.title)}](${record.id}/) · \`${record.id}\``);
  const source = `---
markset: true
---

# Published knowledge

Guidance about Intentset, kept as knowledge records in the repository's own model beside the records it explains, and published here only after a person has reviewed it against them. Publication denies by default: a draft, or a record whose sources changed after its review, is not on this page.

${items.join("\n")}
`;
  return renderPage("knowledge/index.html", source, join(root, "product", "model"));
}

/** One published knowledge record: its metadata as a card, then the body publication released, as a record page is. */
function knowledgePage(entry: PublishedKnowledge, knowledge: PublishedKnowledge[]): Page {
  const ids = new Set(knowledge.map(({ record }) => record.id));
  const ref = (id: string) => (ids.has(id) ? `[${id}](../${id}/)` : `\`${id}\``);
  const source = `---
markset: true
---

{.eyebrow}
Published knowledge

:::card{.record}
${recordFields(entry.record, ref)}
:::

${entry.body}

{.site-back}
[Back to the published knowledge](../)
`;
  return renderPage(knowledgePath(entry.record.id), source, entry.path);
}

/** `governedBy` reads as "Governed by". */
function relationLabel(name: string): string {
  return capitalize(name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase());
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Escape text going into generated Markset source so it reads as text. */
function md(text: string): string {
  return text.replace(/[\\`*_[\]{}|<>]/g, "\\$&");
}

// ---------------------------------------------------------------------------

/**
 * Pages serves 404.html for any address it has nothing at, however deep, so a
 * relative link on it would resolve against the missing address. Its links are
 * written from the site's root path instead. Not with a `<base>`: that would
 * also resolve the skip link's `#main` against the root, and a keyboard user on
 * the 404 page would be sent to the home page.
 */
function fromRoot(html: string, rootPath: string): string {
  return html.replace(
    /\b(href|src)="(?![a-z][a-z0-9+.-]*:|\/|#)([^"]*)"/gi,
    (_, name: string, url: string) => `${name}="${rootPath}${url === "./" ? "" : url}"`,
  );
}

function shell(page: Page, askUrl: string | null = null, rails: typeof RAILS = RAILS): string {
  const depth = page.path.split("/").length - 1;
  const notFound = page.path === NOT_FOUND;
  const rel = notFound ? new URL(CANONICAL).pathname : depth === 0 ? "./" : "../".repeat(depth);
  const section = railFor(page.path, rails);
  const nav = NAV.map(([label, href]) => {
    // A bar item is current for its whole section, not just its own page, or
    // the bar goes blank the moment a reader follows the rail into one.
    const active = page.path === href || (section !== undefined && railLinks(section)[0][1] === href);
    return `<a href="${rel}${pageAddress(href)}"${active ? ' aria-current="page"' : ""}>${esc(label)}</a>`;
  }).join("\n");
  const footerLinks = [...FOOTER_LINKS, ...(askUrl === null ? [] : ([["Privacy", "privacy/index.html"]] as const))]
    .map(
      ([label, href]) =>
        `<a href="${rel}${pageAddress(href)}"${page.path === href ? ' aria-current="page"' : ""}>${esc(label)}</a>`,
    )
    .join("\n");
  // Where am I, then what is on this page: the section first, because it
  // answers the question a reader arriving from a search result has.
  // A group is a list inside its label's item, so it reads as nested to assistive technology too.
  const railList = (items: RailItem[]): string =>
    `<ul>\n${items
      .map((item) =>
        Array.isArray(item)
          ? item[1] === page.railPlace?.under
            ? `<li><a href="${rel}${pageAddress(item[1])}" aria-current="true">${esc(item[0])}</a>\n<ul>\n<li><a href="${rel}${pageAddress(page.path)}" aria-current="page">${esc(page.railPlace.label)}</a></li>\n</ul></li>`
            : `<li><a href="${rel}${pageAddress(item[1])}"${item[1] === page.path ? ' aria-current="page"' : ""}>${esc(item[0])}</a></li>`
          : `<li class="site-rail-group"><span class="site-rail-label">${esc(item.label)}</span>\n${railList(item.items)}</li>`,
      )
      .join("\n")}\n</ul>`;
  const sectionNav = section
    ? `<nav class="site-rail" aria-label="${esc(section.title)}"><p class="site-rail-title">${esc(section.title)}</p>\n${railList(section.items)}</nav>\n`
    : "";
  // No page has an "On this page" contents rail (2026-11-26, the user's decision): the aside holds the section's rail.
  const rail = sectionNav ? `<aside class="site-toc">${sectionNav}</aside>\n` : "";
  // The pattern all four sites share (Streamlane's): the home page is "Intentset
  // · what it is", every other page "Page · Intentset", and a heading's closing
  // period is dropped, since a title is a label rather than a sentence.
  const label = page.title.replace(/\.$/, "");
  const title = page.path === "index.html" ? `${SITE_NAME} · ${label}` : `${label} · ${SITE_NAME}`;
  const canonical = canonicalUrl(page.path);
  // The 404 page has no address of its own, and asks not to be indexed.
  const meta = notFound
    ? `<meta name="robots" content="noindex">\n`
    : `<link rel="canonical" href="${esc(canonical)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${SITE_NAME}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(page.description)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:image" content="${esc(cardUrl())}">
<meta property="og:image:width" content="${CARD.width}">
<meta property="og:image:height" content="${CARD.height}">
<meta property="og:image:alt" content="${esc(CARD_ALT)}">
<meta name="twitter:card" content="summary_large_image">
`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${esc(contentSecurityPolicy(askUrl))}">
<meta name="referrer" content="strict-origin-when-cross-origin">
<title>${esc(title)}</title>
<meta name="description" content="${esc(page.description)}">
${meta}<link rel="icon" type="image/svg+xml" href="${rel}icon.svg">
<link rel="alternate" type="application/atom+xml" title="${SITE_NAME} releases" href="${rel}${CHANGELOG_FEED}">
<link rel="stylesheet" href="${rel}css/markset.css">
<link rel="stylesheet" href="${rel}css/site.css">
${askUrl === null ? "" : `<link rel="stylesheet" href="${rel}chat/panel.css">\n`}${(page.styles ?? []).map((href) => `<link rel="stylesheet" href="${rel}${href}">\n`).join("")}</head>
<body${page.bodyAttributes}>
${SCHEME_SCRIPT}${COPY_SCRIPT}<a class="site-skip" href="#main">Skip to content</a>
<header class="site-header">
<a class="site-brand" href="${rel}"><img class="site-mark" src="${rel}icon.svg" alt="" width="28" height="28">${SITE_NAME}</a>
<nav class="site-nav" aria-label="Main">
${nav}
</nav>
${SCHEME_CONTROL}</header>
<div class="site-layout${rail ? " has-rail" : ""}">
${rail}<main id="main" class="ms-document" tabindex="-1">
${notFound ? fromRoot(page.body, rel) : page.body}</main>
</div>
${(page.scripts ?? []).map((src) => `<script src="${rel}${src}" defer></script>\n`).join("")}
<footer class="site-footer">
<div>
<nav class="site-footer-nav" aria-label="Footer">
${footerLinks}
</nav>
<p><strong>${SITE_NAME}</strong> · ${esc(FOOTER.statement)} · <a href="${REPO}">${esc(FOOTER.repository)}</a> · <a href="${EXTERNAL.coralReef}">${esc(FOOTER.company)}</a> · Sibling project: <a href="${SIBLING.url}">${SIBLING.name}</a></p>
</div>
${FAMILY_MARK}</footer>
${askUrl === null ? "" : `<script src="${rel}chat/panel.js" data-ask-url="${esc(askUrl)}" data-privacy-url="${rel}privacy/" defer></script>\n`}</body>
</html>
`;
}

// ---------------------------------------------------------------------------

/**
 * The network figure from coralreefventures.com, which draws the four
 * products as nodes: Markset's two, Intentset's two, Streamlane's one,
 * Driftline's one, and one unaffiliated. Here Intentset's nodes carry the
 * accent and the rest stay quiet: the family's mark, worn by one member. Inline so its colors
 * are tokens and follow the reader's scheme; decoration, so hidden from
 * assistive technology.
 */
const FAMILY_MARK = `<svg class="site-family" viewBox="0 0 384 240" aria-hidden="true" focusable="false"><path d="M40 170 112 96 196 132 268 52 344 104M112 96 150 30 268 52M196 132 236 206 344 104M40 170 236 206M150 30 196 132"/><circle cx="40" cy="170" r="7"/><circle cx="112" cy="96" r="9"/><circle cx="150" cy="30" r="5"/><circle class="own" cx="196" cy="132" r="10"/><circle cx="236" cy="206" r="5"/><circle class="own" cx="268" cy="52" r="8"/><circle cx="344" cy="104" r="8"/></svg>
`;

/**
 * The reader's color scheme, the same control markset.org has: three radio
 * inputs, read by body:has() in site.css, with markset.css resolving every
 * color from color-scheme. Auto is checked, so a reader who never touches it
 * keeps their system preference. Each option is an icon with its word kept in
 * the accessibility tree.
 */
const ICON_AUTO = `<svg class="site-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 0 0 17z" fill="currentColor" stroke="none"/></svg>`;
const ICON_LIGHT = `<svg class="site-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.2 5.2l1.4 1.4M17.4 17.4l1.4 1.4M18.8 5.2l-1.4 1.4M6.6 17.4l-1.4 1.4"/></svg>`;
const ICON_DARK = `<svg class="site-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.2A8.4 8.4 0 0 1 9.8 4a8.5 8.5 0 1 0 10.2 10.2z"/></svg>`;

export const SCHEME_CONTROL = `<div class="site-scheme-slot"><div class="site-scheme" role="group" aria-label="Color scheme">
<input type="radio" name="ms-scheme" id="ms-scheme-auto" class="site-scheme-input" checked>
<label class="site-scheme-option" for="ms-scheme-auto" title="Match the system">${ICON_AUTO}<span class="site-visually-hidden">Auto</span></label>
<input type="radio" name="ms-scheme" id="ms-scheme-light" class="site-scheme-input">
<label class="site-scheme-option" for="ms-scheme-light" title="Light">${ICON_LIGHT}<span class="site-visually-hidden">Light</span></label>
<input type="radio" name="ms-scheme" id="ms-scheme-dark" class="site-scheme-input">
<label class="site-scheme-option" for="ms-scheme-dark" title="Dark">${ICON_DARK}<span class="site-visually-hidden">Dark</span></label>
</div></div>
`;

/**
 * The only script on a built page, and all it does is carry the reader's scheme
 * choice from one page to the next, which no CSS can do. It is chrome, ahead of
 * <main>, and nothing rendered from a document carries a script. With scripting
 * off the control still works for the page it is on. It writes data-scheme on
 * <body>, the hook markset.css publishes (Markset spec §6), and runs first so
 * the scheme is in force before anything paints.
 */
/**
 * The page's Content Security Policy, set in a meta element because GitHub Pages sets no headers. Scripts run only
 * from the site itself and the two inline scripts below, each by its hash, so a change to either changes the policy
 * with it; the chat's address is the one other origin the page may call. Styles allow inline `style` attributes,
 * which the Markset renderer writes for column ratios. A meta policy cannot set frame-ancestors, so framing stays
 * allowed until the site is on a host that sets headers.
 */
export function contentSecurityPolicy(askUrl: string | null): string {
  const hash = (script: string) =>
    `'sha256-${createHash("sha256")
      .update(script.replace(/^<script>/, "").replace(/<\/script>\n?$/, ""))
      .digest("base64")}'`;
  return [
    "default-src 'none'",
    `script-src 'self' ${hash(SCHEME_SCRIPT)} ${hash(COPY_SCRIPT)}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self'",
    `connect-src 'self'${askUrl === null ? "" : ` ${new URL(askUrl).origin}`}`,
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
  ].join("; ");
}

export const SCHEME_SCRIPT = `<script>
(function () {
  var key = "ms-scheme";
  var read = function () {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  };
  var apply = function (value) {
    if (value === "light" || value === "dark") document.body.dataset.scheme = value;
    else delete document.body.dataset.scheme;
  };
  apply(read());
  document.addEventListener("change", function (event) {
    var input = event.target;
    if (!input || input.name !== key) return;
    var value = input.id.slice(key.length + 1);
    apply(value);
    try {
      if (value === "auto") localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch (e) {}
  });
  document.addEventListener("DOMContentLoaded", function () {
    var value = read();
    var input = document.getElementById(key + "-" + (value === "light" || value === "dark" ? value : "auto"));
    if (input) input.checked = true;
  });
})();
</script>
`;

/**
 * The second and last script on a built page: a Copy button on every code block
 * in <main>. Like the scheme script it is chrome, written in the shell ahead of
 * <main>, so nothing rendered from a document carries a script and the built
 * HTML inside <main> still holds none.
 *
 * The button is created at runtime rather than rendered, so a reader with
 * scripting off is never shown a control that cannot work, and it is only
 * created where the clipboard is available. Each block is wrapped in a
 * positioned element because `pre` scrolls sideways (markset.css), so a button
 * placed inside it would scroll away with the code.
 */
export const COPY_SCRIPT = `<script>
(function () {
  var READY = "Copy";
  var DONE = "Copied";
  document.addEventListener("DOMContentLoaded", function () {
    if (!navigator.clipboard || !navigator.clipboard.writeText) return;
    var main = document.getElementById("main");
    if (!main) return;
    var blocks = main.querySelectorAll("pre > code");
    for (var i = 0; i < blocks.length; i++) {
      var pre = blocks[i].parentNode;
      var wrap = document.createElement("div");
      wrap.className = "site-code";
      pre.parentNode.insertBefore(wrap, pre);
      wrap.appendChild(pre);
      var button = document.createElement("button");
      button.type = "button";
      button.className = "site-copy";
      button.setAttribute("aria-live", "polite");
      button.appendChild(document.createTextNode(READY));
      wrap.appendChild(button);
    }
    main.addEventListener("click", function (event) {
      var button = event.target.closest ? event.target.closest(".site-copy") : null;
      if (!button) return;
      var code = button.parentNode.querySelector("pre > code");
      if (!code) return;
      navigator.clipboard.writeText(code.textContent).then(function () {
        if (button.timer) clearTimeout(button.timer);
        button.textContent = DONE;
        button.dataset.copied = "";
        button.timer = setTimeout(function () {
          button.textContent = READY;
          delete button.dataset.copied;
        }, 2000);
      }, function () {});
    });
  });
})();
</script>
`;

// ---------------------------------------------------------------------------

/** Constructs whose headings are their own (a tab's label, a card's section) rather than the page's. */
const OPAQUE_TO_CONTENTS = new Set(["tabs", "tab", "steps", "grid", "card", "figure", "callout", "metrics"]);

function sectionHeadings(node: Nodes, min: number, max: number, into: Heading[] = []): Heading[] {
  if (node.type === "heading" && node.depth >= min && node.depth <= max) into.push(node as Heading);
  if ("children" in node) {
    for (const child of node.children as Nodes[]) {
      if (!OPAQUE_TO_CONTENTS.has(child.type)) sectionHeadings(child, min, max, into);
    }
  }
  return into;
}

function visit(node: Nodes, fn: (node: Nodes) => void): void {
  fn(node);
  if ("children" in node) for (const child of node.children as Nodes[]) visit(child, fn);
}

function text(node: { type?: string; value?: unknown; children?: unknown[] }): string {
  if (node.type === "break") return " ";
  if (typeof node.value === "string" && node.type !== "html") return node.value;
  return (node.children ?? []).map((c) => text(c as { value?: unknown })).join("");
}

/** The page's title: its first level-1 heading, including one inside a layout construct such as the hero's columns. */
function firstHeading(ast: Root): string | null {
  const h = sectionHeadings(ast, 1, 1)[0];
  return h ? text(h) : null;
}

/** The first paragraph after the first heading, for the page's description. */
function firstParagraph(ast: Root): string {
  let found: string | null = null;
  let pastHeading = false;
  visit(ast, (node) => {
    if (found !== null) return;
    if (node.type === "heading" && node.depth === 1) pastHeading = true;
    if (pastHeading && node.type === "paragraph") found = text(node).replace(/\s+/g, " ").trim();
  });
  return found ?? "";
}

function failOnErrors(diagnostics: Diagnostic[], file: string): void {
  const errors = diagnostics.filter((d) => d.severity === "error");
  if (errors.length) throw new Error(`${relative(root, file)}: ${errors.map((d) => d.code).join(", ")}`);
}

function esc(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const target = join(root, "dist");
  const written = await build(target);
  console.log(`site: ${written.length} pages written to ${relative(process.cwd(), target)}/`);
}
