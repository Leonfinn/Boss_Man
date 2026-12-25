# Feature requests

A place for what people ask each company to build, how much it matters to them, and what gets built next. Inspired by Productboard. It's proprietary software, so the ideas below are borrowed and the design and code are Boss Man's own.

Checked on 16 Oct 2026 against Productboard's help centre and public portals:
- [insights](https://support.productboard.com/hc/en-us/articles/360056354514);
- [drivers scored 0 to 5](https://support.productboard.com/hc/en-us/articles/360056348954);
- [the portal](https://www.productboard.com/product-portal-2/);
- an example of portal voting with Nice-to-have, Important and Critical ([Sonar](https://blog.sonarsource.com/product-portals-open-we-want-your-input)).

## Ideas taken

| Productboard | Boss Man |
|---|---|
| **Notes**: feedback as it arrived | **Feedback** notes per company. A note comes from you, the owner chat, an agent, the portal, email or an import, and is unprocessed, processed or archived. |
| **Insights**: a highlighted passage linked to a feature, with importance | The same. Importance is Nice to have (1), Important (2) or Critical (3). Linking the same note to the same feature again updates it. |
| **User impact score** | **Demand.** The sum of importance, but each customer counts once per feature, at the most important level they asked for. One loud customer can't outweigh many quiet ones. A feature's demand includes its subfeatures'. |
| **Drivers** scored 0 to 5, with a **prioritisation formula** | **Criteria** per company, each with a weight (0 to 10), scored 0 to 5 per feature. **Value** is the weighted average of demand (scaled so the most wanted feature is 5) and the scored criteria. **Priority** is value × 3 ÷ effort (1 to 5; unsized counts as 3). |
| **Hierarchy**: product, component, feature, subfeature | Area, feature, subfeature (one level). |
| **Portal**: vote, suggest, see what's planned and launched | Opt-in, behind a secret link, or at the bare public address if you choose (see "The link" below). Visitors vote with an importance, can add a comment, and can suggest ideas. Everything they send is treated as untrusted. |
| **AI-suggested links** | A plain word-match suggestion of features a note may be about. It's not AI, and it's meant as a starting point. |

## Boss Man's own additions

- **Agents.**
  - The CEO and product managers (agents from the product-manager template, BOS-1359) can triage feedback through MCP: list unprocessed notes, link them to features, create features and log feedback they hear. A product manager also runs the roadmap tool, places and sizes features, writes their public summary and portal flags, and attaches any ticket to a feature (`update_ticket` with `featureId` alone). It gives a reason for each change, kept in the activity log. A Support agent (BOS-4261) can triage notes in its own company too: link them to existing features and mark them processed or archived, with a reason logged; it cannot create features, and hands a note with no matching feature to a product manager, or the CEO if there isn't one. Nothing else on others' tickets (assignee, state, risk, body) changes, and the BOS-991 guard still keeps security-reading features off the portal: only the owner publishes those.
  - New feedback wakes the company's Support agent to triage it (batching notes that arrive close together); without an active Support agent it falls back to the CEO, under the CEO-triage setting (off by default, because it costs a run). There is no timer or recurring triage wake.
  - The owner chat can file feedback.
- **Delivery.**
  - Tickets can deliver a feature, and a feature shows how many of its tickets are done.
  - A feature moves to in progress when work on it starts, and to released when its last ticket is done.
  - A feature can belong to a roadmap milestone.

## Status

1. Server: notes, insights, features, areas, criteria, customers and scoring. **Built.**
2. Web: the feedback inbox (select a passage, pick or create a feature, set importance), the features list with inline prioritisation, and the feature page. **Built.**
3. Agents and tickets: the `feedback` MCP tool (anyone logs and reads; the CEO and product managers link, create features and mark notes; a Support agent links and marks in its own company), a new-note wake for Support, optional CEO triage wakes, the chat's `log_feedback` and `features`, tickets made from a feature (described from its feedback, with outside words marked untrusted), and features following their tickets to in progress and released. **Built.**
4. The portal: an opt-in page behind a secret link, with an optional listener of its own. **Built.**

## What goes on the portal

New features go on the portal by default, so the owner doesn't have to open each one to add it. The rule is a plain keyword check, not a model call:

- **Kept off as security work** when the feature's area, criteria, title or description mention security, permissions, credentials, secrets, tokens, passwords, vulnerabilities, the agent fence/sandbox or the network guard (whole words and a few phrases such as "API key"). A feature kept off this way shows "kept off: security" on its list row.
- **Marked sensitive by hand.** The feature page has a "Keep off the portal (sensitive)" tick that the owner, CEO or PM can set; the default never overrides it, and its row says "kept off: sensitive".
- **Needs a public summary.** Visitors see the feature's public summary (in place of the internal description), so a feature is held off until someone writes a public summary on its feature page; its row says "needs public summary".

Each row on the Features list has an "On portal" tick that saves at once and matches the tick on the feature page. The owner can tick a held feature on by hand if they disagree with the rule (writing a public summary first, if that's what held it off).

## The portal and security

The portal is the only part of Boss Man meant for people other than you.

- **The link.** The secret is after `#` (`/portal.html#<secret>`). Browsers don't send that part to servers, so it stays out of logs and Referer headers. The page sends it to the API in a header. **New link** on the Feedback page makes a new secret and ends the old one at once.
- **The bare address (optional, off by default).** On the Feedback page, under **Short public address**, the tick box **Open this portal at the public address itself, with no secret link part** makes the portal's public address open this portal with no secret. Anyone who has the address then sees it, so use it only for a portal meant to be public, such as one your website links to. Only one company's portal can use it; ticking it for one company unticks it for any other. A wrong secret is still refused: it never falls back to the bare-address portal.
- **Its own port.** The portal page is separate from your app and loads none of its code. With `BOSSMAN_PORTAL_PORT` (3101 inside the container; the NAS port is `BOSSMAN_PORTAL_HOST_PORT`, 3101 by default), a second listener serves only:
  - the portal page (`/` redirects to it);
  - the page that confirms a post by email (`/confirm.html`);
  - their assets;
  - `/api/portal`.

  Your login, API, MCP and runner endpoints don't exist on that port. Expose the portal's port if you need to, **never the owner's** (`BOSSMAN_HOST_PORT`, 3100 by default).
- **What visitors can do.** They vote on features you've shown, with an importance, and can add a comment or suggest an idea, optionally with a name and email. A visitor is remembered by an HttpOnly cookie, so they can change or remove their vote. They can't see anyone else's votes.
- **Behind a reverse proxy.** The limits below count per visitor address. Behind a proxy that is the proxy's address, so list it in `BOSSMAN_PORTAL_TRUSTED_PROXY` (addresses or CIDRs, empty = off) and each visitor gets their own limit, taken from `X-Forwarded-For` (or, only when Cloudflare is the proxy, `CF-Connecting-IP`, chosen with `BOSSMAN_PORTAL_CLIENT_HEADER=cf-connecting-ip`), and only when the connection comes from a listed address. Only the chosen header is read: Nginx Proxy Manager, Caddy and Traefik pass a visitor-sent `CF-Connecting-IP` through, so it is never trusted unless chosen. See `docs/06-install-truenas.md`.
- **Limits.**
  - 40 writes an hour per address and 600 per portal;
  - 120 reads a minute per address;
  - 10 ideas a day per visitor;
  - a hidden field that catches bots;
  - size caps on every field.
- **Confirm posts by email (optional, off by default).** On the Feedback page, the tick box **Visitors must click a link we email them before a post, comment or vote counts** makes every visitor give an email address. What they send stays hidden, and counts for nothing, until they click the emailed link. It needs outgoing email (Settings → Server and runner → Email) and `BOSSMAN_PORTAL_URL`. You choose how long the link works (1 to 168 hours, 24 by default) and how long a confirmed browser is remembered (1 to 365 days, 90 by default). With it on, each email address also has its own limits:
  - 3 confirmation emails an hour;
  - 5 votes or comments an hour;
  - 10 ideas a day.
- **Untrusted.** Everything visitors send is marked as coming from outside. Agents only ever see it inside `<untrusted>` blocks (R51).

To share the portal beyond your network, point a reverse proxy at the portal's port only, or use [Tailscale Funnel](https://tailscale.com/kb/1223/tailscale-funnel). Funnel accepts public traffic only on ports 443, 8443 and 10000, and needs MagicDNS and HTTPS turned on for your tailnet ([Funnel CLI reference](https://tailscale.com/kb/1311/tailscale-funnel)). I couldn't reach Tailscale's docs from where this was written to check the exact command for your version, so follow their page.
