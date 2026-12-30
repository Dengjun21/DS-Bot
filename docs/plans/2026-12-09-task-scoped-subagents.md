# Proposed: task-scoped specialist agents

## Goal

A Bot can search and read its assigned Knowledge documents, break a task into
non-overlapping pieces, and start temporary specialist agents using relevant
prompt documents as task guidance. A specialist belongs to the parent task; it
is not a permanent Bot or a new team member. The parent collects the results
and remains responsible for the final answer.

## Experimental first implementation

`delegate_subtask` calls DSH's `spawn` provider with a self-contained task and
optional guidance. The Knowledge plugin also offers `knowledge_delegate_subtask`:
the parent inspects an assigned role document and supplies its ID and version.
The host verifies current claims, reads the complete synced document (up to
40,000 UTF-16 code units), and passes it as the child's role guidance. Longer
documents are rejected, not silently truncated. This is imported card text,
not necessarily the original file bytes. The child returns its result in the
parent tool turn. Focused testing and role adherence are guidance, not enforced.

The DSH service and spawn provider must be available. Parent cancellation asks
the activation to dispose. There is no DS Bot child management UI or durable
recovery guarantee across restart or session replacement. DSH capacity and
provider settings continue to apply.

**Risk:** the child does not inherit parent Agent-local tool restrictions;
DS Bot has not verified that its privacy, connector, plugin and Knowledge
restrictions apply to the child. It may have broader access. Do not rely on
those restrictions or use sensitive data with this experimental feature.

The sections below describe a proposed later design, not guarantees of the
first implementation. Temporary Knowledge grants, automatic permanent team
building, and automatic publication of lessons remain out of scope.

## Proposed flow

1. The parent searches its currently claimed and synced Knowledge, reads the
   relevant prompt documents, and decides whether delegation is useful.
2. For each distinct subtask, the parent supplies a clear objective, expected
   output, file or functional scope, and relevant claimed prompt document IDs
   and versions. It assigns disjoint scopes where possible and identifies
   dependencies before starting concurrent work.
3. The host rechecks the parent's current claims and document versions when
   starting a child. It must reject a missing, revoked, incomplete or changed
   prompt rather than silently use an older copy. The child receives the
   relevant material as task guidance, not as system authority; it cannot
   override user or system instructions or grant permissions.
4. A child performs its subtask and runs focused tests appropriate to what it
   changed. It returns a concise result, changed files, commands and outcomes,
   and unresolved issues. The parent combines the results and, when the changes
   interact or otherwise require it, runs an appropriate integration check.
   Neither passing nor completion should be reported without evidence.
5. The user can see each child's status and outcome and stop active work. A
   child is task-scoped, cannot outlive cancellation of that work, and does not
   recursively spawn more children in the first version.

Prompt documents may be long: use the existing versioned Knowledge reading
semantics and enforce a bounded child-context budget. If the requested material
cannot fit, ask the parent to choose relevant sections rather than silently
claiming the entire document was used. Do not turn an arbitrary filesystem
path into a Knowledge grant.

## Test coordination

- Each child owns validation of its own changes; the parent should avoid
  rerunning the same focused tests just to repeat them.
- Reuse an existing test result only when it actually applies to the current
  integrated state; subsequent relevant edits, a changed environment or test
  failures can require a rerun. Integration tests are not a substitute for
  focused tests, and vice versa.
- Do not add redundant test cases for the same behavior. Report concise test
  summaries rather than copying repeated logs; retain failure details when
  needed for diagnosis.
- The first version treats coordination as instructions and result reporting,
  not an enforced cross-process test scheduler or guaranteed deduplication.

## Runtime and safety work needed

Bot sessions currently deny native DSH delegation tools. That restriction was
intentional: previous children could be invisible or hard to stop, and their
results could be lost during session changes. Simply unmasking those tools is
not an implementation of this proposal.

The installed DSH subagent service documents a spawn backend, activation
handles, result collection, cancellation and descendant discovery. Its spawn
backend also states that parent agent-local tool restrictions are **not**
inherited. Before enabling it for Bots, verify through documented APIs and
integration tests that each child is constrained by the parent's effective
permissions and DS Bot tool policy, cannot elevate permissions or administer
other Bots, and cannot gain broader Knowledge access. If the documented APIs
cannot enforce those boundaries, do not enable the feature; identify the
missing upstream support instead.

Design and verify lifecycle ownership for start, completion, failure,
cancellation, parent session replacement and host restart. Parent-delivered
notices are documented as requiring the parent to remain online, so durable
result handling needs explicit design rather than assuming notices cannot be
lost. Show status and stop controls without exposing private Bot data. Bound
concurrency and execution depth, and avoid simultaneous conflicting writes to
shared files; assignments alone are guidance, not a filesystem lock.

## Acceptance checks

- A parent selects among multiple assigned prompt documents, starts temporary
  children with distinct task scopes, receives their results, and reports the
  outcome without creating permanent Bots.
- Unclaimed, revoked, changed, oversized or missing documents cannot silently
  become child guidance; prompt content cannot override higher-priority rules.
- Children cannot exceed the parent's effective permissions or start further
  children. User cancellation stops the task's running children. Failures,
  session replacement and restarts have visible, tested outcomes.
- Focused tests are reported per child, with integration checks only as needed;
  repeating a command is allowed when the relevant integrated state changed.
- Validate with a mock model and isolated test data; no real model download is
  required. Preserve unrelated local settings and worktree changes.
