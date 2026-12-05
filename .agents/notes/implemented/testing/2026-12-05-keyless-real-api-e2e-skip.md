# Agent Note: Keyless real-API e2e runs skip instead of failing

Status: implemented

English | [中文](2026-12-05-keyless-real-api-e2e-skip.zh.md)

## Problem

[.github/workflows/e2e.yml](../../../../.github/workflows/e2e.yml) runs `pnpm run test:e2e` against the external DeepSeek API on `push`, `pull_request`, `workflow_dispatch`, and a nightly `schedule`. The [original real-API CI decision](2026-06-19-real-api-e2e-ci.md) made its preflight an unconditional presence check: no `DEEPSEEK_API_KEY_EXTERNAL` means `exit 1`. That rule fits the repository the workflow was written for, where the secret exists and a silent skip would hide its loss.

It is the wrong rule for a checkout that inherits the workflow without the secret. There, every scheduled run fails within a minute on a key nobody provisioned: a permanently red nightly that reports no product defect, teaches maintainers to ignore the check, and never reaches the suites it advertises. Provisioning the secret is not always possible; this experiment checkout consumes its own provider keys and holds no external DeepSeek key to publish.

## Decision

The preflight decides whether the run can test anything, and a keyless run skips the expensive steps instead of failing:

- An unset `DEEPSEEK_API_KEY_EXTERNAL` writes `skip=true` to `$GITHUB_OUTPUT`, emits one `::warning::` annotation naming the secret, and exits 0.
- `Build (lib for the e2e example bins)`, `Prepare Office runtime`, and `E2E tests (real DeepSeek API)` each carry `if: steps.preflight.outputs.skip != 'true'`, so a keyless run stops before building and before spending API calls.
- A present secret writes `skip=false` and changes nothing else: same build, same pinned `DEEPSEEK_BASE_URL`, same suites.

[scripts/ci-workflow.spec.ts](../../../../scripts/ci-workflow.spec.ts) pins the split: the preflight must not contain `exit 1`, and every step behind it must carry exactly that guard.

### What a green run means

A green keyless run proves that the workflow definition parses and the preflight ran. It says nothing about the product, and it must not be reported as if it did. The annotation is the run's status line; read it before citing a green e2e check.

## Alternatives considered

- **Keep the hard failure and require the secret.** Rejected for a keyless checkout: the nightly is then red forever over a provisioning fact, and the red carries no product signal. The original reasoning still holds where the repository owns the key, because a silent skip there turns a deleted or renamed secret into an invisible false pass ([original decision](2026-06-19-real-api-e2e-ci.md)).
- **Skip at the job level.** Unavailable: GitHub exposes no `secrets` context in `jobs.<job_id>.if`, so presence is testable only inside a step. Keeping the check in a step also leaves the job's untrusted-PR `if:` untouched.
- **Disable the workflow in this repository.** Rejected: the file would drift from the shipped design, `workflow_dispatch` would disappear with it, and no record would say why.
- **Guard only the `schedule` trigger.** Rejected: `push` shares the defect, and a repository without the secret fails every push to `main` for the same reason.

## Consequences

A keyless checkout gets a green run of about a minute and one warning annotation; a keyed checkout is unaffected. The cost is that deleting or renaming `DEEPSEEK_API_KEY_EXTERNAL` in a repository that does hold it now degrades to the same green no-op instead of a failed check: the signal moves from the check verdict to the annotation, and only someone reading the run log catches it, so scheduled coverage can stop unnoticed.

The behavior is pinned by the workflow spec rather than by a CI run, because the state it replaces — a repository without the secret — is not observable from inside the job.
