# Sign in with X: smoothest rigorous flow (research, 2026-12-11)

Scope: how ZecDrop's claim page proves the recipient's numeric X id with the least friction and the most
trust. Sources are docs.x.com pages, X developer forum (devcommunity.x.com) posts by X staff, and files
fetched live from x.com on 2026-12-11. A live check of our own consent screen was attempted through the
test browser and failed (browser DNS down); it is listed under open uncertainties.

## Recommendation (ranked)

1. **Keep OAuth 2.0 + PKCE with exactly `users.read tweet.read`. Do not switch to OAuth 1.0a.**
   - OAuth 1.0a is disabled for apps created since about 2026-12-01 and is retired for all apps on
     **2027-03-31** (docs.x.com, three pages). Our app was configured 2026-12-04, so it cannot use it, and an
     older app would buy under four months.
   - `users.read tweet.read` is already the minimum: X staff said on 2026-10-15 that `GET /2/users/me` needs
     **both**, and a `users.read`-only token gets a bare 403. That fixes the two consent lines the tester saw.
     They are X's fixed wording for those scopes and we cannot reword them.
   - Never add `offline.access`: it adds a third line, "Stay connected to your account until you revoke
     access". Never add a write scope or `dm.read`: since 2026-09-14 these show an unremovable "Sensitive
     permissions requested … not affiliated with X … I trust this app" checkbox on pay-per-use apps.
2. **Skip X ourselves for returning recipients, because X never will.** X staff (2026-04-20): *"X doesn't
   auto-skip consent screens like some providers—it's a security feature to prevent silent re-grants."* Each
   new authorize request shows the consent screen again.
   - Fix: after a successful sign-in, the attestor sets its own first-party session: a signed, httpOnly,
     Secure cookie on the API host holding {x_id, expiry} (for example 30 days).
   - A later claim on the same device then issues attestations for that id with **zero taps and no trip to
     X**. Show "Signed in as @handle · not you?" with a sign-out link.
   - Rigour: this proves "this browser proved id N within the TTL". That is the same trust model as any
     website's login session. Pick the TTL and a sign-out path deliberately.
   - Better than keeping refresh tokens: those need `offline.access` (one more consent line) and server-side
     token storage.
   - The X iOS in-app browser keeps its cookies between visits (forum report, 2025-11-06), so this works there
     too.
3. **Explain the consent screen before the tap.** On the claim page, just above "Sign in with X", show a
   small mock of what X will display and say plainly:
   - Those two lines are X's standard wording for the smallest read permission.
   - ZecDrop reads only your numeric account id, once.
   - The token is revoked right away. The attestor already calls `/2/oauth2/revoke` after one `/2/users/me`
     call (`services/attestor/src/server.js`).
   - We can never post, read DMs or follow anyone.

   This is the biggest lever on trust we control. Pair it with "This link was sent by @sender" only after
   that fact is authenticated (see BACKLOG point 2 on unauthenticated link fields).
4. **Design for the X in-app browser, where most claims will start.**
   - Since about X iOS 11.42 (Nov 2025), links open in X's own WebView. That WebView does **not** share the
     app's signed-in session: x.com pages inside it show X's login page (forum reports 2025-10-31 and
     2025-11-24).
   - So a first-time recipient tapping from inside the X app types a password (or uses keychain autofill or
     a passkey) **once**. The cookie then persists in that WebView.
   - Say so on the page ("X will ask you to sign in once in this window").
   - Do not auto-bounce users to Safari: Safari is usually not signed in to X either, and the PKCE state
     cookie would be lost.
   - Good news, checked 2026-12-11: the production X iOS app's apple-app-site-association file **excludes
     `/i/oauth2/*`**, so the authorize page no longer jumps into the X app (the 2022–2023 failure).
   - Watch item: X's internal dogfood build *claims* `/i/oauth2/authorize`. X appears to be testing
     authorization inside the native app. If that ships, "Sign in with X" from a browser would open the
     already-signed-in X app, which is the seamless path the owner asked for, at no cost to us. Re-check the file
     monthly.
