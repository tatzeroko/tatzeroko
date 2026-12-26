# Public discovery audit

Audit date: 2026-12-26. This document records the public-surface review after
the 0.4.0 release. It separates repository changes from actions that require
access to GitHub, Microsoft Marketplace, npm, Open VSX or a Salesforce partner
account. It is intentionally evidence-led: an untested editor is not described
as supported.

## Current public surfaces

| Surface | Observed state | Decision |
| --- | --- | --- |
| [GitHub repository](https://github.com/tatzeroko/tatzeroko) | Public, Apache-2.0, homepage set to `tatzeroko.dev`, Discussions enabled, and topics cover Apex, LWC, Salesforce, LSP, TypeScript and VS Code. | Keep the existing identity and contributor history. The repository description is already concise and accurate. |
| [Organization profile](https://github.com/tatzeroko) | Links to the website, docs, Discussions, source and Marketplace. It describes typed Apex imports, cross-language navigation, metadata intelligence and multi-project navigation. | No duplicate rewrite needed. Keep the profile aligned with the root README when capabilities change. |
| [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=tatzeroko.tatzeroko-vscode) | Published as `tatzeroko.tatzeroko-vscode` with display name **Tatzeroko Language Tools**. The released 0.4.0 VSIX was downloaded and its manifest inspected. | Add categories and a small set of high-intent keywords in the repository manifest. The publisher and extension identifier stay unchanged. |
| [npm: language server](https://www.npmjs.com/package/@tatzeroko/language-server) | Latest published version is 0.4.0. Description, homepage, repository directory, bugs URL, license and package contents are present. | Improve installation/use guidance and add narrowly relevant keywords. Changeset required. |
| [npm: TypeScript plugin](https://www.npmjs.com/package/@tatzeroko/typescript-plugin) | Latest published version is 0.3.1. Description, homepage, repository directory, bugs URL, license and package contents are present. | Improve the explanation of when to install it directly and add narrowly relevant keywords. Changeset required. |
| [Open VSX](https://open-vsx.org/) | No `tatzeroko/tatzeroko-vscode` result was found in the public API on the audit date. | Do not claim Open VSX, Cursor or VSCodium availability. Publish only after owner approval and compatibility testing. |
| Website and docs | Root links point to `https://tatzeroko.dev`; the website is the stable-release documentation source. | Keep GitHub/package READMEs as clear entry points, while treating the website as the canonical product documentation. |

The GitHub repository already exposes Issues, Discussions, Contributing, Code
of Conduct, Security and Releases from its standard navigation. The README now
uses the same split: Discussions for questions and ideas, Issues for
reproducible bugs and implementation work, and the Security page for private
vulnerability reports.

## Marketplace presentation

The repository now declares `Programming Languages` and `Other` as the two
relevant Marketplace categories. Its keywords cover the product's actual
surface: Salesforce, Apex, LWC, SOQL, Visualforce, Aura, SFDX, Lightning web
components and language server. The description remains intentionally short
and keeps the product name and publisher stable.

The extension README is written for a user who has just found the listing:

- install the extension and open a folder with `sfdx-project.json`;
- use **Tatzeroko: Show Status** to confirm discovery;
- see concrete examples for typed imports, navigation, templates, Apex and
  package-aware projects;
- understand that Tatzeroko complements the Salesforce Extension Pack;
- find compatibility, limitations, documentation, issues and Discussions.

No icon was added. A provisional typographic `TZ` mark in the website's
existing wordmark style is a possible owner-approved interim direction, but it
should not be finalized without an identity decision.

### Publisher domain verification

Microsoft's [publisher guidance](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#establish-trust-with-your-users)
says that verified publisher status requires an extension and domain that have
each existed for at least six months, HTTPS, DNS control for a TXT record, and
an HTTP 200 response to a HEAD request. The repository already uses
`https://tatzeroko.dev` as its homepage, but the publisher account's current
verification state and domain age are account-side facts that cannot be
verified from this repository.

Owner action: sign in to [Marketplace publisher management](https://marketplace.visualstudio.com/manage/publishers),
confirm the publisher display name and domain, save `tatzeroko.dev` as the
verified domain if eligible, add Microsoft's TXT record in DNS, and submit the
verification. Do not change the publisher ID or display name after verification.

## npm audit

Both distributable packages have correct `repository.directory` mappings and
public access in their manifests. The release workflow publishes tested
tarballs through trusted publishing, and the package READMEs link back to the
official docs and source directories. The new README and keyword changes are
covered by `.changeset/public-identity.md`; versions must continue to be
created by Changesets and the release workflow, never by hand.

`@tatzeroko/core` and `@tatzeroko/native` remain private implementation
packages. The VS Code extension remains private to npm and is distributed as
Marketplace VSIX files, as designed.

## Open VSX, Cursor and VSCodium

[Open VSX publishing](https://github.com/eclipse-openvsx/openvsx/wiki/Publishing-Extensions)
requires an Eclipse account, a signed publisher agreement, an access token,
the `tatzeroko` namespace, and a published VSIX. The namespace is derived from
the extension manifest's `publisher` field. For this repository, the existing
bundled build is a good starting point: it includes WebAssembly and avoids
relying on pnpm's symlinked production dependencies at runtime.

Before publication, the owner should:

1. create or claim the `tatzeroko` namespace and agree to the publisher terms;
2. add an owner-controlled secret and a separate workflow job that publishes
   the exact, already-tested universal VSIX;
3. run the extension's isolated suite against VSCodium or another Open VSX
   consumer, including startup, project discovery, navigation, TypeScript
   declarations and the WebAssembly fallback;
4. document the tested editor/version matrix and limitations;
5. publish the universal VSIX first, then verify the listing and install path.

The current repository does not test VSCodium, Cursor, remote extension hosts,
browser VS Code, or real `linux-armhf` hardware. Those environments must not be
described as compatible until a maintainer records a successful smoke test.

## Salesforce ecosystem opportunities

The most relevant low-cost discovery opportunities are:

- [Awesome Salesforce](https://github.com/Clientell-Ai/awesome-salesforce),
  under its VS Code extensions or developer tools section, if its contribution
  criteria are met;
- [SFDX Hub](https://www.sfdxhub.com/browse?tag=open-source), a community
  directory with open-source and LWC/metadata tags;
- [Salesforce Directory](https://salesforcedirectory.com/), if an owner wants
  to maintain a third-party directory listing;
- AppExchange only if Tatzeroko later becomes a Salesforce-packaged solution.
  AppExchange is not an automatic fit for a desktop editor extension: public
  listings and extension packages have partner and security-review
  requirements. See Salesforce's [AppExchange listing guidance](https://partners.salesforce.com/s/education/general/AppExchange_Listing)
  and [packaging guide](https://resources.docs.salesforce.com/latest/latest/en-us/sfdc/pdf/salesforce_packaging_guide.pdf).

These are recommendations, not submissions. No unsolicited outreach,
automated submission or promotional posting is part of this change.

## Owner checklist

- [ ] Confirm Marketplace publisher profile details and request domain verification.
- [x] Prepare two screenshots and a short GIF of the released 0.4.0 extension on
  a synthetic project (`docs/images/`) and add them to the READMEs.
- [ ] Publish them to the Marketplace listing with the next extension release,
  then check there that they display. The 0.4.0 listing does not have them. It
  will load them from `main`, so keep their paths, or update the listing first.
- [ ] Decide whether a provisional typographic icon is acceptable; keep the
  graphical logo deferred otherwise.
- [ ] Decide whether Open VSX is worth the maintenance cost and sign its
  publisher agreement if yes.
- [ ] Run the VSCodium/Cursor smoke matrix before claiming compatibility.
- [ ] Add the Open VSX publish job only after the universal VSIX test is
  reproducible and the secret is configured.
- [ ] Review GitHub organization/repository description, topics, social preview,
  Discussions categories and Security-page reporting settings in the web UI.
- [ ] Consider curated Salesforce directories only when an owner can maintain
  the listing and answer feedback.

## Evidence and limitations

The audit used the public GitHub pages/API, npm registry metadata and tarballs,
Open VSX's public search API, the released Marketplace 0.4.0 VSIX manifest,
repository history and release workflows. Marketplace publisher settings,
GitHub organization settings, DNS records, npm trusted-publisher settings and
external directory accounts require owner access and were not changed.
