# Ads audiences

Install `canon:ads-audiences` from Customization, then turn it on. New installs
start off. Open Ads audiences in Work,
choose a saved people audience, check usable people, then download the platform's
inclusion or exclusion CSV. Apply an exclusion file as an excluded audience in
the ad platform; downloading does not change any campaign.

Google and Meta include SHA-256 emails and international phones. LinkedIn
and X use SHA-256 emails. Upload as prehashed data and map the columns
where the platform asks. Reddit is left out until its email normalization rule
is confirmed against Reddit's published spec. Additional
emails and phones are opt-in; Canon does not distinguish personal from work
among additional identifiers. National phones without a country prefix are
skipped rather than guessed. Google strips Gmail dots; Meta strips the phone's
plus before hashing. Export source comments link the published specifications.

Counts are people with usable identifiers, an upper bound on possible matches.
Repeated identifiers are deduplicated in the file; a person with additional
identifiers can produce more than one row. No actual matches are known before
uploading. Platform audience-size and account-eligibility requirements still
apply.

Reads use Canon’s saved audiences, including visible additions and related filters, and the caller-scoped
record client. More than 5,000 people refuses rather than returning a partial
list, and a file of more than 5,000 rows refuses (split the audience). Files are generated on demand with no stored raw identifiers or new
collections. Only the email/phone identifiers are exported; Canon's full name
is not guessed into first/last name components, and it has no person-country
field for address matching.

Agents use `canon_module` with module `@canon/ads-audiences`: `call` `audiences`
for choices, `call` `counts` for counts, and `export` or `export_file` with an
export such as `google.include` or `meta.exclude`. Supply `args` with `audience`
(the Canon audience id) and optional `personal: true`. These are the same calls
and declarations the page uses. The module must be enabled for either surface.

## Next slices

- The Audiences module’s `audiences.v1` interface when that currently hidden module is available in the catalog. Today this module uses the built-in audience path users can already access.

- Contacts on open deals and closed-won lookalike presets, using visible deal
  contact roles rather than treating every person at a company as a deal contact.
  Customer exclusions need an explicit customer definition; this slice exports
  any saved customer audience as an exclusion file.
- Identifier-based subtraction of a second audience, beyond exporting a
  separate exclusion file.
- Structured first/last names and person-country/address matching when Canon
  stores them; avoid guessing these from a full name or a company's country.
- Push to Meta via API: a Meta developer app with Marketing API access,
  `ads_management`, ad account access, accepted Custom Audience terms and a
  business/system-user access token.
- Push to Google via API: an approved Google Cloud project with Data Manager
  API enabled, OAuth client/refresh token with the required ads audience scope,
  destination account access and Customer Match eligibility. Google's current
  docs recommend Data Manager for new Customer Match integrations.
- Push to LinkedIn via API: a LinkedIn developer app approved for Matched
  Audiences/Audience Management, OAuth token with `rw_dmp_segments` and the
  destination ad account's access.

No OAuth, keys, API pushes, enrichment or paid provider calls are included.