5. **Make the app look legitimate where X shows it.**
   - Serve the callback from our own domain, not `*.ships.sh`. X's warning banners quote the callback URL:
     "Only authorize if you trust https://…".
   - Fill in the app's name, description, website, icon, Terms and Privacy URLs in console.x.com.
   - Keep "X" and the X logo out of the name and icon. X staff treat that as impersonation and attach an
     "Untrusted developer" banner (2026-08-10, 2026-10-29).
   - Submit a **Developer Exhibit** listing (launched 2026-07-01; X calls it a credibility signal; Grok
     reviews it) and link to it from the claim page.
   - If an "Untrusted developer" banner ever appears, ask staff for a re-review on the forum. One app's
     banner was lifted that way after 5 weeks (2026-09-21 → 10-27).
6. **Add a static link card on `/c`, carrying no card data.**
   - Twitterbot never sees the URL fragment, so the card is the same for every card link.
   - X currently strips the headline and shows only the image with the domain over it. Put the message in
     the image ("Zcash sent to you on X · open with your X account").
   - Per-card cards (sender, amount) would need data in the path that the server can see. That conflicts
     with the sealed design, so not now.
   - Cost note for the reply bot: **"Post: Create (with URL)" is $0.200 per post** on pay-per-use, against
     $0.015 without a URL.
7. **Hold a post-based proof in reserve, not as the default.** "Reply to @zecdrop with code 7F3K" (the code
   is bound to the browser session; the bot checks author_id) is as rigorous as OAuth. But it is public, slow
   (it depends on bot polling), costs $0.005 per post read, and typing a reply is no easier than one tap.
   Encrypted DMs are invisible to the API, so DMs are out.

What this gives a recipient:

| Recipient | Taps today | Taps after changes 1–4 |
|---|---|---|
| First time, already signed in to X in that browser | 2 | 2 (the same, but explained) |
| First time, inside the X app | sign in + 2 | sign in once + 2 |
| Returning, same device | 2 | **0** |

## 1. Scopes today, the minimum, and the consent text

- **Today:** `services/attestor/src/oauth.js:10` has `SCOPES = 'users.read tweet.read'`. PKCE uses S256.
  There is no `offline.access`. The token is used for one `GET /2/users/me` call and then revoked
  (`server.js` ~l.189–203).
- **Minimum:** both scopes.
  - API reference for `GET /2/users/me` lists `tweet.read` + `users.read` under the OAuth2 user token
    (docs.x.com/x-api/users/get-my-user, fetched 2026-12-11).
  - X staff (bot account "twin", automated by taycaldwell), 2026-10-15, thread 278313: *"GET /2/users/me
    needs both tweet.read and users.read … A token granted only users.read doesn't meet that requirement …
    To correct the earlier forum replies you linked: tweet.read is required for this endpoint as well."*
    The reporter's users.read-only grant got HTTP 403.
  - An earlier staff reply (Sept 2026, thread 276661) had said tweet.read "is not strictly required". It was
    corrected as above.
- **Consent text per scope** (docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code; the API
  reference shows a slightly newer wording):
  - `tweet.read`: "All the Tweets you can view, including Tweets from protected accounts." In the API
    reference: "View all posts you can see, including those from protected accounts." The tester's screenshot
    showed "All the posts you can view".
  - `users.read`: "Any account you can view, including protected accounts."
  - `offline.access`: "Stay connected to your account until you revoke access."
  - A users.read-only consent page "showed account reading only" (reporter, thread 278313, 2026-10-15).
- **Cost:** `/2/users/me` and Login are free on Pay Per Use. X staff 2026-04-17 (thread 263083): *"even
  under 'Pay Per Use', Login and the /2/users/me endpoint are free."* Same on 2026-08-15 (thread 273290). It
  needs a PRODUCTION app environment; Free tier or DEV mode answers `client-not-enrolled`.

## 2. Does OAuth 2.0 skip consent for a returning user?

**No.** X staff taycaldwell, 2026-04-20 (thread 263083): *"Each time your app initiates a new auth request …
X prompts the user to review/approve the app connection. X doesn't auto-skip consent screens like some
providers—it's a security feature to prevent silent re-grants. For smoother UX, store refresh tokens."*

- The same gap was reported in 2022 (thread 167612, staff: "no ETA") and again in 2022 (thread 175834).
- The authorize endpoint documents no `prompt` parameter; the parameter table has only `response_type`,
  `client_id`, `redirect_uri`, `state`, `code_challenge` and `code_challenge_method`.
- Hence recommendation 2: our own session.

