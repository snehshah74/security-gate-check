# Stage 1 gate check

A forward-deployed onboarding agent for an AI security operations platform. It covers the step before the platform can do anything for a new customer: getting the customer's log sources connected, normalized and arriving complete and on time, then making the go-live call.

The customer sends three things:

- **A source inventory:** each SIEM, EDR, identity, cloud, email, firewall or VPN source, how it connects, the credential and scopes granted, expected and observed daily volume, and an owner.
- **Sample events:** one JSON event per line, tagged with its source.
- **Kickoff notes:** what they want detected, what should be automated, who the VIPs are, the gate date.

You get back:

- **The gate call:** GO or NO-GO, with what stops each source, sorted into the four blockers a delivery lead names: missing credential, broken parser, timestamp or schema issue, incomplete or late data.
- **A source checklist** with the fix and owner for every issue (CSV download).
- **Detection coverage:** each detection the notes ask for, and whether a ready source maps every field it needs.
- **Response permissions:** each automation the notes ask for, and the write scope it still needs.
- **Environment context:** VIP users, service accounts and critical assets, and whether they appear in the data.
- **A RAID log** with owners and proposed due dates, **a field mapping** to a common schema (CSV download), and **questions for the customer**.

## How the agent works

Code runs every check. The model does the parts that need reading:

1. `get_sources` and `get_notes` read the inventory and the numbered kickoff notes.
2. `inspect_source` shows the field paths in a source's samples, its current mapping, timestamps, delay and volume.
3. The agent maps any in-house source the catalog does not know to the common schema, and turns each note line into detections, response actions, context and questions.
4. `check_plan` runs the full gate check on its draft and returns what was rejected. The agent fixes its draft and calls `submit_plan`.

The server rebuilds the report from the submission. A source, field path, action or use case that is not in the inputs is rejected and listed; a context value has to be written in the note line it cites; an agent mapping is only used where it covers more events than the catalog's. The model cannot change the gate call.

## Try it

The demo customer is made up: Harborline Logistics, 10 sources, 51 sample events, 13 note lines. Files are in `demo/`, and the page loads them by default.

```
npm test        # 38 tests, no model needed
npm start       # http://localhost:3000
```

Sample result: **NO-GO, 4 of 9 log sources ready.** Okta is missing a read scope, Splunk has no credential, FortiGate lines are cut short and carry no time zone, CloudTrail sends 23% of the expected volume (one AWS account of three), and Google Workspace arrives 3.7 hours late. That leaves MFA fatigue, C2 traffic and Splunk alert triage uncovered, and host containment and Okta suspension need write scopes.

With no model key the page still works: the sample shows a stored reading of its notes, and other input gets keyword matching and catalog mappings only.

## Deploy on Cloudflare

```
npm run build
npx wrangler secret put GEMINI_API_KEY     # or GROQ_API_KEY; both have free tiers
npx wrangler secret put ACCESS_CODE        # optional, gates agent runs
npx wrangler deploy
```

Optional: `LLM_PROVIDER` and `LLM_MODEL` to pick a model, `ALLOWED_ORIGIN`, `RUNS_PER_HOUR` (default 12 per address). Keys live only in Cloudflare secrets or a local `.env`, never in the repo.

## Limits

- The product catalog (`lib/catalog.js`) covers a dozen common products. Its scope names follow the vendors' public docs but are illustrative; check them against current docs before a real onboarding.
- It checks a sample, not the live pipeline. Volume comes from the counts the customer or connector reports.
- It drafts the gate review. It does not connect to anyone's systems or hold credentials.
