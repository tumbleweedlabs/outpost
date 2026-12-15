# RFC 8058 One-Click Unsubscribe Guardrails & Schema.org Email Receipt Markup

Research notes for Outpost Mail Client Upgrades ([#930](https://github.com/tumbleweedlabs/outpost/issues/930)), informing [#935](https://github.com/tumbleweedlabs/outpost/issues/935) (One-Click Unsubscribe & List Identity), [#936](https://github.com/tumbleweedlabs/outpost/issues/936) (Newsletters grouping in Split Inbox Views), and [#938](https://github.com/tumbleweedlabs/outpost/issues/938) (Local Receipt Detection).

---

## Part 1: RFC 8058 One-Click Unsubscribe, List Headers, and List Identity

### 1.1 Header Syntax and Validation Rules

#### `List-Unsubscribe` (RFC 2369 §§2, 3, 3.2)

- **Format**: Comma-separated list of angle-bracket-enclosed URIs (`<...>`), ordered left-to-right by sender preference (RFC 2369 §2, §3.2).
- **Cardinality**: At most one `List-Unsubscribe` header field may appear in a message ("There MUST be no more than one of each field present in any given message", RFC 2369 §3).
- **Whitespace & comments**:
  - MTAs must not insert whitespace inside `<...>`, but clients must ignore any internal whitespace inserted by wrapping MTAs (RFC 2369 §2).
  - RFC 5322 comments (`(...)`) and linear whitespace may appear outside `<...>`.
- **Mandatory strict parser rules (RFC 2369 §2)**:
  1. After skipping leading whitespace and comments, if the field value does not begin with `<`, ignore the entire field.
  2. Ignore trailing characters after a closing `>` unless the first non-whitespace/comment character is a comma `,`.
  3. If any comma-separated item is not enclosed in `<...>`, ignore that item and all subsequent items.
- **Scheme allowlist**: Only accept `https` (for RFC 8058 one-click POST or interactive browser link) and `mailto` (for email fallback). Reject `http` for one-click POST (RFC 8058 §3.1) and explicitly refuse dangerous schemes (`file://`, `javascript:`, `data:`, `ftp:`, etc.; RFC 2369 §5).

#### `List-Unsubscribe-Post` (RFC 8058 §§3.1, 5, 7)

- **ABNF (RFC 8058 §5)**:
  ```abnf
  fields =/ list-unsubscribe-post
  list-unsubscribe-post = "List-Unsubscribe-Post:" 0*1WSP postarg CRLF
  postarg = "List-Unsubscribe=One-Click"
  ```
- **Cardinality**: Exactly one `List-Unsubscribe` header field and one `List-Unsubscribe-Post` header field (RFC 8058 §3.1). Reject one-click capability if more than one `List-Unsubscribe` or more than one `List-Unsubscribe-Post` header appears (critical for DKIM header-prepending defense; see §1.3).
- **Value matching**: ABNF quoted string literals are case-insensitive in RFC 5234, though compliant senders emit `List-Unsubscribe=One-Click` verbatim. Trim surrounding RFC 5322 folding whitespace, match `List-Unsubscribe=One-Click` case-insensitively, and **reject** any extra or arbitrary `key=value` parameters. RFC 8058 §6 explicitly restricts the value to this single fixed pair so a malicious email cannot craft arbitrary POST form submissions against third-party endpoints.
- **Pairing requirement**: `List-Unsubscribe-Post: List-Unsubscribe=One-Click` is valid only when paired with at least one `https://` URI in `List-Unsubscribe` (RFC 8058 §3.1). If `List-Unsubscribe` contains only a `mailto:` URI or an `http://` URI, one-click POST is unavailable. If a malformed message contains multiple `https://` URIs (contrary to RFC 8058 §3.1's "one HTTPS URI"), select the leftmost valid `https://` URI per RFC 2369 §2 or refuse as ambiguous; in either case never fire more than one request.

#### `List-Id` (RFC 2919 §§2, 3, 4, 6)

- **ABNF (RFC 2919 §§2–3)**:
  ```abnf
  list-id-header    = "List-ID:" [phrase] "<" list-id ">" CRLF
  list-id           = list-label "." list-id-namespace
  list-label        = dot-atom-text
  list-id-namespace = domain-name / "localhost"
  ```
- **Limits & cardinality**: `list-id` must not exceed 255 octets (RFC 2919 §2); at most one `List-Id` header per message (RFC 2919 §3); ignore any whitespace inside `<...>` (RFC 2919 §3).
- **Equality semantics (RFC 2919 §6)**:
  - Comparison is **case-insensitive** and **MUST ignore everything outside `<...>`**.
  - The optional display `phrase` before `<...>` can be freely renamed by a list owner without changing list identity (RFC 2919 §4). Storing or comparing the full `List-Id` string with the display phrase causes false mismatches when a newsletter updates its title.
  - List identifiers ending in `.localhost` are not globally unique (RFC 2919 §5).

---

### 1.2 HTTP POST Contract, Status Handling, and Redirect Policy

#### Request Contract (RFC 8058 §§3.1, 3.2, 8)

- **Method & scheme**: `POST` to the `https://` URI extracted from `List-Unsubscribe`. Never downgrade to `http://`.
- **Payload & `Content-Type`**:
  - RFC 8058 §3.2 states the POST body `SHOULD` be `multipart/form-data` (RFC 7578) or `MAY` be `application/x-www-form-urlencoded`, and §8.1–§8.2 demonstrate `application/x-www-form-urlencoded` with exact body `List-Unsubscribe=One-Click` (`Content-Length: 26`):
    ```http
    POST /unsubscribe/opaquepart HTTP/1.1
    Host: example.com
    Content-Type: application/x-www-form-urlencoded
    Content-Length: 26

    List-Unsubscribe=One-Click
    ```
  - **Interoperability note**: Google's Email Sender Guidelines (`support.google.com/a/answer/81126`) and major mailbox providers send `Content-Type: application/x-www-form-urlencoded` with body `List-Unsubscribe=One-Click`. Many custom sender handlers parse `r.FormValue("List-Unsubscribe")` or check raw body equality against `List-Unsubscribe=One-Click` and fail on `multipart/form-data` boundaries. Sending `application/x-www-form-urlencoded` with literal body `List-Unsubscribe=One-Click` is both RFC-compliant and the most interoperable format in practice.
- **No context headers (RFC 8058 §§3.1, 6)**: The request `MUST NOT` include `Cookie`, `Authorization`, `Referer`, or any user/browser headers. All recipient/list identification is carried by the opaque token inside the target HTTPS URI itself.

#### Response Status Codes and Redirect Pitfalls (RFC 8058 §3.1; RFC 9110 §15.4)

- **Expected success**: Any `2xx` status (`200 OK`, `201 Created`, `202 Accepted`, `204 No Content`). Bounded response body read/discard (e.g., drain up to a few KiB or close immediately; the client never renders response HTML).
- **RFC 8058 redirect ban**: RFC 8058 §3.1 explicitly forbids redirects on one-click endpoints:
  > "The mail sender MUST NOT return an HTTPS redirect, since redirected POST actions have historically not worked reliably, and many browsers have turned redirected HTTP POSTs into GETs."
- **Why `301`/`302`/`303` vs `307`/`308` matters in Go's `net/http`**:
  - Under RFC 9110 §§15.4.2 (`301 Moved Permanently`), 15.4.3 (`302 Found`), and 15.4.4 (`303 See Other`), user agents are permitted (for `301`/`302`) or required (for `303`) to rewrite `POST` to `GET` and drop the request body. Go's standard `net/http.Client` **automatically converts `POST` to `GET` and clears the body on `301`, `302`, and `303` before invoking `CheckRedirect`**.
  - Under RFC 9110 §§15.4.8 (`307 Temporary Redirect`) and 15.4.9 (`308 Permanent Redirect`), the client must preserve the `POST` method and body.
  - **Direct impact on Outpost's `outbound.Policy.Client()`** (`internal/outbound/provider.go:551-579`): `Policy.Client()` sets a default `CheckRedirect` that allows up to 3 hops and blocks cross-origin non-`GET`/`HEAD` redirects (`req.Method != http.MethodGet && req.Method != http.MethodHead`). If a caller reuses `Policy.Client()` without overriding `CheckRedirect`:
    1. A `301`/`302` response to an unsubscribe `POST` gets silently rewritten by `net/http` to a `GET` without `List-Unsubscribe=One-Click`—breaking RFC 8058 semantics and bypassing the cross-origin non-`GET` guard because `req.Method` is now `GET`.
    2. A malicious sender could bounce the POST target to an arbitrary third-party URL or redirect chain (amplification / SSRF probing / token leakage).
- **Recommended redirect policy for `#935`**:
  - **Primary (strict RFC 8058)**: Override `client.CheckRedirect` to return `http.ErrUseLastResponse` (zero redirects followed). Treat `3xx` as an unsupported redirect failure and fall back cleanly to `mailto:` (if present) or offer an explicit "Open unsubscribe page" browser link.
  - **Alternative (if pragmatically tolerating misconfigured `307`/`308`)**: At most 1–2 hops strictly when the previous response status was `307` or `308`, `req.Method == http.MethodPost`, `req.URL.Scheme == "https"`, the target is **same-origin** (`outbound.Origin`), and `outbound.Policy` vets the destination. Never follow `301`, `302`, `303`, cross-origin, or `http://` redirects.

---

### 1.3 Security, Spam, and Privacy Guardrails

1. **Explicit user consent (RFC 8058 §3.2)**:
   - The receiver `MUST NOT` send the POST automatically during sync, message open, prefetch, or spam scanning. Only an explicit user click triggers it.
2. **DKIM coverage of both unsubscribe headers (RFC 8058 §4; RFC 6376 §§3.5, 5.4.2)**:
   - RFC 8058 §4 mandates that the message carry at least one valid DKIM signature whose `h=` tag includes both `List-Unsubscribe` and `List-Unsubscribe-Post` (case-insensitive per RFC 6376 §3.5). If not, "the mail receiver SHOULD NOT offer a one-click unsubscribe for that message."
   - **Duplicate-header attack (RFC 6376 §5.4.2)**: DKIM signs multiple instances of a header from bottom to top. If a legitimate sender signs one `List-Unsubscribe` header (without oversigning it twice in `h=`), an attacker or intermediary could prepend a second `List-Unsubscribe` header above it without breaking the DKIM signature. Enforcing **cardinality ≤ 1** on both `List-Unsubscribe` and `List-Unsubscribe-Post` closes this bypass completely.
   - **Third-party ESP signing nuance**: RFC 8058 §4 requires at least one valid DKIM signature covering both headers—not necessarily a `From`-aligned signature. Some ESPs apply two DKIM signatures (one for the customer's `From` domain and one for the ESP's `d=` domain such as `sendgrid.net` or `mcsv.net`) where the ESP signature is the one covering `List-Unsubscribe` / `List-Unsubscribe-Post`. Correlating passing `dkim=pass` entries in the provider's trusted `Authentication-Results` header against the raw `DKIM-Signature` headers handles both first-party and ESP-signed cases without requiring live DNS TXT key lookups in Outpost.
3. **Authentication and spam-folder gating (anti-beacon defense; RFC 8058 §6)**:
   - RFC 8058 §6 notes that clicking unsubscribe signals to the mailer that the recipient address is active and read. Spammers embed fake `List-Unsubscribe` headers to harvest active-address confirmations (or probe internal endpoints via SSRF).
   - **Folder gate**: Never offer one-click unsubscribe (or send unsubscribe requests) for messages in `RoleSpam`, `RoleTrash`, `RoleDrafts`, or `RoleSent`—matching Outpost's existing `isAutoApplyEligibleFolderRole` pattern in `internal/mail/auto_apply_invites.go:38-45`.
   - **Sender authentication gate**: Gate one-click POST eligibility on both (a) `auth_sender_verified = 1` (trusted provider `Authentication-Results` DMARC pass or relaxed-aligned DKIM/SPF pass with zero fail verdicts) and (b) a verified `dkim=pass` signature covering `List-Unsubscribe` and `List-Unsubscribe-Post` (with cardinality == 1 for each). For unauthenticated mail where a user still wants to unsubscribe, avoid automatic background requests.
4. **SSRF and network isolation**:
   - Execute server-side through an `outbound.Policy{}` with empty `PrivateOrigins` and `PrivateHosts` (identical to `imageproxy.Fetcher`), enforcing public-IP-only dial-time checks (`net.Dialer.Control`) and rejecting `http://`, embedded credentials, IP literals in private/loopback/link-local/CGNAT/metadata ranges, and reserved hostnames.
   - Set tight per-request timeouts (e.g., 10–15 s total, reusing `Policy.Client()`'s 5 s dial/TLS handshake and 10 s response header timeouts) and cap response reads.
5. **Privacy**:
   - Performing the POST from the Outpost Instance hides the user's client IP, browser fingerprint, cookies, and `Referer` from the sender.
   - Use a minimal header set (`Content-Type: application/x-www-form-urlencoded`, fixed non-identifying `User-Agent`, `http.Client.Jar = nil`), and never forward any client request headers.
6. **Safe `mailto:` fallback (RFC 2369 §§3.2, 5; RFC 6068 §§3, 4, 5, 7)**:
   - When RFC 8058 one-click POST is absent (or fails) and `List-Unsubscribe` contains a `mailto:` URI:
     - **Header field allowlist (RFC 6068 §§3–4)**: Parse ONLY the recipient `to` address, `subject`, and `body` query parameters. Ignore all other `hfname` parameters (`from`, `date`, `cc`, `bcc`, `reply-to`, `in-reply-to`, `mime-version`, `content-*`, `attach`, etc.).
     - **Encoding & injection safety (RFC 6068 §5)**: Percent-decode `%20` / `%0D%0A` properly, and do **not** blindly treat `+` as space in email addresses (RFC 6068 §5 notes `+` is used for subaddressing such as `unsub+token@substack.com`). Reject/strip `\r` and `\n` in recipient addresses and `subject` to prevent RFC 5322 header injection. Restrict to a single valid recipient address (reject comma-separated multi-recipient `mailto:` targets).
     - **User confirmation (RFC 2369 §5; RFC 6068 §7)**: Both RFCs advise disclosing the decoded recipient, subject, and body to the user before sending an outbound email (which reveals the user's sending address and SMTP envelope `MAIL FROM` to the recipient).
   - **Non-one-click `https://` fallback**: If `List-Unsubscribe` has an `https://` URI *without* `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, do **not** issue a background `GET` or `POST` from the server (a `GET` may only return a confirmation form, and a `POST` is unadvertised). Offer an explicit external link (`target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"`) so the user can complete the sender's web confirmation flow if they choose.

---

### 1.4 Existing Outpost Seams (`internal/mail/` and `internal/outbound/`)

| Seam | Current Code Location | What Already Exists | Gap / Needed Extension for `#935` |
| --- | --- | --- | --- |
| **List header extraction** | `internal/mail/mime.go:58-63`, `290-396` (`ListHeaders`, `ExtractListHeaders`, `scanListHeadersFallback`) | Parses `List-Id` and `List-Unsubscribe` from full MIME or header-only blocks (capped at `maxListHeaderRunes = 2048`), with tolerant fallback scanner. Called during `ParseMIME` (`mime.go:108, 271`) and lazy backfill. | Add `ListUnsubscribePost` to `ListHeaders` & `ParsedMIME`; detect duplicate `List-Unsubscribe` / `List-Unsubscribe-Post` headers (current `h.Text`/`h.Get` and fallback only keep the first occurrence). |
| **Phase A IMAP & POP3 sync** | `internal/mail/sync.go:754`, `834-867`; `internal/mail/pop3_sync.go:474-527` | IMAP Phase A already fetches the **complete** RFC 5322 header block (`BODY.PEEK[HEADER]`) for *every* message—even outside the `Local-Copy Window` (`body_fetched = 0`). POP3 downloads full raw blobs. Both run `ParseMIME` and `ParseTrustedAuthResults`. | Zero additional IMAP round-trips needed to parse `List-Unsubscribe-Post` and DKIM header coverage on new syncs! |
| **Lazy backfill & API detail** | `internal/mail/messages.go:97-111` (`MailMessageDetail`), `373-402` (`GetMessage`) | `mail_messages.list_id` and `list_unsubscribe` added in migration `00099_mail_rules.sql`. `GetMessage` lazily reads the first 64 KiB header prefix (`readRawHeaderBlock`) from `cache/mail/` and persists via `BackfillMailMessageListHeaders`, with an in-memory negative cache (`hasNoListHeaders`). `MailMessageDetail` exposes `ListID` only. | Persist `list_unsubscribe_post` (and DKIM coverage flag if computed at ingest) + expose parsed unsubscribe capability/options on `MailMessageDetail` (never expose raw untrusted URLs without server validation). Extend lazy backfill predicate so messages with `list_unsubscribe != ''` but uninspected `list_unsubscribe_post` are backfilled too. |
| **Trusted auth & DKIM correlation** | `internal/mail/auth_results.go:35-39` (`TrustedAuthResult`), `167-270` (`ParseTrustedAuthResults`, `evaluateSenderVerified`), `493-583` (`scanRawHeaders`) | Top-to-bottom raw header scanner (`scanRawHeaders`, 1 MiB header / 64 KiB field cap). Evaluates only the single topmost `Authentication-Results` header matching `AuthservMatcherForAccount` (Gmail `mx.google.com`, M365 `*.protection.outlook.com` / bare Exchange, Fastmail `*.messagingengine.com`, iCloud, generic eTLD+1). Sets `auth_dmarc_pass` and `auth_sender_verified` (migration `00105`). | `authResEntry.props` already parses `dkim=pass` properties (`header.d`, `header.i`, `header.s`, `header.b`). Add a helper in `auth_results.go` that matches passing `dkim=pass` entries against `DKIM-Signature` headers in `headers` (already scanned!) and verifies `h=` covers both `list-unsubscribe` and `list-unsubscribe-post` while confirming single-instance cardinality. |
| **Folder eligibility gate** | `internal/mail/auto_apply_invites.go:38-45` (`isAutoApplyEligibleFolderRole`) | Rejects `RoleSpam`, `RoleTrash`, `RoleDrafts`, `RoleSent`. | Reuse the exact same role exclusion for one-click unsubscribe UI and POST endpoint. |
| **SSRF-hardened HTTP client** | `internal/outbound/provider.go:40-86` (`URL`/`RequestURL`), `135-178` (`allowedIP`), `266-278` (`dialerControl`), `537-620` (`Policy.Client`, `policyTransport.RoundTrip`); `internal/mail/imageproxy/imageproxy.go:152-219` | `outbound.Policy{}` (zero approved private origins/hosts) vets every resolved IP at dial time inside `net.Dialer.Control` (blocking loopback, RFC 1918, link-local, CGNAT `100.64.0.0/10`, cloud metadata IPs/hostnames, DNS rebinding), strips `Referer`, disables keep-alives, caps response headers at 32 KiB, and sets 5 s dial/TLS and 10 s header timeouts. | Two explicit additions required when reusing `outbound.Policy{}.Client()`: **(1)** explicitly require `u.Scheme == "https"` (since `outbound.URL` allows `http://`), and **(2)** override `CheckRedirect` to refuse redirects (`http.ErrUseLastResponse`) so `net/http` cannot downgrade `301`/`302`/`303` POSTs to `GET` or pivot across origins. |

---

### 1.5 Canonical List Identity Patterns Across Major Senders

For `#935` ("you previously unsubscribed" banner) and `#936` (Newsletters grouping), raw `List-Unsubscribe` URLs or raw `List-Id` headers cannot be compared verbatim because tokens rotate per send and display phrases drift.

| Sender / Platform | `List-Id` Behavior | `List-Unsubscribe` Pattern | `From` Behavior | Stability Notes |
| --- | --- | --- | --- | --- |
| **Substack** | Stable per publication: `"Pub Name" <pub.substack.com>` (or custom domain; sections may vary via `+section` alias or separate `List-Id`). | `<https://pub.substack.com/uns/u/<per-msg-token>>, <mailto:unsub+<token>@substack.com>` + RFC 8058 header. | `pub@substack.com` or `pub+section@substack.com` (or custom domain). | `<list-id>` token is the primary stable key; raw URL/mailto local-part rotates per message. |
| **Mailchimp** | Stable per Audience: `<audience_hex>mc list <<audience_hex>.<internal_id>.list-id.mcsv.net>`. | Per-recipient/campaign URL on `*.list-manage.com/unsubscribe?...` + `mailto:unsubscribe-mc.usX_<...>@mailin.mcsv.net` + RFC 8058 header. | Customer's own `From` domain (e.g., `newsletter@brand.com`). | `<list-id>` is stable across all campaigns for that Audience; `List-Unsubscribe` host (`list-manage.com` / `mcsv.net`) is shared across millions of unrelated senders and **must never** be used alone. |
| **SendGrid** | Optional / often absent unless set explicitly by sender via API/SMTP. | Automated Subscription Tracking injects `<https://...sendgrid.net/asm/unsubscribe/?user_id=...&data=<token>>` or custom-branded link-tracking subdomain (`links.brand.com`) + RFC 8058 header. | Customer's `From` address/domain; often multiple marketing streams share one `From` domain. | When `List-Id` is absent, pairing normalized `From` address (or `From` eTLD+1) with the `List-Unsubscribe` host + non-token path prefix avoids colliding unrelated SendGrid customers. |
| **Postmark** | Often omitted on default Broadcast Message Streams unless sender supplies it. | Broadcast streams automatically inject `<https://m1.postmarkapp.com/unsubscribe/...>` (or custom tracking domain) + RFC 8058 header. | Customer's `From` address/domain. | Same shared-ESP hazard: `m1.postmarkapp.com` is shared across all Postmark customers. Never key on `List-Unsubscribe` host alone. |
| **GitHub** | Stable per repository: `OWNER/REPO <repo.owner.github.com>` (documented in GitHub Docs). | Per-thread/notification unsubscribe token URL (`https://github.com/notifications/unsubscribe-auth/<token>`) + `mailto:unsub+...@reply.github.com`. | `notifications@github.com` for all repositories! | Crucial edge case: `From` is identical across every repo; `<list-id>` (`repo.owner.github.com`) is the *only* header distinguishing repositories. |
| **Fastmail / Gmail (as receivers)** | Uses normalized `<list-id>` (RFC 2919 §6) when present to identify and group lists (e.g., Fastmail's "Delete all from list" uses `List-Id`). | Gmail bulk sender guidelines (`support.google.com/a/answer/81126`, `14229414`) require RFC 8058 headers + DKIM for ≥5,000 msgs/day; `mailto:` alone does not satisfy one-click compliance. | Receiver-side list matching falls back to `From` address / organizational domain when `List-Id` is missing. | Confirms `<list-id>`-first, sender-scoped fallback hierarchy. |

#### Recommended Tiered Canonical List Identity Key

To avoid both false splits (token rotation, phrase edits) and false merges (shared ESP domains like `m1.postmarkapp.com`, `sendgrid.net`, `list-manage.com`, or shared `notifications@github.com`):

1. **Tier 1 — Normalized `List-Id` token** (preferred whenever present and non-`.localhost` or with sufficient entropy):
   - Extract the angle-bracketed `<list-id>` token, strip any internal whitespace, lowercase (`list_id:<token>`). Ignore the display phrase (RFC 2919 §6).
   - Handles Substack, Mailchimp, GitHub, Mailman, Google Groups, and standards-compliant newsletters cleanly, even when `From` changes or `notifications@github.com` is shared.
2. **Tier 2 — Sender-scoped `List-Unsubscribe` target** (when `List-Id` is absent):
   - Combine lowercased `From` address (or `From` domain if `From` local-part rotates, e.g., `bounce+...` — though `From` rarely rotates) with the normalized unsubscribe authority:
     - For `https://`: `from_domain + unsub_host` (never `unsub_host` alone, so shared ESPs like `m1.postmarkapp.com` or `sendgrid.net` stay scoped to the merchant's `From` domain!).
     - For `mailto:`: `from_domain + mailto_domain` (strip `+tag` / opaque local-part tokens like `unsub+abc123@substack.com` or `unsubscribe-mc.us1_...@mailin.mcsv.net`).
3. **Tier 3 — Normalized `From` address** (final fallback for messages with `List-Unsubscribe` whose host/path is opaque and lacks `List-Id`):
   - Lowercased `from_address` (excluding generic free-mail/noreply collisions only when needed, though any message carrying `List-Unsubscribe` is already a list sender).

---

## Part 2: Schema.org Order & Invoice Email Markup

### 2.1 Primary-Source Specifications (Schema.org & Google Email Markup)

Google's Gmail Email Markup (`developers.google.com/workspace/gmail/markup/`) and Schema.org (`schema.org`) define four primary types relevant to transactional mail, embedded via **JSON-LD** (`<script type="application/ld+json">`, preferred by Google) or **Microdata** (`itemscope` / `itemtype` / `itemprop` attributes on HTML elements and `<meta>`/`<link>` tags).

#### Receipt-Positive Types

1. **`Order`** (`https://schema.org/Order`; Google Email Markup: `developers.google.com/workspace/gmail/markup/reference/order`)
   - **Role**: Order confirmations and purchase receipts.
   - **High-signal properties**:
     - `orderNumber` (Text), `confirmationNumber` (Text)
     - `merchant` (Gmail legacy/standard alias) or `seller` (Schema.org `Organization` / `Person`)
     - `price`, `priceCurrency`, `discount`, `discountCurrency`
     - `orderDate` (Date/DateTime), `orderStatus` (`OrderProcessing`, `OrderDelivered`, `OrderInTransit`, `OrderPickupAvailable`, `OrderPaymentDue`, `OrderCancelled`, `OrderReturned`, `OrderProblem`)
     - `acceptedOffer` (`Offer` with `itemOffered: Product`, `price`, `priceCurrency`, `eligibleQuantity`) or `orderedItem` (`OrderItem` / `Product` / `Service`)
     - `partOfInvoice` (`Invoice`), `orderDelivery` (`ParcelDelivery`), `paymentMethod`
   - **JSON-LD example**:
     ```html
     <script type="application/ld+json">
     {
       "@context": "http://schema.org",
       "@type": "Order",
       "merchant": { "@type": "Organization", "name": "Example Store" },
       "orderNumber": "W123456789",
       "priceCurrency": "USD",
       "price": "49.99",
       "acceptedOffer": {
         "@type": "Offer",
         "itemOffered": { "@type": "Product", "name": "Wireless Headphones" },
         "price": "49.99",
         "priceCurrency": "USD",
         "eligibleQuantity": { "@type": "QuantitativeValue", "value": "1" }
       }
     }
     </script>
     ```
   - **Microdata example** (note `<meta itemprop="..." content="...">` inside `<body>` or `<div>` — very common in real receipts from Amazon, Shopify, Uber, Stripe-adjacent merchants):
     ```html
     <div itemscope itemtype="http://schema.org/Order">
       <div itemprop="merchant" itemscope itemtype="http://schema.org/Organization">
         <meta itemprop="name" content="Example Store"/>
       </div>
       <meta itemprop="orderNumber" content="W123456789"/>
       <meta itemprop="priceCurrency" content="USD"/>
       <meta itemprop="price" content="49.99"/>
     </div>
     ```

2. **`Invoice`** (`https://schema.org/Invoice`; Google Email Markup: `developers.google.com/workspace/gmail/markup/reference/invoice`)
   - **Role**: Bills, statements, subscription renewal invoices, and payment confirmations.
   - **High-signal properties**:
     - `totalPaymentDue` (`PriceSpecification` or `MonetaryAmount` with `price` / `value` and `priceCurrency` / `currency`), `minimumPaymentDue`
     - `paymentDueDate` (Schema.org) / `paymentDue` (legacy Gmail reference example)
     - `paymentStatus` (`PaymentComplete`, `PaymentDue`, `PaymentAutomaticallyApplied`, `PaymentPastDue`, `PaymentDeclined`)
     - `confirmationNumber`, `accountId`, `billingPeriod`
     - `provider` or `broker` (`Organization` / `Person`), `referencesOrder` (`Order`)

#### Secondary / Contextual Types (Handle Carefully in `#938`)

3. **`ParcelDelivery`** (`https://schema.org/ParcelDelivery`; Google Email Markup: `developers.google.com/workspace/gmail/markup/reference/parcel-delivery`)
   - **Role**: Shipping and package tracking notifications (`carrier`/`provider`, `trackingNumber`, `trackingUrl`, `itemShipped`, `deliveryAddress`, `expectedArrivalFrom`/`expectedArrivalUntil`, `partOfOrder`).
   - **Classifier implication**: Shipping updates frequently embed `partOfOrder: { "@type": "Order", "orderNumber": "...", "merchant": ... }` **without** any price or payment data. If `#938` wants `Receipts` to hold purchase/billing records rather than every "Out for delivery" alert, score standalone `ParcelDelivery` (and `Order` nested only inside `ParcelDelivery.partOfOrder` without `price`/`totalPaymentDue`) lower than top-level `Order` or `Invoice`—or treat `ParcelDelivery` as a separate/weak signal unless paired with monetary/receipt cues.

4. **`EmailMessage`** (`https://schema.org/EmailMessage`; Google Go-to Actions: `developers.google.com/workspace/gmail/markup/reference/go-to-action`)
   - **Role**: Generic wrapper for inbox action buttons (`potentialAction`: `ViewAction`, `ConfirmAction`, `SaveAction`, `RsvpAction`). Used across GitHub PR alerts, Google Docs shares, account verification emails, and newsletters.
   - **Classifier implication**: **Never** score `@type: "EmailMessage"` by itself as a receipt. Only traverse into nested `about` / `mainEntity` if those contain an `Order` or `Invoice` object.

---

### 2.2 Outpost HTML Ingestion and Sanitization Pipeline (`internal/mail/`)

Schema.org markup is completely removed by **both** of Outpost's HTML cleaning paths, so receipt classification **must** inspect raw MIME HTML before sanitization.

| Pipeline Stage | Code Location | What Survives | What Is Destroyed |
| --- | --- | --- | --- |
| **Raw MIME blob storage** | `internal/mail/blobstore.go`, `internal/mail/sync.go:827`, `internal/mail/pop3_sync.go:466` | Full unmodified RFC 5322 bytes (`raw_blob_sha256` on `mail_messages`) for all POP3 messages and IMAP messages inside the `Local-Copy Window` (`body_fetched = 1`). | Nothing—both JSON-LD and Microdata are intact. |
| **MIME ingestion (`ParseMIME`)** | `internal/mail/mime.go:97-225` | Decodes the first inline `text/html` part into UTF-8 (`bodyBytes` at line 115 for single-part HTML; `htmlFallback` at lines 185–189 for multipart, capped at `maxMIMEPartBytes = 8 MiB`). | `htmlFallback` is currently discarded after `ParseMIME` returns (only `HasHTML` and `TextBody` are kept on `ParsedMIME`). |
| **HTML-to-plain-text extraction** | `internal/mail/mime_html_text.go:52-123` (`extractHTMLTextBody`) + `internal/mail/compose_html.go:41-48` (`composeDropped`) | Visible body text and `<a href>` text for `mail_messages.text_body`, FTS5, embeddings, and `Mail Rule` body matching. | `composeDropped` drops `atom.Script`, `atom.Head`, `atom.Meta`, `atom.Link` with all children; `copyHTMLTextNode` drops all attributes except `href`. **Destroys both JSON-LD and Microdata.** |
| **Display HTML sanitization** | `internal/mail/message_html.go:113-167` (`sanitizeMessageHTML`) -> `internal/mail/mailhtml/sanitize.go:66-403` (`mailhtml.Sanitize`) | Safe formatting elements, allowlisted CSS, and rewritten `cid:` / proxied remote images for the reader `iframe`. | `dropWithContent` (`sanitize.go:365-372`) drops `script` and `meta` with all content; `element()` (`sanitize.go:175-181`) drops `link`; `<head>` keeps only `<style>` (`sanitize.go:137-140`); `globalAttrs`/`elementAttrs` (`sanitize.go:377-403`) strip `itemscope`, `itemtype`, `itemprop`, `itemid`, `itemref`, and `content`. **Destroys both JSON-LD and Microdata.** |
| **`search_all_mail` archive backfill** | `internal/mail/search_archive_backfill.go:1855-2025` (`planArchiveBodyFetch`) | Stores only `text_body` (`archived_text = 1`, `body_fetched = 0`, zero `cache/mail/` blob writes). | Prefers `text/plain` over `text/html` (never downloads HTML when `text/plain` exists); for HTML-only mail, discards raw HTML immediately after `extractHTMLTextBody`. |

#### Recommended Extraction Seams for `#938`

1. **Ingest time (zero extra MIME parse)**: Extract compact schema.org receipt signals directly from the already-decoded `text/html` string inside `ParseMIME` (`internal/mail/mime.go:117-120` and `185-189`), returning a small summary struct on `ParsedMIME` (e.g., detected receipt schema kind, order/invoice presence, whether `price`/`totalPaymentDue` is present). Runs automatically across IMAP Phase A (`sync.go:834`), POP3 (`pop3_sync.go:525`), and on-demand `EnsureMessageBody` (`local_copy.go:141`).
2. **Existing cached mail backfill**: Reuse `findHTMLBody(raw)` (`internal/mail/message_html.go:244`—already used by `GetCalendarSuggestion` in `internal/mail/calendar_suggestion.go:58`) inside a bounded, cursor-based, lease-renewing maintenance job modeled directly on `internal/mail/html_backfill.go` (`runHTMLTextBackfillJob`), scanning only rows with `body_fetched = 1` and `has_html = 1`.
3. **Messages outside the `Local-Copy Window` (`body_fetched = 0`)**: Do **not** fetch HTML over IMAP solely for receipt scoring; score using available header/metadata signals (`subject`, `from_address`, `body_structure_json` PDF attachment names, and `text_body` if `archived_text = 1`), and re-score with schema.org markup whenever a message is later hydrated via `EnsureMessageBody` or background prefetch.

---

### 2.3 Practical Parsing Pitfalls and Non-Receipt False Positives

#### JSON-LD & Microdata Parsing Edge Cases

- **Multiple container shapes (W3C JSON-LD 1.1; Google Email Markup)**:
  - Single object: `{ "@context": "...", "@type": "Order", ... }`
  - Top-level JSON array: `[ { "@type": "Organization", ... }, { "@type": "Order", ... } ]` (Google's own Promotions Tab documentation shows top-level arrays as the standard pattern!)
  - `@graph` container: `{ "@context": "https://schema.org", "@graph": [ { "@type": "Organization", ... }, { "@type": "Order", ... } ] }`
  - Multiple `<script type="application/ld+json">` tags in the same email (in `<head>`, `<body>`, or both).
  - `@type` as a JSON array: `"@type": ["Order", "Thing"]`.
- **Namespace / prefix variations**:
  - `@context` may be `"http://schema.org"`, `"http://schema.org/"`, `"https://schema.org"`, `"https://schema.org/"`, `"http://www.schema.org"`, an array `["https://schema.org", ...]`, or an object `{"@vocab": "https://schema.org/"}`.
  - `@type` may be bare (`"Order"`), prefixed (`"schema:Order"`), or a full IRI (`"http://schema.org/Order"`, `"https://schema.org/Order"`).
  - Microdata `itemtype` accepts space-separated URLs (`itemtype="http://schema.org/Order https://example.com/CustomOrder"`), and uses either `http://` or `https://` (sometimes with `www.`). Normalize by lowercasing scheme/host, stripping `www.`, and matching the canonical path suffix (`/order`, `/invoice`, `/parceldelivery`).
- **`<script>` `type` attribute variations**: Match `application/ld+json` case-insensitively after stripping media-type parameters (e.g., `application/ld+json; charset=utf-8`).
- **Malformed JSON-LD in real emails**:
  - Template engines frequently emit unescaped literal newlines/tabs inside JSON strings, trailing commas before `}` or `]`, HTML comments/CDATA wrappers (`<!-- ... -->`, `//<![CDATA[ ... //]]>`), or HTML-escaped quotes (`&quot;`) inside `<script>` bodies.
  - Strategy: Attempt strict `encoding/json` first; on syntax error, run one lightweight cleanup pass (strip CDATA/comment wrappers, escape raw control chars inside strings, strip trailing commas) and retry once. Never panic or stall ingest on broken JSON.
- **Resource bounds (DoS safety)**:
  - Cap raw HTML scanned for schema markup (e.g., 512 KiB, matching `maxSuggestionHTMLBytes` in `internal/mail/calendar_suggestion.go:26`), cap `<script type="application/ld+json">` blocks scanned per message (e.g., 8 blocks, 64 KiB per block), and bound JSON/DOM recursion depth (e.g., 32).

#### Non-Receipt Schemas That Must NOT Score as Receipts

Marketing emails increasingly embed Schema.org JSON-LD specifically for **Gmail Promotions Tab Annotations** (`developers.google.com/workspace/gmail/promotab/overview`, `promotab/reference`). A naive check for "has JSON-LD with `schema.org` and `price`" will misclassify promotions as receipts.

| Schema.org / Gmail Type | Where It Appears | Why It Is a Trap / How `#938` Should Handle It |
| --- | --- | --- |
| **`PromotionCard`** | Gmail Promotions Tab single-image previews & product carousels | **Carries `price`, `priceCurrency`, `discountValue`, and `headline`!** Explicitly ignore (or treat as a **negative/promo signal**). |
| **`DiscountOffer`** / **`DealBadge`** | Gmail Promotions Tab deal badges & coupon cards | Carries `discountCode`, `description` ("20% off"), `availabilityEnds`, `offerPageUrl`. Explicitly ignore (or treat as a **negative/promo signal**). |
| **`Organization`** | Gmail Promotions Tab sender logo annotations & newsletter headers | Embedded in bulk marketing emails purely to show a brand logo. Never score as a receipt. |
| **Top-level `Offer` / `AggregateOffer` / `Product`** | Marketing blasts, price-drop alerts, wishlists, abandoned-cart emails | Contains `price` and `priceCurrency` without a completed purchase. Only count `Offer` when nested inside a verified `Order.acceptedOffer`. |
| **`EmailMessage`** | Go-to / One-click actions (`ViewAction`, `ConfirmAction`) | Generic container used by GitHub, Google Drive, password resets, newsletters. Never score on `EmailMessage` alone; inspect nested `about`/`mainEntity` only. |
| **`EventReservation`, `FlightReservation`, `LodgingReservation`, `RentalCarReservation`, `FoodEstablishmentReservation`, `TrainReservation`, `BusReservation`** | Travel & ticket confirmations | Distinct from `Order`/`Invoice`. Sometimes carry `totalPrice`, often free RSVPs (calendar/dinner reservations). Decide explicitly in `#938` whether paid reservations belong in Receipts or stay excluded; do not lump them unconditionally with `Order`/`Invoice`. |
| **`Order` with `OrderCancelled` / `OrderReturned` / `OrderProblem`** | Cancellation, refund, or delivery-issue notices | Still transaction-related (often wanted in Receipts for returns/refunds), whereas an `Order` nested solely inside `ParcelDelivery.partOfOrder` with no price/total is usually a shipping update rather than a payment receipt. |

---

## Primary Sources

- **RFC 8058** — Levine, J. & Herkula, T., *Signaling One-Click Functionality for List Email Headers* (January 2017): https://www.rfc-editor.org/rfc/rfc8058
- **RFC 2369** — Neufeld, G. & Baer, J., *The Use of URLs as Meta-Syntax for Core Mail List Commands and their Transport through Message Header Fields* (July 1998): https://www.rfc-editor.org/rfc/rfc2369
- **RFC 2919** — Chandhok, R. & Wenger, G., *List-Id: A Structured Field and Namespace for the Identification of Mailing Lists* (March 2001): https://www.rfc-editor.org/rfc/rfc2919
- **RFC 6376** — Crocker, D., Hansen, T., & Kucherawy, M., *DomainKeys Identified Mail (DKIM) Signatures* (September 2011): https://www.rfc-editor.org/rfc/rfc6376
- **RFC 6068** — Duerst, M., Masinter, L., & Zawinski, J., *The 'mailto' URI Scheme* (October 2010): https://www.rfc-editor.org/rfc/rfc6068
- **RFC 9110** — Fielding, R., Nottingham, M., & Reschke, J., *HTTP Semantics* §§15.4.2–15.4.9 (June 2022): https://www.rfc-editor.org/rfc/rfc9110
- **Google Email Sender Guidelines & FAQ**: https://support.google.com/a/answer/81126 and https://support.google.com/a/answer/14229414
- **GitHub Docs — Configuring Email Notifications (Headers)**: https://docs.github.com/en/account-and-profile/managing-subscriptions-and-notifications-on-github/setting-up-notifications/about-notifications
- **Schema.org Specifications**: https://schema.org/Order, https://schema.org/Invoice, https://schema.org/ParcelDelivery, https://schema.org/EmailMessage
- **Google Workspace — Gmail Email Markup**:
  - Order: https://developers.google.com/workspace/gmail/markup/reference/order
  - Invoice: https://developers.google.com/workspace/gmail/markup/reference/invoice
  - ParcelDelivery: https://developers.google.com/workspace/gmail/markup/reference/parcel-delivery
  - Go-to Actions (`EmailMessage`): https://developers.google.com/workspace/gmail/markup/reference/go-to-action
- **Google Workspace — Gmail Promotions Tab Annotations**: https://developers.google.com/workspace/gmail/promotab/overview and https://developers.google.com/workspace/gmail/promotab/reference
- **W3C JSON-LD 1.1**: https://www.w3.org/TR/json-ld11/
- **Outpost Codebase**:
  - `internal/mail/mime.go` (`ParseMIME`, `ExtractListHeaders`, `ListHeaders`)
  - `internal/mail/auth_results.go` (`ParseTrustedAuthResults`, `AuthservMatcherForAccount`, `scanRawHeaders`)
  - `internal/mail/auto_apply_invites.go` (`isAutoApplyEligibleFolderRole`)
  - `internal/mail/messages.go` (`MailMessageDetail`, `GetMessage` lazy header backfill)
  - `internal/mail/sync.go` & `internal/mail/pop3_sync.go` (Phase A `BODY.PEEK[HEADER]` & POP3 ingest)
  - `internal/outbound/provider.go` & `internal/mail/imageproxy/imageproxy.go` (`outbound.Policy`, `net.Dialer.Control`, `policyTransport.RoundTrip`)
  - `internal/mail/mailhtml/sanitize.go`, `internal/mail/message_html.go`, `internal/mail/mime_html_text.go`, `internal/mail/compose_html.go`, `internal/mail/html_backfill.go`, `internal/mail/search_archive_backfill.go`, `internal/mail/calendar_suggestion.go`