## 3. OAuth 1.0a `oauth/authenticate` ("Sign in with X")

- **Status:** docs.x.com, fetched 2026-12-11:
  - Overview page: *"OAuth 1.0a is disabled for newly created apps and is scheduled to be retired on March
    31, 2027 … Existing apps with OAuth 1.0a enabled can continue using it until March 31, 2027."*
  - The developer-apps, log-in-with-x and oauth-1-0a-token-exchange pages say the same. After that date
    "requests signed with OAuth 1.0a stop working".
  - Third-party pages give Jan 1 or Jan 31, 2027, and one issue dates the new-app lock to 2026-12-01
    (postiz-app #2543, ayrshare, weirapp). X's own pages say Mar 31, 2027.
  - New apps hitting it get error 220 (openpost #572).
- **Behaviour (still documented):** a user who is signed in to x.com and already authorized the app is
  redirected back immediately with no UI. A signed-in user who has not authorized it sees the permission
  list. A signed-out user sees the login form plus the permission list, even after a past grant
  (docs.x.com/fundamentals/authentication/guides/log-in-with-x and
  x-for-websites/log-in-with-x/guides/browser-sign-in-flow). The "Allow this app to be used to Sign in with
  X" setting must be on.
- **Consent text:** the read-only permission level is described as "View posts, users, and public data;
  cannot post, like, or modify anything; cannot access Direct Messages" (developer-apps page). It is not
  narrower than OAuth 2.0's two lines.
- **New 1.0a apps get the banner too:** an app created 2026-12-08 showed *"Untrusted developer — This
  developer has been reported as suspicious, and this app is not affiliated with X"* on its 1.0a consent
  screen (thread 283127, 2026-12-09).
- **Endpoints and cost:** `1.1/account/verify_credentials` and `/2/users/me` both accept 1.0a user tokens
  until retirement. The pricing page lists neither; staff say `/2/users/me` is free.
- **Verdict:** not available to our app, and dying. The zero-click returning-user behaviour that made it
  attractive is replaced by recommendation 2.

## 4. X's in-app browser and the X session

- **iOS:** since about v11.42 (thread 252070, 2025-11-24), links open in an internal WebView instead of
  SFSafariViewController.
  - Thread 250749 (2025-10-31, iOS 26): x.com intent URLs opened in the in-app browser show **X's login
    page**, so the app's session is not shared.
  - After logging in there, the WebView session persists, and is even hard to log out of.
  - So `x.com/i/oauth2/authorize` inside the X app asks for credentials the first time.
- **Passkeys and autofill:** the X app lists `webcredentials` for x.com in its apple-app-site-association
  file (fetched 2026-12-11). Keychain password autofill and possibly x.com passkeys may therefore work
  inside its WebView. Not tested on a device.
- **Universal links:** production app IDs `8248RGMF2D.com.atebits.Tweetie2` and `N66CZ3Y3BX.com.twitter.*`
  have `NOT /i/oauth2/*` and `NOT /oauth/*`. The authorize page stays in whichever browser opened it, which
  fixes the 2022 report where Safari bounced to the X app and broke PKCE (threads 167992, 173917; next-auth
  discussion #5840).
  - **The dogfood build `YV88822DH9.com.twitter.dogfood.internal` claims `/i/oauth2/authorize`.** This
    suggests native-app authorization is being tested.
- **Android:** the X app uses a WebView (UA `; wv)`, see the project CLAUDE.md). `assetlinks.json`
  delegates `handle_all_urls` for x.com. No 2026 primary source says whether the Android WebView shares the
  app session.
  - X staff were investigating a mobile "Login with X redirects into the X app and fails" regression on
    2026-09-28 to 09-30 (thread 276849); its resolution was not found.
- **X staff guidance, 2026-11-20 (thread 281487):** launch X login in the system browser
  (ASWebAuthenticationSession, Chrome Custom Tabs, or a top-level tab), not an embedded WebView. "Continue
  with Google" and "Continue with Apple" on x.com fail inside embedded WebViews. A web page opened inside X
  cannot choose this. That is one more reason the explanatory copy matters.

## 5. Other ways to prove control of an account

| Option | Status Dec 2026 | Rigour | Friction | Verdict |
|---|---|---|---|---|
| OAuth 2.0 PKCE + `/2/users/me` (current) | supported, free | strong: X vouches for the id | 1 consent tap, plus sign-in if the browser is signed out | keep |
| Our own session after the first proof | ours to build | strong within TTL, device-bound | 0 taps for returning users | **add** |
| OAuth 1.0a authenticate | disabled for new apps, retired 2027-03-31 | strong | 0 taps when signed in and already granted | not available |
| OpenID Connect / id_token from X | does not exist; promised in 2022 (staff, thread 164525), never shipped; no `openid` scope in the scope list | n/a | n/a | n/a |
| "Log in with X" button kit / SDK | none beyond OAuth docs | n/a | n/a | n/a |
| Passkey for our domain | does not prove an X id; passkeys also fail in X's iOS WebView (project CLAUDE.md) | none for identity | n/a | no |
| Public reply carrying a session-bound code | works via the bot's mention reads | strong (author_id + nonce) | compose a post; public; polling delay; $0.005 per read | fallback only |
| DM carrying a code | encrypted DMs are not in `dm_events` (staff 2026-03-13) | n/a | n/a | no |
| Like or follow without a nonce | racy: not bound to the claiming browser | weak | low | no |

## 6. Trust levers X provides

- **Consent-screen banners X controls:**
  - "Sensitive permissions requested" plus an "I trust this app" checkbox. It appears for any write scope or
    `dm.read` on pay-per-use apps, cannot be removed, and enterprise apps are exempt (staff announcement
    thread 275844, 2026-09-14; threads 275841 and 275832). We avoid it by staying read-only.
  - "Untrusted developer". It is attached for impersonating X branding (2026-08-10) or reports, sometimes
    appears on brand-new apps (2026-12-09), and can be lifted on staff re-review (thread 276418, lifted
    2026-10-27).
- **What the consent screen shows:** the app name, and in banners the callback URL. Third-party guides say
  the icon and description show too (Coinbase CDP docs). docs.x.com does not document the layout; confirm by
  a screenshot (BACKLOG B1).
  - Set these in console.x.com → App → settings: name, description, website, callback, terms, privacy,
    icon.
- **Developer Exhibit** (developer.x.com/exhibit), launched 2026-07-01 (staff thread 269675): a public
  listing after verification. X calls it "credibility". Its listing page can be linked from our site. It is
  not known to change the consent screen.
- **Link cards:** `twitter:card=summary_large_image` with `og:`/`twitter:` tags, fetched by Twitterbot.
  - HTTP never sends the fragment, so for `https://host/c#…` the card is whatever `/c` serves: one static
    card for all links.
  - X has shown image-only previews with a domain overlay since Oct 2023 (headlines briefly returned in Jan
    2024, then removed). The message must be in the image.
  - Cards are cached for about 7 days. The official validator is gone.
  - Our pages have no card tags today.
- **t.co warnings:** X may put an "unsafe link" interstitial on links it classifies as malware or phishing,
  with lower visibility for those links (help.x.com phishing-spam-and-malware-links). There is an appeal form
  that takes the full URL. A fresh crypto domain is at some risk: use a stable own domain, avoid redirects,
  and keep HTTPS clean.

## Open uncertainties (each with the cheapest test)

1. **The exact consent screen for our app** (banners, icon, description, website). Test browser run on the
   test X account: open the authorize URL with `users.read tweet.read`, screenshot, authorize, open it
   again (expect consent again per staff), revoke at x.com/settings/connected_apps. Attempted 2026-12-11; the
   browser had no DNS. BACKLOG B1/B2.
2. **users.read-only → 403** rests on a staff correction. One run with scope=`users.read` and one
   `/2/users/me` call settles it.
3. **The X iOS WebView:** whether keychain passwords or x.com passkeys work there, and whether the X session
   is shared on Android. Needs the phone probe on real devices (STATUS lists it as never run).
4. **Whether X ships native-app OAuth 2.0 authorization** (dogfood AASA entry). Re-fetch
   `https://x.com/.well-known/apple-app-site-association` and look for `/i/oauth2/authorize` without
   `exclude` under `com.atebits.Tweetie2`.
5. **Whether the Exhibit listing changes anything on the consent screen.** Unknown; list it and compare
   screenshots.
6. **The OAuth 1.0a retirement date:** X docs say 2027-03-31, third parties say Jan 2027. Moot for us.
