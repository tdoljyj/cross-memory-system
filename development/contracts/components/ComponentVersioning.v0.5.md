# Component versioning v0.5: the train finishes a number collision

2026-12-30, Owner Decision `0137a8bc` (approach A: finish it inside the candidate tree). v0.5 changes only §2 items 4
and 6 and §5 of [v0.4](ComponentVersioning.v0.4.md); everything else there stays, including Owner Decision `46e6cb3f`
(changed plugin files need a new version) and `check --base`.

## 1. Why

Two queued pull requests that both change `plugin.claude-code` raise it to the same number. The one that merges second
went back to its author although nothing a person wrote conflicted (#2172 after #2174: one generated file).

## 2. What the train may do

While building a batch step, a member whose merge conflicts, or that would reach `main` with changed plugin files under
`main`'s number, is finished by the train when all of the following hold. The pull request branch is not touched and no
new pull request head appears, so claims, admission and Grants on that head keep holding.

- Every conflicted path is in `config/whimwren-mechanical-files.json`: `mechanical_paths`, or a `marker_paths` file
  whose hand-written lines merge cleanly once version markers and digests are ignored.
- Neither the pull request nor an earlier batch member changes a script the release command names or anything loaded
  from beside one (compiled files included), so the build runs `main`'s code only.
- The step is rebuilt in a job with no secrets and no write permission: the previous step commit is merged into the
  pull request head, and the `main_release_command` recorded at the previous step commit runs there with
  `origin/main` set to that commit. Members of one batch therefore take numbers in queue order.
- The train tick takes the result as data and checks it with `main`'s code
  (`scripts/ci/train-mechanical-candidate.mjs`, `verify`): it differs from the plain merge only inside the lists and, in
  marker files, only in marker and digest lines; every conflicted file was regenerated; no component version goes down
  and only the plugin takes a new one, the next patch; version markers agree with the manifest; plugin copies equal their
  sources; changed plugin files have a higher number than the previous step.
- No protected file differs from the plain merge.
- It happened at most `max_attempts_per_pr` times for this pull request, counted over all its heads.

The step commit the train then creates has the previous step and the pull request head as parents. It is tested and
fast-forwarded like any other step: what lands is what was tested.

Anything else returns the whole pull request to its author, as before: a code conflict, a failing release command or
check, a changed release script, a protected file that would differ, a number collision of a component other than the
plugin, or the limit.

## 3. Rollout

`config/whimwren-train-mechanical.json` holds `mode`: `off`, `log` or `on`. A missing or unreadable file is `off`.

In `log` the train still evicts. For an evicted pull request with a textual conflict or a failed landing check the tick
dispatches `.github/workflows/whimwren-train-mechanical.yml` once per head, previous step and trigger. A failed landing
check that is not a number collision is recorded as `not_a_collision` and stays evicted. The attempt limit counts per
pull request and trigger. That run has read access only; it builds and checks the candidate and writes what it would do
to its own log. It creates no step commit and moves no ref. A candidate that brings a symlink or submodule entry unlike
main's is refused (`link_in_tree`) before anything is checked out.

In `on` the train composes with `train-mechanical-on.mjs`: a conflicting or colliding member is checked with `main`'s code
before anything is dispatched, and the batch stays `forming` while the run is not over; the next tick finds the same run by
name. The dispatched run takes the `tree` input, is named `train-mechanical-on ...`, prints the candidate into its own job
log (gzipped, marked lines; no artifact is stored) and wakes the train when it completes. The candidate is only data: the
tick verifies it with `main`'s code, and the landing port creates the step commit on the batch's temporary branch with the
App permissions it already has.

The member is returned as before only on a definite answer: a refused check, a candidate that says the release command or
the verification failed, a refused dispatch, no result after 30 minutes, or the attempt limit. No answer, 429, 5xx, a rate
limit or a failed fetch leave the member queued and the batch is composed again on a later tick. A run that ends without a
result is dispatched again. The one exception is the check of a member GitHub calls unmergeable, before it boards: it is
read up to three times in the same tick (no read is retried after 30 seconds) and then the member is returned as before,
because nothing has been dispatched for it that the attempt limit could count. A member already in a batch stays in it
when that read fails, and the batch waits. The attempt limit counts the `on` runs of one pull request over both triggers and all its
heads, among the workflow's last 300 runs.

A batch lease lasts 90 seconds and is not renewed, so the tick fetches the history before it takes one. A lease that still
runs out only costs that tick: the next one composes the batch again and reads the same run.

The mode is `on` by the Owner's decision of 2027-01-01, taken before any collision was recorded in `log`; the dispatch
chain is watched at the first real one. Setting the mode back to `log` or `off` restores the earlier behaviour.

## 4. Changes to v0.4

- §2 item 4: the train is the one other place that regenerates, and only as above.
- §2 item 6, last three sentences: the later pull request no longer has to run the command itself; the train runs it.
  An author who does run it first is unaffected.
- §5: the train taking the previous step into a candidate may do the above; it produces no new pull request head.
