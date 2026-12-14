---
name: openings
description: Use MCP-native tools to find, analyze, and truthfully optimize a resume for evidence-grounded jobs.
---

# Openings

Do not reproduce parsing, matching, fit classification, evidence validation, or resume rewriting in this skill. The MCP modules are the sole enforceable implementation.

Use `prepare_job_search` to bootstrap the private local index and set honest country-level expectations before requesting a resume, `get_job_coverage` for later no-network coverage checks, `recommend_jobs` for resume-based discovery, `analyze_job_fit` for evidence-grounded analysis of a selected job, `optimize_resume` for a proposed revision, and `get_job` for its complete description. Keep `search_jobs` for direct lower-level searches that do not need resume matching. These tools must never be used to submit an application; the only local mutation is the job index maintained by setup and refresh.

## Search

1. Ask for the target countries and call `prepare_job_search` before requesting a resume. Explain that first-time setup runs in resumable batches and uses the network only to build a private local job index. While `nextAction` is `call_again`, call the tool again with the same countries and the returned opaque `continuation`; do not ask for a resume between batches. On `retry_later`, disclose failures and offer to continue with the indexed coverage or retry later without the old continuation. On `ready`, present its job-level source, job, and employer counts exactly as returned; never substitute discovery-cohort counts or recalculate coverage.
2. Ask only for missing constraints that materially change the search. Search immediately with `search_jobs` when role and country are known; do not require or repeatedly request a resume. Use `experienceYears` only when supplied, explain that it compares stated posting ranges, and offer `includeUnknownExperience` when strict results are thin. Unknown experience is not proof of fit or a gap. To show another page, keep the filters, set `maxAgeDays` to the returned `window.daysUsed`, and use `pagination.nextOffset`; restart after an index refresh.
3. Offer resume matching as optional. When the user chooses it, supply their resume content, explicit intent, and their chosen `ranking.mode` (`evidence` by default or `keyword`) to `recommend_jobs`; never pass an arbitrary filesystem path. Use `ranking.minimumPercent` only when the user requests a cutoff.
4. Present the returned coverage summary alongside the recommendations without recalculating it.
5. Present direct, hidden title-family, and stretch results separately. For a hidden result, quote the returned title expansions and whether each came from explicit intent or validated resume fact IDs; never invent or broaden an alias in the skill.
6. Present both returned percentages, the selected score, assumptions, evidence, gaps, refresh status, and failures without recalculating fit. Never describe keyword overlap as demonstrated competence.
7. Call `analyze_job_fit` before explaining a selected role's fit; present its evidence and gaps without independently recalculating them.
8. Call `get_job` before discussing the complete description of a selected role.

## Tailor an application

1. Supply the selected job ID and resume content to `optimize_resume`; never pass an arbitrary filesystem path.
2. Ask for `suggestions` (Before -> After), `unified_diff`, or `revised_markdown` (the whole revised resume).
3. Write the new wording yourself from the brief, following its `instructions`: use only each line's `mirror` wording, keep every `keep` item, and never add a `gaps` term. Present adjacent and missing terms as talking points, not resume lines.
4. Ask the user to verify every proposed change. Never navigate to a submission flow, fill an application form, or submit an application.
