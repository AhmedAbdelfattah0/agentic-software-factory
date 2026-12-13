# Agentic Software Factory — Business Requirements v1.0

**Document:** FACTORY-BUSINESS-REQUIREMENTS-v1.0.md  
**Owner:** Product Owner  
**Status:** Approved — consolidated requirements (Product Owner instruction, 2026-12-06); amended by Product Owner decision 2026-12-13 (G01–G18, Section 29)
**Product:** Agentic Software Factory  
**Decision history:** Appendix A is a historical register of the Product Owner decisions integrated into this document. It is not a source of requirements; Sections 1–29 are.

---

# 1. Product Vision and Objectives

## 1.1 Product Definition

The Agentic Software Factory is a software execution product that receives existing software development tasks, understands their requirements, prepares implementation plans, executes approved work, verifies correctness, performs independent reviews, and delivers completed changes.

The Factory combines deterministic software execution with AI-assisted engineering capabilities.

It is not a collection of independently operated skills, a general-purpose autonomous AI agent, or an experimental multi-agent research platform.

The Factory must behave as a reliable, predictable, maintainable software product suitable for everyday professional software development.

## 1.2 Primary Objectives

The Factory must:

- Deliver complete, correct, secure, maintainable software changes.
- Minimize unnecessary human intervention.
- Understand requirements deeply before implementation.
- Identify functional, technical, architectural, and security risks proactively.
- Execute independent tasks concurrently.
- Recover automatically from recoverable failures.
- Preserve execution state across interruptions.
- Use AI models efficiently.
- Provide meaningful evidence of completed work.
- Reduce unnecessary engineering and operational complexity.
- Support continuous development of existing software projects.
- Improve delivery speed without compromising quality or security.

## 1.3 Product Scope

The Factory is responsible for executing existing software development tasks.

It supports:

- Individual tasks.
- Groups of tasks.
- Sprint execution.
- Feature implementation.
- Bug fixes.
- Security improvements.
- Refactoring.
- Performance improvements.
- Infrastructure changes.
- Documentation changes.
- Technical debt remediation.
- Testing and verification activities.

The Factory must operate independently of any future product responsible for converting high-level business requirements into product backlogs.

Business analysis, product discovery, and initial backlog generation may belong to a separate future product.

The current Factory must not depend on that product.

## 1.4 Development Direction

The existing Factory is the foundation for future development.

The objective is to improve the current implementation, not rebuild it from scratch.

The following are not objectives:

- Returning to independently operated legacy skills.
- Introducing a new architecture without demonstrated necessity.
- Replacing working components without evidence of a problem.
- Creating additional engines, frameworks, or orchestration layers unnecessarily.
- Running experimental pilots without a defined verification objective.
- Adding capabilities that have not been approved by the Product Owner.

Existing capabilities must be preserved unless explicitly determined to be unnecessary or replaced by a simpler equivalent that satisfies the same requirements.

## 1.5 Governing Engineering Principle

The Factory must prefer the simplest reliable implementation that satisfies all approved requirements.

Simplicity must not be achieved by removing required functionality, security protections, quality verification, recovery mechanisms, or operational reliability.

The objective is minimum sufficient complexity, not minimum code size or minimum component count.

**Acceptance criteria**

- The Factory can execute tasks against different supported software projects.
- Existing required capabilities remain available.
- Architectural changes are justified by demonstrated requirements or verified problems.
- No approved capability is removed solely to simplify implementation.

---

# 2. Task Sources and Intake

## 2.1 Supported Task Sources

The Factory must accept tasks from:

- Jira.
- Azure DevOps Boards.
- GitHub Issues.
- Markdown documents.
- Direct user instructions.

The Factory must provide a consistent execution experience regardless of the task source.

## 2.2 Complete Task Retrieval

When a task originates from an external task management system, the Factory must retrieve all relevant available information, including:

- Title and description.
- Business requirements.
- Acceptance criteria.
- Technical requirements.
- Comments and clarifications.
- Relevant attachments.
- Dependencies.
- Related issues.
- Existing implementation information.
- Current task status.

The Factory must not rely exclusively on the task title or a partial description when additional information is available.

An explicitly requested task is honored even when its tracker status falls outside the default selection filter. The Factory resolves the task and its repository from available evidence and asks only when genuine ambiguity about the objective remains (Owner decision 2026-12-13, G01).

## 2.3 Task Source Independence

The internal execution lifecycle must not depend on the external task management platform.

Platform-specific integrations must be limited to retrieving task information, synchronizing status, and performing supported delivery-related operations.

Existing APIs, native integrations, and available MCP integrations should be preferred over unnecessary custom implementations.

## 2.4 Task Status Synchronization

The Factory must synchronize external task status with actual execution progress where the integration supports it.

A task must not be marked complete merely because implementation has finished if required verification or delivery remains incomplete.

**Acceptance criteria**

- Equivalent tasks from different supported sources enter the same execution lifecycle.
- Relevant task information is retrieved before planning.
- External status accurately represents actual completion and delivery state.
- Temporary integration failures do not unnecessarily stop unrelated tasks.

---

# 3. Automatic Project Onboarding

## 3.1 Automatic Project Discovery

The Factory must automatically understand the target project without requiring the user to manually configure information that can be discovered reliably.

Discovery must include applicable information about:

- Programming languages.
- Frameworks.
- Runtime environments.
- Repository structure.
- Project architecture.
- Package managers.
- Dependencies.
- Build commands.
- Linting and formatting commands.
- Type-checking commands.
- Testing frameworks and commands.
- Database technologies and migrations.
- Security verification tools.
- CI/CD workflows.
- Deployment procedures.
- Git conventions.
- Branching strategies.
- Project documentation.
- Repository-specific engineering instructions.
- Existing quality requirements.

## 3.2 Native Project Tooling

The Factory must identify and use the project's existing tools and established workflows.

It must not create replacements for existing build systems, test runners, linters, package managers, CI/CD platforms, or deployment mechanisms when those tools already satisfy the requirements.

## 3.3 Persistent Project Knowledge

Discovered project information must be preserved and reused across tasks and sessions.

The Factory must refresh relevant information when project changes invalidate previously discovered knowledge.

It must not repeatedly perform complete onboarding without necessity.

## 3.4 Non-Invasive Onboarding

Project discovery must not introduce unnecessary changes into the target repository.

The Factory must not require every target project to adopt a proprietary Factory-specific architecture or configuration system.

## 3.5 Missing Information

The Factory should request user input only when required information cannot be reliably discovered or inferred from authorized sources.

Missing information affecting one task must not unnecessarily block independent tasks.

**Acceptance criteria**

- A supported project can be onboarded without manually entering discoverable configuration.
- Existing project commands and workflows are correctly identified.
- Reopening the project reuses valid discovered information.
- Relevant project changes trigger appropriate rediscovery.
- Onboarding does not introduce unnecessary repository modifications.

---

# 4. Task Classification and Model Routing

## 4.1 Classification Before Planning

Every task must be classified before detailed planning.

Classification must consider two independent dimensions:

### Complexity

The engineering difficulty of understanding, implementing, testing, and reviewing the task.

### Severity

The potential impact of incorrect implementation, including:

- Security exposure.
- Financial impact.
- Data loss or corruption.
- Privacy violations.
- Tenant isolation failures.
- Production outages.
- Business-critical functionality.
- Significant architectural consequences.

A small code change may have high severity.

A large implementation may have relatively low severity.

Classification must not rely exclusively on estimated lines of code or the number of affected files.

Classification follows actual impact, uncertainty and risk. File count or change size alone does not raise it. Mandatory planning debate and review requirements are unchanged (G05).

## 4.2 Dynamic Reclassification

The Factory must update task classification when new information reveals that the original assessment was incorrect.

Reclassification must automatically update applicable planning, model routing, review, and verification requirements.

## 4.3 Model Routing Engine

The existing Model Routing Engine must select appropriate models for individual responsibilities based on:

- Task complexity.
- Task severity.
- Required engineering capability.
- The assigned role.
- Model availability.
- Previous unsuccessful attempts.
- Applicable independent review requirements.

Different roles may use different models.

Roles include:

- Planning.
- Planning challenge and debate.
- Implementation.
- Adversarial testing.
- Engineering review.
- Security analysis.
- Root cause analysis.
- Recovery and escalation.

The Factory must not unnecessarily assign the strongest available model to every operation.

The Model Routing Engine chooses and switches eligible models automatically within capability, subscription, availability and authority limits. A provider change alone requires neither new approval nor repetition of valid work (G08).

## 4.4 Proportional Planning and Review

Every task requires at least one independent review.

Simple, low-risk tasks may require one reviewer without planning debate.

More complex or sensitive tasks require stronger independent challenge and review.

High-complexity or high-severity tasks must receive appropriate planning debate and two independent reviews using different models (Section 12.3).

Review debate is required when independent reviewers materially disagree.

Intermediate classifications must receive verification and review proportional to their actual risks.

Mandatory quality and security requirements must not be skipped because a task has been classified as simple.

**Acceptance criteria**

- A minor CSS change and a payment authorization change receive appropriately different review treatment.
- High-severity changes are not classified as low-risk solely because they contain few lines of code.
- Reclassification updates applicable verification requirements.
- Model routing uses existing routing capabilities.
- Every task receives at least one independent review.

---

# 5. Deep Task Understanding and Planning

## 5.1 Requirement Understanding

Before implementation, the Factory must understand the complete intended behavior of the task.

It must analyze:

- Explicit business requirements.
- Implicit requirements necessary for correctness.
- Existing project behavior.
- Functional requirements.
- Technical requirements.
- Acceptance criteria.
- Integration requirements.
- Architectural constraints.
- Security requirements.
- Data integrity requirements.
- Relevant operational requirements.

The Factory must not begin implementation based on a superficial interpretation of the task.

## 5.2 Comprehensive Scenario Discovery

Planning must proactively identify applicable scenarios, including:

- Happy paths.
- Alternative flows.
- Negative scenarios.
- Edge cases.
- Boundary conditions.
- Invalid input.
- Authorization failures.
- Authentication failures.
- Concurrent operations.
- Race conditions.
- Duplicate requests.
- Partial failures.
- Recovery scenarios.
- External service failures.
- Integration failures.
- Data consistency failures.
- Regression risks.
- Security abuse cases.

The Factory must make a meaningful effort to discover predictable problems before implementation rather than repeatedly discovering them during later reviews.

This requirement does not imply that every possible defect can be predicted.

## 5.3 Existing Implementation Analysis

The Factory must understand relevant existing implementation before proposing changes.

It must identify:

- Existing reusable functionality.
- Relevant architectural patterns.
- Existing services and components.
- Established contracts.
- Dependencies.
- Affected business flows.
- Existing tests.
- Potential conflicts.
- Relevant technical debt.

The Factory must avoid implementing functionality that already exists.

## 5.4 Impact Analysis

The implementation plan must identify the expected impact on relevant areas of the project, including:

- Existing features.
- Public APIs.
- Database schemas.
- Integrations.
- Security boundaries.
- User experience.
- Deployment.
- Backward compatibility.
- Performance.
- Operational reliability.

## 5.5 Security and VAPT Planning

Applicable security risks and VAPT requirements must be identified during planning.

Security must not be treated exclusively as a final verification activity.

## 5.6 Test Planning

The implementation plan must identify the tests and verification activities needed to demonstrate correctness.

The plan must include applicable:

- Unit tests.
- Integration tests.
- End-to-end tests.
- Regression tests.
- Security tests.
- Adversarial tests.
- Database tests.
- Performance verification.
- Acceptance verification.

## 5.7 Planning Debate

When required by task classification, the proposed plan must receive independent challenge before implementation.

The Planning Debate must identify:

- Missing requirements.
- Incorrect assumptions.
- Unhandled scenarios.
- Incomplete test coverage.
- Security risks.
- Unnecessary complexity.
- Architectural inconsistencies.
- Incorrect dependency assumptions.

The objective is to improve the plan before implementation.

Planning Debate must use existing capabilities rather than introducing an unnecessary additional planning framework.

Planning, classification and Planning Debate run autonomously. They require no owner step before the single plan approval in Section 6.2.

## 5.8 Readable Implementation Plans

Implementation plans must be understandable to the Product Owner.

Plans must use clear language and explain intended behavior, risks, decisions, and expected outcomes.

Plans must avoid:

- Unexplained abbreviations.
- Excessive technical terminology.
- Unnecessary internal symbols.
- Excessive implementation noise.
- File paths scattered throughout business explanations.
- Large amounts of information that do not support approval decisions.

Technical details must remain available but should be placed in appropriate technical sections or appendices.

Each task has one clear plan covering its objective, acceptance criteria, dependencies and required tests. A separate representation is kept only when it performs a necessary, distinct function; the same facts are not authored repeatedly (G04).

A plan should contain, where applicable:

1. Task objective.
2. Current behavior.
3. Expected behavior.
4. Requirements.
5. Relevant scenarios.
6. Proposed solution.
7. Security considerations.
8. Impact on existing functionality.
9. Implementation steps.
10. Test strategy.
11. Required quality and security gates.
12. Acceptance criteria.
13. Decisions genuinely requiring owner input.
14. Technical references.

## 5.9 Meaningful Approval

The Product Owner must be able to understand what will be implemented and what outcomes will be verified before approving execution.

Approval must not require the owner to inspect implementation-level code or understand internal Factory mechanisms.

The owner approves the business objective, scope (including acceptance outcomes) and authority. Approval does not freeze the technical plan or a whole manifest (G02).

**Acceptance criteria**

- Planning identifies relevant existing implementation and reusable functionality.
- Applicable negative, edge, security, and failure scenarios are included.
- Test requirements are defined before implementation.
- High-risk plans receive independent challenge.
- Plans remain understandable without reading source code.
- Technical references are available without overwhelming business explanations.

---

# 6. Sprint Planning, Waves and Execution Queue

## 6.1 Planning Waves

When executing a group of tasks or a sprint, the Factory must organize planning into manageable waves.

A normal planning wave should contain approximately three to four tasks.

Each task must receive its own complete implementation plan.

Planning waves are an organizational mechanism for preparing and presenting plans, not mandatory execution barriers.

## 6.2 Unified Approval

The Factory must prepare the complete set of task plans and present them for approval.

The Product Owner approves the planned work once, as one final consolidated plan approval, before execution. Execution starts automatically after that approval.

The approval is recorded once from a trusted source, preserving its scope, provenance and integrity. A worker cannot grant itself authority. Existing recording is simplified where possible before any additional mechanism is considered (G10).

The Factory must not introduce additional routine approval checkpoints after execution has been authorized.

## 6.3 Global Execution Queue

Approved tasks must enter a unified execution queue.

The Factory must schedule tasks according to:

- Actual dependencies.
- Execution readiness.
- Available execution slots.
- Genuine execution conflicts.
- Applicable delivery prerequisites.

Tasks must not be prevented from starting solely because they belong to a later planning wave.

## 6.4 Cross-Wave Execution

When an execution slot becomes available, the Factory must immediately use it for an eligible approved task.

An eligible task may belong to any planning wave.

For example, if tasks from Wave 1 are still running but an execution slot becomes available, an independent task from Wave 2 or Wave 3 may start immediately.

## 6.5 Dependency Management

The Factory must identify actual task dependencies.

Dependent tasks must wait only for the prerequisites required for correct execution.

Blocked tasks must not prevent independent tasks from progressing.

Dependencies must reflect actual implementation and integration requirements rather than arbitrary planning order.

A task that depends on another task's code starts only after that code is actually merged into the required base and the dependent branch includes it. SHIP_READY, or SHIPPED while a user-controlled merge is pending, does not satisfy a code dependency. Deployment is a dependency only when the approved plan requires it.

## 6.6 Plan Revalidation

Before starting an approved task, the Factory must verify that its plan remains valid against the current project state.

Changes introduced by previously merged tasks (base drift) must be incorporated automatically when necessary, including rebasing and resolving recoverable conflicts.

Routine plan adjustments must not require additional approval.

**Acceptance criteria**

- A twelve-task sprint can be presented in manageable planning waves.
- All approved tasks enter a unified execution queue.
- A later-wave task starts while an earlier-wave task remains active when dependencies permit.
- Blocked tasks do not stop unrelated tasks.
- Available execution slots are used without unnecessary delay.
- Plans adapt to changes introduced by earlier tasks.

---

# 7. Controlled Autonomy and Decision-Making

## 7.1 Single Execution Approval

After the Product Owner approves the implementation plan or group of plans, the Factory must execute the authorized work autonomously.

The Factory must not introduce additional routine approval requirements for:

- Implementation adjustments.
- Technical decisions.
- Test additions.
- Security remediation.
- Base drift, rebasing and conflict resolution.
- Review findings.
- Root cause analysis.
- Recovery.
- Model escalation.
- Necessary related improvements.

Owner involvement after plan approval is limited to the cases in Sections 7.3, 7.5, 17.10 and 18.7.

Engineers change technical details without a new approval or a special handover to preserve consent. A change to the business objective, functional scope, acceptance outcomes or authority needs genuine owner approval, and returns only the affected task to the owner (G02).

## 7.2 Controlled Scope Flexibility

The Factory may modify the original implementation approach or expand the technical work when necessary to:

- Achieve the approved business objective.
- Correct discovered defects.
- Preserve system correctness.
- Address security risks.
- Maintain data integrity.
- Prevent regressions.
- Improve related engineering quality.
- Resolve dependencies required for completion.

The original implementation plan is a guide to achieving the approved objective, not a restriction that prevents necessary engineering decisions.

Engineers may edit the files necessary for authorized work without requesting permission for each additional path. They coordinate actual conflicting writes, preserve other people's work, protected records and the approved scope, and correct in-scope defects without fresh business approval (G03).

## 7.3 Business Scope Protection

Technical autonomy must not be interpreted as authorization to introduce unrelated business features, change approved product behavior arbitrarily, expand external permissions, or make unrelated destructive changes. Existing boundaries on external and destructive actions still apply.

Material technical deviations must be documented and verified.

## 7.4 Purpose-Based Rule Application

The Factory must apply engineering rules according to their intended purpose.

A procedural rule must not unnecessarily prevent correct, secure, authorized work when an equivalent safe approach satisfies the underlying requirement.

However, the Factory must not use this principle to bypass mandatory quality, security, authorization, or verification requirements.

**Product Owner decision (2026-12-03): no waivers.** No mechanism may waive or bypass a mandatory quality, security, authorization or verification requirement, including with Product Owner approval.

- Non-applicability is determined by evidence, never by a waiver.
- Technical and environmental failures are resolved autonomously.
- When a mandatory requirement genuinely cannot be satisfied safely, only the affected task is blocked; independent tasks continue.
- Historical waiver records are preserved but never authorize new execution.

## 7.5 Exceptional External Blockers

When a task genuinely requires unavailable credentials, external access, a business decision, or another prerequisite the Factory cannot resolve, it must identify the blocker clearly.

Only the affected work should be blocked.

Independent tasks must continue.

**Acceptance criteria**

- A necessary technical adjustment is implemented without requesting additional approval.
- The Factory documents material deviations and their reasons.
- Mandatory security and quality requirements remain enforced.
- Unrelated business scope is not introduced.
- External blockers do not stop independent tasks.

---

# 8. Concurrency, Execution Slots and Resource Isolation

## 8.1 Execution Slots

The Factory must execute multiple independent tasks concurrently using the agreed execution-slot model.

Execution slots represent the permitted level of concurrent task execution.

A task with live work holds its slot until it is SHIPPED (Section 9.10), and the slot is released then. Work after SHIPPED holds no slot, such as the user's merge in manual delivery.

A parked task, including one waiting on an external dependency, releases its idle execution capacity. It keeps ownership, state, evidence and necessary resource reservations, and is re-admitted safely when it can continue (G07).

## 8.2 No Host Admission or Resource-Based Execution Gates

The Factory must not introduce host-admission mechanisms, adaptive concurrency restrictions, or CPU and memory-based admission gates that prevent otherwise eligible tasks from starting.

The agreed execution-slot model is sufficient for controlling concurrent task execution.

Genuine command failures or unavailable dependencies must be handled through normal recovery mechanisms, not speculative host-admission restrictions.

## 8.3 Immediate Slot Utilization

When a slot becomes available, the Factory must automatically schedule the next eligible task.

It must not require manual intervention to activate a ready task.

A free slot is refilled immediately with eligible work, respecting real dependencies, live work, conflicting writes and exclusive resources. A local problem holds only the affected work (G07).

## 8.4 Task Execution Isolation

Concurrent tasks must be isolated where necessary to prevent:

- Source-code conflicts.
- Uncommitted change interference.
- Database conflicts.
- Test data contamination.
- Migration conflicts.
- Destructive test interference.
- Shared-state corruption.
- Incorrect verification evidence.

## 8.5 Selective Resource Sharing

The Factory must share compatible resources when doing so is safe and beneficial.

Potentially shareable resources include:

- Compatible database services.
- Test infrastructure.
- Container images.
- Package caches.
- Build caches.
- Other reusable development resources.

The Factory must isolate resources when tasks have incompatible requirements or when sharing would compromise correctness.

For example, two tasks may use the same container image while running separate container instances when isolation is required.

The Factory must not duplicate all resources unnecessarily.

## 8.6 Automatic Resource Cleanup

Temporary resources must be cleaned automatically when no longer needed.

Cleanup must preserve resources still required by active tasks and must not delete unpreserved work or required evidence.

**Acceptance criteria**

- Independent tasks run concurrently within agreed slots.
- No host-admission mechanism prevents otherwise eligible execution.
- Compatible tasks can share appropriate infrastructure.
- Conflicting database or destructive test operations receive appropriate isolation.
- Cleanup does not affect active tasks.
- Released slots are automatically reused.

---

# 9. Task Execution Lifecycle

## 9.1 Standard Lifecycle

The Factory must preserve a clear, engine-controlled execution lifecycle based on the existing execution model:

INIT → BUILD → REVIEW → SHIP_READY → Delivery → SHIPPED

Adversarial examination (RED, Section 10) and verification (PROVE, Section 11) are not mandatory separate stages. The outcomes in Sections 10 and 11 remain required where applicable; stage, order, method and evidence format are engineering choices. Engineers choose a strategy suited to the task, project and risk, and may simplify, merge, replace or remove RED and PROVE procedure; no failing-first sequence is universally required (Owner decision 2026-12-13, G11).

Each stage must have a defined purpose and completion conditions.

The same underlying lifecycle must support individual tasks, groups of tasks, and sprint execution. A single task is a group of one. Every task runs under the Engine (Section 21.1); there is no manual, engine-less or degraded execution route.

## 9.2 INIT

INIT must prepare the approved task for execution.

Applicable responsibilities include:

- Confirming task identity.
- Loading the approved plan.
- Loading relevant project knowledge.
- Preparing the task workspace.
- Confirming dependency readiness.
- Identifying applicable verification requirements.
- Preparing necessary execution context.

The task receives a working isolated worktree through native project setup, including applicable dependencies, services and migrations. Engineers use authorized tools, skills, MCP integrations, CLIs, Docker and local servers directly; the Factory does not duplicate ordinary tasks through a proxy of its own. Shared resources and credentials stay protected (G06).

## 9.3 BUILD

BUILD must implement the approved requirements using the target project's existing architecture and engineering conventions.

Implementation must:

- Reuse existing functionality where appropriate.
- Follow applicable quality and security standards.
- Include required tests.
- Address relevant discovered defects.
- Preserve unrelated functionality.
- Avoid unnecessary abstractions and dependencies.
- Update affected documentation.

## 9.4 RED

RED is the adversarial testing and critical examination of the implementation.

Its objective is to identify incorrect behavior, missing scenarios, weak tests, and hidden defects before delivery.

Detailed RED requirements are defined in Section 10.

## 9.5 PROVE

PROVE is the gathering of reliable evidence that the implementation satisfies all applicable requirements and verification gates.

Detailed PROVE requirements are defined in Section 11.

## 9.6 REVIEW

REVIEW must provide independent engineering assessment proportional to the task's complexity and severity.

Detailed review requirements are defined in Section 12.

## 9.7 SHIP_READY

A task may enter SHIP_READY only when:

- Approved requirements are implemented.
- Applicable verification is complete.
- Mandatory quality gates pass.
- Mandatory security gates pass.
- Required independent reviews are complete.
- Blocking findings are resolved.
- Evidence remains valid for the final implementation.
- Delivery prerequisites are satisfied.

SHIP_READY must not be confused with merged, deployed, or closed.

## 9.8 Automatic Stage Transitions

The Factory must automatically transition between stages when completion conditions are satisfied.

The AI model must not be responsible for remembering or manually triggering routine lifecycle transitions.

## 9.9 Targeted Recovery

When a later stage identifies a problem, the Factory must return to the affected work and repeat only the necessary implementation and verification activities.

The entire lifecycle must not restart unnecessarily.

## 9.10 SHIPPED

SHIPPED means the task's delivery in the selected mode is complete and verified:

- Automatic delivery: SHIPPED after the merge is verified and, where owed, deployment is verified and applicable tracker updates are complete. An incomplete automatic delivery is not SHIPPED; while it only waits, it holds no idle capacity (Section 8.1) (G17).
- Manual delivery: SHIPPED after the pull request is verified as handed over (pushed, prepared, and required CI passed). SHIPPED in manual delivery does not imply a merge.

SHIPPED must not be reported as merged, deployed or closed unless that is also true (Section 16.6).

**Acceptance criteria**

- A task progresses through the lifecycle automatically.
- Each stage produces its required outcomes.
- Failed mandatory verification prevents SHIP_READY.
- A localized review finding triggers targeted correction and revalidation.
- SHIP_READY accurately represents verified readiness rather than completed delivery.
- SHIPPED is reached only after the delivery of the selected mode is complete and verified, and releases any execution slot still held.

---

# 10. RED — Adversarial Testing

## 10.1 Purpose

RED must actively attempt to expose defects in the implementation.

It is not merely a repeated execution of existing tests.

RED must challenge the implementation from functional, technical, operational, and security perspectives.

These are outcomes to achieve, not a required separate stage or sequence. A failure is never manufactured to satisfy workflow (G11).

## 10.2 Adversarial Coverage

Applicable RED activities include:

- Challenging business assumptions.
- Testing invalid and unexpected inputs.
- Testing boundary conditions.
- Testing negative scenarios.
- Testing concurrent operations.
- Testing race conditions.
- Testing duplicate requests.
- Testing partial failures.
- Testing recovery behavior.
- Testing integration failures.
- Testing authorization boundaries.
- Testing tenant isolation.
- Testing data integrity.
- Testing security abuse scenarios.
- Testing regression risks.

## 10.3 Test Effectiveness

RED must examine whether existing and newly written tests genuinely detect incorrect behavior.

It must identify:

- Excessive mocking.
- Weak assertions.
- Missing scenarios.
- Tests that pass despite incorrect implementation.
- Tests that verify internal implementation details without meaningful outcomes.
- Tests that hide integration problems.

## 10.4 Evidence-Based Findings

RED must produce findings supported by actual evidence.

The Factory must not manufacture findings merely to demonstrate that RED performed work.

When no relevant defects are found, RED may complete successfully with appropriate evidence of the performed verification.

## 10.5 Root Cause Remediation

Discovered defects must be corrected at their root cause.

Relevant regression tests must be added or improved where appropriate.

## 10.6 Safe Adversarial Execution

Adversarial testing must use appropriate authorized test environments.

It must not introduce uncontrolled destructive operations into production environments.

## 10.7 Evidence Reuse

Valid evidence from previous verification activities may be reused when it remains applicable to the current implementation.

**Acceptance criteria**

- RED can expose a defect missed by ordinary happy-path tests.
- Weak or misleading tests are identified.
- Relevant defects receive root cause fixes and regression verification.
- RED does not generate unsupported findings.
- Adversarial testing does not compromise production systems.

---

# 11. PROVE — Verification and Quality Gates

## 11.1 Verification Objective

Verification (PROVE) must establish objective evidence that the implementation satisfies applicable requirements.

Verification must not rely solely on AI-generated statements claiming success.

The Factory verifies acceptance criteria, test effectiveness, meaningful regression coverage, mandatory project checks, applicable security and VAPT, independent review and successful delivery. A missing prerequisite, failed command, unexecuted assertion or incomplete verification never counts as evidence of success (G11).

## 11.2 Native-First Verification

The Factory must use existing project verification mechanisms wherever they satisfy the requirements.

These may include:

- Native build commands.
- Linting.
- Formatting verification.
- Type checking.
- Unit tests.
- Integration tests.
- End-to-end tests.
- Database tests.
- Static analysis.
- Security scanning.
- Existing CI/CD checks.
- Other project-specific verification.

The Factory manages and coordinates these mechanisms rather than rebuilding them.

## 11.3 Applicable Gate Selection

The Factory must determine applicable verification based on:

- Project requirements.
- Changed functionality.
- Affected components.
- Dependencies.
- Task classification.
- Security impact.
- Regression risks.

The Factory must not run unrelated expensive verification solely because it exists.

Mandatory applicable checks must always run.

## 11.4 Missing Verification Coverage

When the target project lacks verification necessary to establish the correctness or security of the change, the Factory must add appropriate coverage using established project tooling.

It must not introduce an unnecessary proprietary verification framework.

## 11.5 Valid Evidence

Verification evidence must correspond to the implementation being delivered.

Changes that invalidate previous evidence must trigger appropriate revalidation.

Evidence unaffected by a change may be retained.

Implementation, verification and review evidence is kept where its continued validity is demonstrable, and only affected work is repeated. A model or Factory revision change alone does not invalidate prior results. When applicability is uncertain, the affected portion is verified before it is relied on (G12).

## 11.6 Failure Handling

A failed verification gate must trigger diagnosis and remediation.

The Factory must not:

- Ignore failures.
- Disable mandatory checks.
- Weaken tests to obtain a passing result.
- Report failed verification as successful.
- Modify verification requirements solely to permit delivery.

## 11.7 Efficient Reverification

The Factory must rerun only the verification activities affected by subsequent changes, unless broader verification is necessary to establish correctness.

**Acceptance criteria**

- Existing project commands are used when suitable.
- A mandatory failed check prevents delivery readiness.
- Missing necessary coverage is added.
- Verification results are traceable to the final implementation.
- Unaffected valid evidence is not discarded unnecessarily.
- Verification cannot be passed by weakening required tests or gates.

---

# 12. Independent Review and Review Debate

## 12.1 Mandatory Independent Review

Every task must receive at least one independent engineering review.

The reviewer must assess the implementation against:

- Approved requirements.
- Expected behavior.
- Engineering quality.
- Security requirements.
- Test effectiveness.
- Regression risks.
- Relevant project standards.

Review is against the approved requirements and genuine engineering defects. Engineers may challenge an unsupported finding or choose a simpler fix; real disagreements are still resolved independently and fixes receive targeted confirmation (G15).

## 12.2 Proportional Review

Simple and low-risk tasks may receive one independent reviewer.

Substantial, complex, sensitive, or high-severity tasks must receive two independent reviews using different AI models.

A builder cannot approve its own work. Reviewers work in fresh context with risk-appropriate capability, and required planning challenges stay mandatory. If no eligible independent reviewer is available, only the affected work is held (G14).

The number of reviewers must reflect actual engineering risk rather than arbitrary code size.

## 12.3 Reviewer Independence

When two reviews are required, each reviewer must form its initial findings independently.

The second reviewer must not merely repeat or endorse the first review.

Provider diversity is preferred and never mandatory, including for high-risk work: the Model Routing Engine may choose a different eligible model from the same provider when another provider is unavailable. Business rules name no provider and fix no model pairing (G14).

## 12.4 Review Debate

When reviewers materially disagree, the Factory must resolve the disagreement through Review Debate.

The debate must focus on disputed findings rather than repeating complete reviews unnecessarily.

Disagreements must be resolved using:

- Source-code evidence.
- Approved requirements.
- Existing project behavior.
- Relevant tests.
- Reproduction evidence.
- Technical reasoning.

## 12.5 Finding Disposition

Review findings must receive an evidence-based disposition, such as:

- Confirmed.
- Rejected with justification.
- Partially confirmed.
- Fixed and verified.
- Not yet verified.

The Factory must not silently discard unresolved blocking findings.

No fixed limit applies to the number of findings, and no finding format is required beyond what is needed to decide and verify its disposition (G15).

## 12.6 Automatic Remediation

Confirmed actionable findings must be corrected automatically within the approved objective.

Additional user approval must not be required for routine remediation.

## 12.7 Targeted Re-Review

After remediation, the Factory must review the affected implementation and associated risks.

Complete reviews must not be repeated when existing review evidence remains valid.

## 12.8 Review Loop Prevention

For the same underlying finding and the same repair approach, the Factory must permit no more than two repair-and-re-review rounds.

If the same problem appears for the third time, the Factory must stop repeating the same approach.

The third occurrence, after two failed repair-and-re-review rounds, must trigger mandatory Root Cause Analysis and an approach change, without unnecessary paperwork (G15).

This is not a limit of two total reviews for an entire task.

Genuinely new findings must continue to receive appropriate remediation.

## 12.9 Mandatory Root Cause Analysis

When a finding recurs for the third time, the Factory must investigate:

- Why previous attempts failed.
- Whether previous attempts addressed symptoms rather than the cause.
- Whether requirements were misunderstood.
- Whether the engineering approach is incorrect.
- Whether verification is insufficient.
- Whether the current model lacks the required capability.

## 12.10 Mandatory Approach Change

Following Root Cause Analysis, the Factory must materially change its approach based on the identified cause.

Possible actions include:

- Changing the engineering solution.
- Redesigning the affected implementation.
- Changing the verification strategy.
- Improving reproduction evidence.
- Escalating to a stronger model through the existing Model Routing Engine.

Repeating the same repair with different wording is not an acceptable approach change.

## 12.11 Finding Identity and Recurrence

The Factory must identify recurring findings by their underlying behavior, nature, and associated cause.

Changing the wording of a finding must not reset its recurrence count.

## 12.12 Recovery After Approach Change

After changing the approach, the Factory must revalidate affected functionality and relevant review findings.

If the problem remains unresolved, the Factory must use existing recovery and escalation capabilities without entering another unproductive repetition cycle.

Mandatory verification must never be bypassed to escape a review loop.

**Acceptance criteria**

- Every task receives independent review.
- High-risk tasks receive independent reviews from different models.
- Disputed findings are resolved using evidence.
- The third occurrence of the same finding triggers RCA and a substantive approach change.
- Reworded findings retain their recurrence identity.
- New findings are not incorrectly treated as previous findings.
- Unresolved blocking findings prevent delivery.
- Valid previous review evidence is retained where applicable.

---

# 13. Comprehensive Software Quality

## 13.1 Quality Scope

Software quality must include more than successful linting, builds, and test execution.

The Factory must evaluate applicable:

- Functional correctness.
- Code quality.
- Architectural integrity.
- Maintainability.
- Reliability.
- Performance.
- Security.
- Test quality.
- Documentation accuracy.
- Technology-specific engineering standards.

## 13.2 Clean Code

The Factory must produce clear, understandable, maintainable code.

Relevant considerations include:

- Meaningful naming.
- Clear responsibilities.
- Appropriate function design.
- Appropriate module boundaries.
- Understandable control flow.
- Consistent formatting.
- Appropriate comments.
- Clear error handling.
- Appropriate dependency usage.
- Removal of unnecessary dead code.

## 13.3 Engineering Principles

The Factory must apply appropriate engineering principles, including:

- SOLID.
- DRY.
- KISS.
- YAGNI.
- Separation of concerns.
- Appropriate encapsulation.
- Appropriate dependency management.
- Consistency with existing architecture.

These principles must be applied using engineering judgment rather than rigid numerical rules.

A function must not be rejected solely because it exceeds an arbitrary line count.

An interface must not be introduced solely to satisfy a theoretical interpretation of SOLID.

## 13.4 System-Wide Engineering Integrity

The overall correctness, stability, maintainability, and architectural health of the project take precedence over isolated improvements to individual files or functions.

A local improvement must not damage the broader system.

The Factory must not:

- Merge unrelated business rules merely to remove textual duplication.
- Introduce unnecessary abstraction to satisfy design principles.
- Remove required protection to simplify code.
- Remove approved functionality because it is not currently used in a particular execution path.
- Fragment clear code into unnecessary functions.
- Introduce speculative infrastructure or configuration.
- Remove meaningful tests merely to reduce test count.

## 13.5 AI-Generated Failure Mode Prevention

The Factory must detect and prevent applicable AI-generated code failure modes, including:

- Broad error handling that hides real failures.
- False success responses.
- Hallucinated APIs and packages.
- Incorrect assumptions about installed dependencies.
- Unnecessary defensive code inside established trusted boundaries.
- Premature abstraction.
- Speculative configuration.
- Excessive layering.
- Duplicate existing functionality.
- Generic or misleading naming.
- Unnecessary comments.
- Unused code.
- Unreachable branches.
- Incomplete implementations.
- Mock data or fake success paths in production code.
- Plausible-looking but incorrect copied implementations.
- Unnecessary dependencies.
- Unintentional behavior changes during refactoring.
- Removal of required validation or cleanup paths.

## 13.6 Reuse Before Reinvention

Before introducing new functionality, the Factory must determine whether equivalent functionality already exists in:

- The target project.
- The existing framework.
- The programming language standard library.
- Existing installed dependencies.
- Existing infrastructure capabilities.

The Factory must avoid both unnecessary custom implementation and unnecessary new dependencies.

## 13.7 Test Quality

Tests must establish meaningful observable behavior.

The Factory must ensure that applicable tests:

- Verify actual business outcomes.
- Verify relevant side effects.
- Include negative and boundary scenarios.
- Detect realistic defects.
- Use meaningful assertions.
- Avoid excessive mocking.
- Avoid unnecessary duplication.
- Avoid testing framework guarantees without project-specific purpose.
- Preserve meaningful production regression coverage.
- Use real state and value objects where appropriate.
- Use real test infrastructure when infrastructure behavior is under verification.

A database query or migration must not be considered verified solely through a mocked database interaction.

## 13.8 Documentation Quality

Documentation must accurately represent the actual implementation.

The Factory must verify applicable:

- API references.
- Function and class names.
- Configuration keys.
- Environment variables.
- Commands.
- Examples.
- Error behavior.
- Compatibility claims.
- Performance claims.
- Deployment instructions.

Affected documentation must be updated when implementation changes invalidate it.

Unverified claims must not be presented as established facts.

## 13.9 Technology-Specific Quality

The Factory must identify and apply relevant engineering practices for the actual technologies used by the target project.

Framework-specific rules must not be applied to unrelated technologies.

Existing project conventions must be respected when they do not conflict with correctness or mandatory security requirements.

## 13.10 Quality Throughout Execution

Quality must be considered during planning, implementation, adversarial examination, verification, and independent review.

Quality must not be treated exclusively as a final gate.

## 13.11 Evidence-Based Quality Findings

Quality findings must identify:

- The observed problem.
- Supporting evidence.
- Relevant impact.
- An appropriate remediation.

Cosmetic preferences without meaningful engineering impact must not become unnecessary delivery blockers.

## 13.12 Existing Quality Problems

The Factory must distinguish between newly introduced problems and pre-existing problems.

Newly introduced quality problems must be corrected.

Pre-existing problems directly related to the task must be corrected when necessary for correctness, maintainability, or required quality.

Pre-existing unrelated problems that prevent mandatory verification must receive the minimum necessary safe remediation.

Unrelated non-blocking technical debt must be recorded separately rather than expanding every task into a project-wide refactoring exercise.

## 13.13 Quality Reference Material

The following repository may be used as reference material for applicable engineering quality and AI-generated failure modes:

https://github.com/amElnagdy/guard-skills

Relevant reference areas include:

- Clean Code Guard.
- Test Guard.
- Documentation Guard.
- Technology-specific quality guards.

These references do not authorize installing legacy skills or introducing new Factory engines, stages, or proprietary frameworks.

Their useful engineering principles must be incorporated into existing Factory responsibilities.

**Acceptance criteria**

- Passing lint and tests does not conceal meaningful engineering defects.
- The Factory identifies false success paths, excessive mocking, unnecessary abstraction, and duplicated business logic.
- Quality improvements preserve broader system correctness.
- Documentation matches actual implementation.
- Relevant technology-specific requirements are applied.
- Existing unrelated technical debt does not unnecessarily expand task scope.
- Mandatory quality problems are corrected before delivery.

---

# 14. Security and VAPT Coverage

## 14.1 Security Throughout the Lifecycle

Security must be considered throughout planning, implementation, adversarial examination, verification, and independent review.

Security is not exclusively a final scanning activity.

## 14.2 Comprehensive Applicable Security Coverage

The Factory must identify and verify applicable security risks, including:

- Authentication.
- Authorization.
- Access control.
- Privilege escalation.
- Tenant isolation.
- Data exposure.
- Sensitive information handling.
- Input validation.
- Injection vulnerabilities.
- Cross-site scripting.
- Request forgery.
- Replay attacks.
- Duplicate operation risks.
- Race conditions.
- Session management.
- Token handling.
- Secret management.
- Dependency vulnerabilities.
- Business logic abuse.
- Financial integrity.
- Data integrity.
- Infrastructure misconfiguration.
- Unsafe error handling.

Coverage must reflect the actual project and change.

## 14.3 VAPT Capabilities

Applicable VAPT activities must include:

- Static Application Security Testing.
- Dynamic Application Security Testing.
- Software Composition Analysis.
- Secret scanning.
- Penetration testing.
- Business logic security testing.
- Authentication and authorization testing.
- Tenant isolation testing.
- Security regression testing.
- Relevant infrastructure security verification.
- Applicable Cloudflare security verification.
- Independent security review.

The Factory must preserve all required security and VAPT capabilities.

Every applicable security scan, Cloudflare security check, VAPT activity and independent security review is non-waivable. Testing focuses on the changed scope and its surrounding context, within authorized targets. Execution and evidence collection are simplified only where coverage and assurance stay intact. In-scope issues are corrected autonomously; genuinely separate findings are reported without expanding scope (G13).

## 14.4 Behavioral Security Verification

Passing automated security scanners alone must not establish security.

The Factory must verify relevant security behavior through appropriate tests and authorized adversarial activities.

For example, tenant isolation must be verified by demonstrating that unauthorized cross-tenant access is prevented.

## 14.5 Existing Vulnerability Discovery

While analyzing or modifying relevant areas of a project, the Factory must identify pre-existing vulnerabilities discovered during that work.

It must not limit security analysis exclusively to newly added lines of code.

This does not require a complete project-wide penetration test for every task.

## 14.6 Vulnerability Remediation

The Factory must automatically remediate:

- Vulnerabilities introduced by the task.
- Relevant existing vulnerabilities.
- Vulnerabilities that make delivery unsafe.
- Security defects that prevent mandatory gate completion.

Unrelated vulnerabilities that do not require immediate remediation for safe delivery must be documented separately for tracking.

## 14.7 Safe Security Testing

Security verification must use authorized targets and appropriate environments.

Destructive or intrusive security testing must not be performed against production systems without applicable authorization and safeguards.

## 14.8 Security Evidence

Security findings must include meaningful evidence and remediation status.

Applicable verification outcomes must distinguish:

- Passed.
- Failed.
- Fixed and Verified.
- Not Applicable, with justification.
- Not Verified.

Unperformed security verification must not be reported as passed.

## 14.9 Mandatory Security Enforcement

Mandatory security requirements must never be bypassed because of:

- Time constraints.
- Token consumption.
- Model unavailability.
- Review loops.
- Delivery pressure.
- Recovery attempts.
- Implementation complexity.

## 14.10 Security Evidence Reuse

Existing security evidence may be reused only when it remains valid for the current implementation and affected security boundaries.

**Acceptance criteria**

- Relevant security scenarios are identified during planning.
- Applicable VAPT activities are performed.
- Security behavior is verified beyond scanner results where necessary.
- Relevant pre-existing vulnerabilities are identified and handled.
- Unverified security checks are reported honestly.
- Mandatory unresolved security defects prevent delivery.
- Security testing remains within authorized boundaries.

---

# 15. Git and Workspace Management

## 15.1 Task Workspaces

Each task must use an appropriate isolated Git branch and worktree.

Workspace isolation must allow concurrent execution without interfering with unrelated changes.

## 15.2 User Work Preservation

The Factory must preserve existing user changes.

It must not overwrite, discard, or unintentionally include unrelated user modifications.

## 15.3 Native Git Conventions

The Factory must follow applicable repository conventions for:

- Branch naming.
- Commit messages.
- Pull requests.
- Branch protection.
- Required reviews.
- Merge strategies.
- Repository-specific workflows.

## 15.4 Dependency-Aware Branch Management

Task branches must use appropriate base revisions based on actual dependencies and the current repository state.

Changes from required merged tasks (Section 6.5) must be incorporated before dependent implementation or delivery.

## 15.5 Conflict Resolution

The Factory must automatically resolve recoverable Git conflicts.

Conflict resolution must preserve intended behavior and trigger appropriate revalidation.

## 15.6 Pull Request Preparation

The Factory must prepare pull requests containing relevant implementation information, including:

- Task objective.
- Implemented changes.
- Verification results.
- Relevant security results.
- Independent review outcomes.
- Applicable evidence.
- Known remaining limitations.

Each task is published through one publication mechanism and has one pull request. An interrupted and resumed publication must reuse the existing branch and pull request and must not create a duplicate. This does not restrict how many Git commits a task contains.

## 15.7 Smart Workspace Cleanup

Cleanup must occur when the local workspace is no longer required.

For automatic delivery, cleanup must occur after the applicable delivery operations complete.

For manual delivery:

- The Factory must push the completed work.
- Prepare the pull request.
- Monitor applicable CI checks.
- Correct recoverable CI failures.
- Wait until required PR CI verification succeeds.
- Remove the local worktree and local branch when safe.

The remote branch and open pull request must remain available for the user to merge.

## 15.8 Cleanup Safety

Cleanup must not delete:

- Unpushed work.
- Required verification evidence.
- User modifications.
- Active task workspaces.
- Remote branches still required for manual delivery.
- Shared resources required by other tasks.
- Other runs' resources, or any resource not confirmed as owned by this run (G17).

Deferred cleanup must be completed automatically when its prerequisites become satisfied, including after session recovery.

**Acceptance criteria**

- Concurrent tasks use isolated workspaces.
- Existing user changes remain untouched.
- Recoverable merge conflicts are resolved and verified.
- Manual-delivery workspaces remain available until required CI verification succeeds.
- Local cleanup does not remove the remote branch or open pull request required by the user.
- Interrupted cleanup can be resumed safely.

---

# 16. Delivery, Deployment and Task Closure

## 16.1 Delivery Mode Selection

At the beginning of an execution, the Factory must allow the user to select the desired delivery mode.

The choice must be simple and must not introduce unnecessary configuration.

Supported modes:

- Automatic end-to-end delivery.
- Manual delivery.

Automatic merge and deployment require explicit opt-in.

## 16.2 Automatic Delivery

When automatic delivery is selected, the Factory must perform applicable authorized delivery activities, including:

- Preparing the pull request.
- Completing required verification.
- Completing required reviews.
- Resolving recoverable conflicts.
- Merging according to repository policy.
- Executing the applicable deployment workflow, without holding idle execution capacity while it runs.
- Verifying deployment.
- Updating external task status.
- Closing completed tasks.
- Cleaning temporary workspaces.

Only the exact authorized candidate is merged, and only after all mandatory checks pass. A check proven inapplicable under the governing rules does not block the merge; a failure, cancellation or missing result alone proves no such thing. In-scope CI failures are repaired without new owner approval. A merge the Factory performed under its authorization is recognized as its own (G16).

## 16.3 Manual Delivery

When manual delivery is selected, the Factory must:

- Complete implementation.
- Complete required verification.
- Complete independent review.
- Push the changes.
- Prepare the pull request.
- Monitor required CI.
- Resolve recoverable CI failures.
- Perform safe local cleanup when applicable.

The Factory must not automatically merge or deploy the change.

It must clearly report that the pull request awaits user-controlled delivery. The task is SHIPPED when the pull request handover is verified (Section 9.10).

## 16.4 Project-Specific Deployment

The Factory must discover and respect the target project's existing deployment strategy.

Projects may deploy:

- Per task.
- Per merged pull request.
- Per group of changes.
- Per release.
- Through another established deployment process.

The Factory must not impose a universal deployment strategy, or any deployment where none is owed.

## 16.5 Deployment Verification

When deployment is required and authorized, the Factory must verify the actual deployment outcome using applicable project mechanisms.

A successful merge must not be reported as successful deployment.

## 16.6 Accurate Completion Status

The Factory must distinguish between:

- Implementation complete.
- Verification complete.
- Review complete.
- SHIP_READY.
- Pull request created.
- SHIPPED.
- Merged.
- Deployed.
- Closed.
- Blocked.

A task must not be reported as fully delivered when required delivery operations remain incomplete.

Outstanding cleanup is reported separately from delivery (G17, G18).

## 16.7 Non-Blocking Manual Delivery

Tasks awaiting manual merge or deployment must not unnecessarily block independent approved tasks.

Actual dependencies must still be respected.

**Acceptance criteria**

- Automatic delivery occurs only after explicit opt-in.
- Manual delivery does not merge or deploy automatically.
- Deployment follows existing project policy.
- Failed deployment is not reported as successful.
- Task closure reflects actual required completion.
- Independent tasks continue while unrelated manual delivery remains pending.

---

# 17. Self-Healing and Automatic Recovery

## 17.1 Automatic Failure Detection

The Factory must automatically detect relevant execution problems, including:

- Failed commands.
- Failed verification.
- Failed implementation attempts.
- Stalled execution.
- Interrupted processes.
- Unavailable models.
- Unavailable services.
- Inconsistent execution state.
- Failed integrations.
- Repeated unsuccessful remediation.

## 17.2 Root Cause Diagnosis

The Factory must investigate the underlying cause of a failure before repeatedly applying the same recovery action.

Recovery must address the actual problem rather than merely suppressing its symptoms.

## 17.3 Automatic Recovery

The Factory must automatically recover from failures that can be resolved within the approved scope.

Recovery may include:

- Correcting implementation.
- Repairing tests.
- Restoring valid execution context.
- Reconnecting available services.
- Resolving conflicts.
- Recreating invalid temporary resources.
- Reusing valid completed work.
- Retrying a recoverable operation when there is evidence that its cause was resolved (Section 17.4).
- Changing the engineering approach.
- Escalating to a more capable model.

## 17.4 Progress-Based Recovery

Repeated attempts must demonstrate meaningful progress.

The Factory must not enter indefinite loops that repeat equivalent unsuccessful operations.

When the current approach stops producing progress, the Factory must diagnose the problem and change its approach or escalate.

A recoverable failure is continued from the last valid checkpoint, without arbitrary retry cutoffs or blind repetition. The Factory stops only for a genuine unresolved blocker or a deliberate owner stop (Section 18.3) (G09).

Environmental failures (an unavailable service, a database connection failure, an occupied port) are recovered by a retry only when there is evidence that the cause was resolved. Recovery does not require an artificial code change, preserves the original failure evidence, and needs no owner approval. A failed check on unchanged work is never re-run merely to obtain a passing result. The mechanism that discarded a failed check's evidence so unchanged work could be re-run (UNIT_CLEAR) is retired.

## 17.5 Targeted Resume

Recovery must resume from the last valid execution point whenever possible.

Completed work and valid verification evidence must not be discarded unnecessarily.

## 17.6 Model Escalation

When the current model cannot resolve a problem or repeatedly fails to make meaningful progress, the Factory must escalate to a more capable model when available.

Escalation must use the existing Model Routing Engine.

Relevant context, previous attempts, findings, and evidence must be preserved.

## 17.7 Automatic Model Fallback

When a required model becomes unavailable because of quota, service availability, or another temporary limitation, the Factory must automatically select an appropriate available alternative when possible.

Fallback must preserve required review independence and engineering quality.

The Factory must not silently downgrade mandatory verification requirements.

## 17.8 Availability Recovery

When previously unavailable required capabilities become available again, or another blocking condition changes, the Factory must automatically reconsider and resume affected eligible work (G09).

## 17.9 Independent Task Continuation

A failed or blocked task must not unnecessarily stop independent tasks.

## 17.10 Exceptional Escalation to the User

The Factory must involve the user only when a genuine external prerequisite or decision cannot be resolved autonomously.

The Factory must explain:

- The actual blocker.
- The attempted recovery.
- The remaining required action.
- The affected tasks.

**Acceptance criteria**

- Recoverable failures are detected and corrected automatically.
- Repeated unsuccessful attempts trigger a changed approach.
- Model escalation preserves previous context and evidence.
- Model fallback continues work without bypassing mandatory requirements.
- Recovery resumes from valid completed work.
- Independent tasks continue during unrelated failures.

---

# 18. Session Persistence and Resume

## 18.1 Durable Execution State

The Factory must preserve execution state independently of the AI model's context window.

Persisted information must include applicable:

- Project identity.
- Approved plans.
- Task classification.
- Execution queue.
- Task dependencies.
- Current lifecycle stages.
- Completed operations.
- Active operations.
- Verification evidence.
- Review findings.
- Recovery history.
- Delivery state.
- Workspace references.
- External task references.
- Relevant model routing decisions.

## 18.2 Context Independence

The Factory must not rely on conversational memory alone to preserve execution progress.

Context compaction or model replacement must not cause loss of approved work or execution state.

## 18.3 Explicit Resume After Reopening

When the user reopens the Factory after a previous session ended, the Factory must identify available unfinished execution.

It must display a readable summary of the previous state.

Previously authorized work interrupted by an unexpected crash, a process interruption or a machine reboot must resume automatically, without waiting for the user (Product Owner decision, ASTF-218).

The Factory must wait for a simple explicit resume instruction only when the owner intentionally stopped that execution: the Factory's stop command or a deliberate terminal interrupt (Ctrl-C). The stop is respected until the owner requests resumption; any other interruption is not a stop.

The user must not be required to repeat the original task descriptions or approve already approved plans again.

## 18.4 Automatic Recovery During Active Execution

Internal context interruptions, subagent interruptions, or recoverable process failures occurring while the Factory is actively executing must be recovered automatically.

The explicit resume requirement applies only to an execution the owner intentionally stopped (18.3), not to routine internal recovery.

## 18.5 State Reconciliation

Before resuming, the Factory must reconcile persisted state with actual external state, including applicable:

- Git branches.
- Worktrees.
- Commits.
- Pull requests.
- CI results.
- Merge status.
- Deployment status.
- External task status.
- Existing verification evidence.

The Factory must not blindly trust stale execution records.

## 18.6 Duplicate Operation Prevention

Resuming execution must not unnecessarily repeat completed operations or create duplicate pull requests, commits, deployments, or external task updates (see Section 15.6).

## 18.7 Resume Without Reapproval

Previously approved plans remain approved unless the objective, functional scope, acceptance outcomes or authority change (Section 7.1); only the affected task returns to the owner (G02).

Routine recovery and plan adjustments must not require renewed approval.

**Acceptance criteria**

- Execution can be interrupted and reopened without losing approved plans.
- The Factory displays the previous execution state.
- Interrupted authorized work resumes automatically after a crash, interruption or reboot; execution waits for explicit resume only after an intentional owner stop (ASTF-218).
- Internal active-session interruptions recover automatically.
- Actual Git and delivery state is reconciled before continuing.
- Completed operations are not duplicated unnecessarily.

---

# 19. Reporting and Execution Visibility

## 19.1 Periodic Execution Status

During active execution, the Factory must provide concise periodic status updates.

Updates should include:

- Active tasks.
- Current execution stages.
- Completed tasks.
- Queued tasks.
- Blocked tasks.
- Significant recovery activity.
- Relevant delivery progress.

Periodic reporting must remain independent of host-admission or resource-monitoring mechanisms.

## 19.2 Non-Interruptive Reporting

Reporting must not unnecessarily interrupt task execution.

Optional reporting never blocks execution and preserves privacy (G18).

Displaying already recorded execution state must not require an AI model invocation.

## 19.3 Significant Event Notifications

The Factory must report significant events when appropriate, including:

- Task completion.
- Major verification failures.
- Model escalation.
- Genuine external blockers.
- Successful recovery.
- Merge completion.
- Deployment completion.
- Factory bugs requiring tracking.

Routine internal operations must not overwhelm the user with unnecessary messages.

## 19.4 On-Demand Status

The user must be able to request current execution status at any time.

The Factory must report actual recorded state rather than speculative progress.

## 19.5 Task Completion Reports

Completed tasks must receive concise reports describing:

- What was implemented.
- Verification outcome.
- Review outcome.
- Security outcome.
- Delivery status.
- Outstanding cleanup, separately from delivery.
- Relevant remaining limitations and effort.

Detailed supporting evidence must remain available without requiring it to be displayed in every progress message.

## 19.6 Sprint Completion Reports

Group and sprint execution must provide a final summary containing:

- Completed tasks.
- SHIPPED tasks.
- Merged tasks.
- Deployed tasks.
- Closed tasks.
- Tasks awaiting manual delivery.
- Blocked tasks.
- Unresolved issues.
- Relevant Factory bugs.
- Available execution metrics.

## 19.7 Evidence-Based Reporting

The Factory must not report estimated or assumed success as verified success.

Reports must clearly distinguish completed work, pending work, failed work, and unverified work.

**Acceptance criteria**

- Periodic updates accurately reflect recorded execution state.
- Reporting does not require unnecessary AI calls.
- Significant failures and recoveries are visible.
- Task reports distinguish SHIP_READY, SHIPPED, merged and deployed.
- Final reports identify completed and remaining work clearly.

---

# 20. Performance and Execution Efficiency

## 20.1 Context Efficiency

The Factory must provide each model or subagent with the context necessary for its responsibility.

It must avoid repeatedly sending complete conversation history, unrelated repository contents, or irrelevant execution information.

Context reduction must not remove information required for correctness.

## 20.2 Elimination of Redundant Work

The Factory must avoid unnecessarily repeating:

- Project discovery.
- Repository analysis.
- Planning.
- Builds.
- Test execution.
- Security verification.
- Independent reviews.
- Root cause analysis.
- Environment preparation.
- Previously completed delivery operations.

Reuse is permitted only when the previous result remains valid.

## 20.3 Efficient Subagent Utilization

Subagents must have meaningful and clearly defined responsibilities.

The Factory must not create additional subagents merely to perform simple operations that can be executed directly.

Multiple subagents may perform related responsibilities when independent analysis, debate, or another approved capability requires it.

## 20.4 Deterministic-First Execution

Any operation that can be reliably handled by deterministic software must not require an AI model.

Deterministic operations include applicable:

- Lifecycle management.
- Queue management.
- Execution-slot management.
- Running known commands.
- Reading command exit status.
- Recording execution state.
- Retrieving pull request status.
- Checking known prerequisites.
- Displaying recorded status.
- Performing routine cleanup.
- Enforcing established execution conditions.

AI models should be used for activities requiring:

- Understanding.
- Analysis.
- Planning.
- Software implementation.
- Engineering judgment.
- Adversarial reasoning.
- Independent review.
- Complex diagnosis.
- Root cause analysis.
- Engineering decision-making.

## 20.5 Measurable Execution Efficiency

The Factory must retain available execution metrics, including:

- Execution duration.
- Stage duration.
- Model invocations.
- Token consumption.
- Repeated operations.
- Recovery attempts.
- Review rounds.
- Relevant delivery duration.

Metrics must support diagnosis and improvement.

They must not become host-admission restrictions or speculative execution blockers.

## 20.6 Quality-Preserving Optimization

Performance and cost improvements must not reduce mandatory functional, security, quality, review, or verification coverage.

**Acceptance criteria**

- Deterministic operations execute without unnecessary model calls.
- Valid previous evidence is reused.
- Context provided to subagents is relevant to their responsibilities.
- Available metrics identify repeated or inefficient work.
- Optimization preserves mandatory quality and security requirements.

---

# 21. Engine, Harness and Execution Reliability

## 21.1 Engine-Led Execution

The Engine must control the execution lifecycle. Engine-controlled execution is mandatory for every task; no engine-less, manual or degraded execution route exists.

It must determine:

- Current execution state.
- Applicable next actions.
- Ready tasks.
- Completed operations.
- Required prerequisites.
- Stage transition conditions.
- Scheduling decisions.
- Recovery continuation.

The AI model must not be responsible for remembering or manually coordinating routine execution control.

## 21.2 Harness Reliability

The Harness must provide reliable execution of applicable commands, tools, and subagents.

It must accurately distinguish:

- Successful execution.
- Failed execution.
- Active execution.
- Interrupted execution.
- Stalled execution.
- Execution that is not producing meaningful progress.

## 21.3 Consistent Execution State

The Factory must maintain an authoritative and consistent execution state.

Conflicting state between the Engine, Harness, queue, and subagents must not cause duplicate work, incorrect transitions, or unnecessary blocking.

This requirement defines behavior rather than prescribing a new storage architecture.

## 21.4 Reliable Stage Transitions

When all required completion conditions are satisfied, the Engine must automatically perform the applicable next transition.

A task must not remain in a completed stage because a model forgot to trigger the next operation.

## 21.5 Execution Liveness

When a correct, authorized, safe next action exists, the Factory must continue execution.

Internal procedural conditions must not create unnecessary deadlocks.

## 21.6 No Artificial Deadlocks

A task that is genuinely capable of continuing must not become permanently blocked because internal Factory rules eliminate every available execution path.

Such a condition must be treated as a Factory defect.

## 21.7 Deterministic Enforcement

Applicable lifecycle conditions, evidence validity, and mandatory execution prerequisites must be enforced reliably.

Enforcement must not depend solely on model memory or voluntary compliance with instructions.

## 21.8 Functional Responsibility Boundaries

Existing components must maintain clear responsibilities.

The Engine controls execution.

The Harness executes operations and returns reliable outcomes.

AI subagents perform engineering activities requiring intelligence.

The Harness is not a mandatory proxy for engineers' direct use of authorized tools (Section 9.2). Engine lifecycle control and evidence requirements are unchanged (G06).

These responsibilities must be achieved through improvement of the existing Factory, not through an assumed architectural replacement.

**Acceptance criteria**

- Completed stages transition automatically.
- The Harness reports actual operation outcomes.
- Conflicting internal state is detected and reconciled.
- Eligible tasks do not remain indefinitely idle.
- Mandatory execution requirements cannot be bypassed by model forgetfulness.
- Existing components are improved without unnecessary architectural replacement.

---

# 22. Factory Self-Diagnostics and GitHub Bug Tracking

## 22.1 Internal Defect Detection

The Factory must identify defects in its own behavior and distinguish them from defects in the target project.

Examples of Factory defects include:

- Failure to schedule an eligible task.
- Failure to transition between completed stages.
- Incorrect model routing.
- Loss of execution state.
- Incorrect evidence handling.
- Unnecessary repeated verification.
- Incorrect workspace cleanup.
- Artificial execution deadlocks.
- Incorrect recovery behavior.

## 22.2 Automatic Internal Recovery

When an internal problem can be resolved using existing recovery capabilities, the Factory must recover automatically.

Recovery must preserve completed work and mandatory quality and security requirements.

## 22.3 No Runtime Self-Modification

The Factory must not modify its own source code while executing tasks for another project.

A Factory defect requiring a source-code change must enter an independent Factory development lifecycle.

The Factory must not change its own Engine, Harness, routing rules, or enforcement mechanisms as an uncontrolled runtime recovery action.

## 22.4 Automatic GitHub Issue Creation

When the Factory identifies a confirmed internal defect requiring a source-code change, it must automatically create a GitHub Issue in the Factory repository.

The issue must include applicable:

- Clear title.
- Expected behavior.
- Actual behavior.
- Impact.
- Reproduction steps.
- Relevant evidence.
- Factory version.
- Relevant execution state.
- Root cause analysis.
- Recovery performed.
- Suggested acceptance criteria.

If the root cause is not confirmed, the issue must explicitly state the uncertainty and provide the available evidence.

The Factory must not invent a root cause.

## 22.5 Duplicate Issue Prevention

Before creating a new issue, the Factory must check whether the same underlying problem is already tracked.

When an existing issue represents the same defect, the Factory must update it with relevant new evidence instead of creating an unnecessary duplicate.

## 22.6 Non-Blocking Bug Reporting

GitHub issue creation must not unnecessarily stop target-project execution.

If GitHub is unavailable, the Factory must preserve the report and retry when the service becomes available.

## 22.7 Diagnostic Privacy

Factory bug reports must not expose:

- Secrets.
- Credentials.
- Private target-project source code.
- Sensitive customer information.
- Confidential business information.
- Other unauthorized project data.

Diagnostic evidence must be sanitized appropriately, especially when the Factory repository is public.

## 22.8 Bug Traceability

The Factory must preserve the GitHub Issue reference associated with the detected defect.

Relevant execution reports must distinguish:

- The original Factory defect.
- Temporary recovery.
- Permanent remediation still required.
- Associated GitHub Issue.

## 22.9 Continued Target-Project Execution

When a safe alternative execution path exists, the Factory must continue the authorized target-project work while recording the Factory defect for independent remediation.

**Acceptance criteria**

- An internal scheduling defect is distinguished from a target-project implementation defect.
- Recoverable internal failures are handled automatically.
- Confirmed source-code defects create or update GitHub Issues.
- Duplicate defects do not generate unnecessary duplicate issues.
- GitHub unavailability does not unnecessarily stop independent work.
- Diagnostic reports contain no unauthorized sensitive information.
- The Factory does not modify its own source code during unrelated project execution.

---

# 23. Installation and Version Management

## 23.1 Simple Installation

The Factory must be straightforward to install and use.

Installation must not require unnecessary manual configuration or modifications to every target project.

## 23.2 Automatic Update Notification

At startup, the Factory must check for a newer stable release when the relevant service is available.

When an update exists, the Factory must notify the user.

The notification must not interrupt or prevent execution.

## 23.3 Explicit Update Authorization

The Factory must update only after an explicit user instruction.

It must not automatically install a new version or change the running version during active execution.

After an explicit upgrade, compatible work continues from preserved approvals, checkpoints and valid evidence through authorized handover, repeating only affected steps (G18).

## 23.4 Backward Compatibility

Updates must preserve applicable:

- Discovered project information.
- Project configuration.
- Approved plans.
- Completed tasks.
- Incomplete tasks.
- Execution state.
- Verification evidence.
- Review results.
- External integration settings.

Users must not be required to repeat onboarding after every update.

## 23.5 Safe Update and Rollback

An unsuccessful update must not leave the Factory unusable or destroy saved execution state.

The previous working version must remain recoverable.

## 23.6 Version Traceability

Each execution must record the Factory version used.

Factory bug reports and execution evidence must be traceable to the responsible version. Runtime identity stays verifiable, and a version difference alone does not block compatible work (G18).

## 23.7 Non-Blocking Update Checks

Failure to check for updates must not prevent Factory startup or task execution.

**Acceptance criteria**

- The Factory can be installed without unnecessary target-project changes.
- A newer stable version produces a notification without automatic installation.
- Active execution retains its existing version.
- Updates preserve saved execution state.
- A failed update permits recovery to the previous working version.
- Unavailable update services do not block execution.

---

# 24. Factory Testing and Acceptance

## 24.1 Factory Quality Standards

The Factory itself must satisfy the applicable software quality, security, maintainability, and engineering standards it applies to target projects.

Being a development tool does not exempt the Factory from these standards.

## 24.2 Requirements-Based Testing

Factory verification must demonstrate approved business behavior.

Every testable requirement must have appropriate verification evidence.

Passing internal component tests alone does not establish compliance with business requirements.

## 24.3 Component Integration Testing

The Factory must verify interaction between existing components.

Verification must include relevant interactions between:

- Engine.
- Harness.
- Queue.
- Model routing.
- Execution state.
- Verification mechanisms.
- Review mechanisms.
- Recovery mechanisms.
- Delivery integrations.

## 24.4 End-to-End Execution Testing

The Factory must provide repeatable end-to-end verification of complete execution workflows.

Required scenarios include applicable:

### Single Task Execution

A task progresses from intake through planning, implementation, verification, review, and selected delivery mode.

### Sprint Execution

Multiple approved tasks execute and reach accurate completion outcomes.

### Parallel Execution

Independent tasks execute concurrently.

### Slot Release

A slot is released when its task is SHIPPED or parked (Section 8.1), and an eligible task starts when an execution slot becomes available.

### Cross-Wave Execution

A later-wave task starts without waiting for unrelated earlier-wave tasks.

### Dependencies

Dependent tasks wait for actual prerequisites (for a code dependency, the actual merge) while independent tasks continue.

### Resource Sharing

Compatible tasks share appropriate resources and conflicting tasks receive isolation.

### Model Routing

Models are selected according to applicable task classification and responsibility.

### Model Escalation

An unsuccessful model is escalated when meaningful progress stops.

### Model Fallback

Unavailable models are replaced by appropriate alternatives when possible.

### Planning Debate

Applicable high-risk plans receive independent challenge.

### Independent Review

Required reviewers provide independent assessments.

### Review Debate

Material disagreements are resolved through evidence.

### Review Loop Prevention

A third occurrence of the same finding triggers RCA and a changed approach.

### Session Resume

Interrupted execution resumes without losing completed work.

### Automatic Delivery

Authorized automatic delivery completes applicable merge, deployment, closure, and cleanup.

### Manual Delivery

The Factory prepares and verifies the pull request without unauthorized merge or deployment, and the task is SHIPPED after verified handover.

### Publication

An interrupted and resumed publication yields one pull request and no duplicate.

### Self-Healing

Recoverable failures are detected, diagnosed, and resolved automatically.

### Factory Bug Reporting

Internal defects create or update appropriate GitHub Issues.

### Workspace Cleanup

Temporary workspaces and resources are removed without deleting required work.

## 24.5 Regression Prevention

Every fixed Factory defect must receive a regression test when the defect is testable.

The regression test must be shown to detect the defect and to pass on the remediation. A failing-first sequence is one way to show this, not a required one (G11).

Passing unrelated existing tests is not sufficient evidence that the reported defect was corrected.

## 24.6 Failure and Recovery Testing

Factory tests must include applicable:

- Process failures.
- Service unavailability.
- Model unavailability.
- Interrupted execution.
- Invalid execution state.
- Git conflicts.
- Verification failures.
- Review recurrence.
- Deployment failures.
- Cleanup failures.
- External integration failures.

Verification must demonstrate recovery behavior and accurate handling of genuinely unrecoverable prerequisites.

## 24.7 Meaningful Verification Evidence

Tests must demonstrate observable required outcomes.

Mocks must not conceal integration defects.

Tests that verify internal state without demonstrating the required behavior are insufficient when the behavior depends on component interaction.

## 24.8 Efficient Factory Verification

The Factory must use conventional, efficient, repeatable testing approaches.

Focused deterministic tests and small test projects should be used when they provide sufficient evidence.

Real AI models must be used when verification genuinely depends on model behavior.

A complete real-world sprint must not be required for every small Factory change.

## 24.9 Incremental Acceptance

Each Factory improvement must have clear acceptance criteria.

Improvements must be implemented, tested, reviewed, merged, and closed independently where practical.

Verification must not be deferred until the end of a large improvement program.

## 24.10 No Artificial Pilot Dependencies

A broad or lengthy pilot must not become a prerequisite for accepting an independent fix that can be demonstrated through reliable focused verification.

Real-world testing must have a defined objective and provide meaningful additional evidence.

**Acceptance criteria**

- Every testable business requirement has relevant verification evidence.
- Integration tests demonstrate actual component interaction.
- End-to-end tests cover the approved execution workflows.
- Fixed defects receive meaningful regression coverage.
- Failure and recovery scenarios are verified.
- Focused improvements can be accepted without unrelated lengthy pilots.
- Passing tests demonstrate actual behavior rather than artificial success.

---

# 25. Mandatory Product-Wide Invariants

The following requirements apply across all Factory capabilities and take precedence over conflicting procedural interpretations.

1. The existing Factory must be improved rather than unnecessarily rebuilt.

2. The Factory must preserve all approved capabilities.

3. The Factory must not return to independently operated legacy skills.

4. The Factory must not introduce unnecessary architectural layers or frameworks.

5. The Factory must use native project tooling whenever suitable.

6. Deterministic software must control deterministic execution operations.

7. AI models must be used where engineering intelligence is required.

8. Approved work must execute autonomously without additional routine approval checkpoints.

9. Planning waves must not become execution barriers.

10. Available execution slots must be used for eligible approved tasks.

11. Host admission and resource-based execution gates must not be introduced.

12. Compatible resources should be shared and conflicting resources isolated.

13. Every task must receive independent review.

14. Complex and sensitive tasks must receive appropriately stronger independent verification.

15. The third occurrence of the same review finding must trigger RCA and a substantive approach change.

16. Mandatory quality gates must not be bypassed.

17. Mandatory security gates and applicable VAPT coverage must not be bypassed.

18. Passing tests alone must not establish correctness when the tests are inadequate.

19. Valid evidence must be reused where appropriate.

20. Recovery must preserve completed work whenever possible.

21. Independent tasks must continue when unrelated tasks are blocked.

22. Automatic delivery requires explicit opt-in.

23. A previous execution resumes automatically after a crash, interruption or reboot; explicit resume is required only after an intentional owner stop (ASTF-218).

24. Factory updates require explicit authorization.

25. Factory defects requiring source changes must be tracked through GitHub Issues.

26. The Factory must not modify its own source code during unrelated target-project execution.

27. Reporting must reflect actual execution outcomes.

28. Engineering principles must serve overall project correctness and health.

29. Improvements must be supported by evidence rather than theoretical architectural preferences.

30. No mandatory capability may be removed merely to reduce execution time, token consumption, or implementation complexity.

31. Every task runs under the Engine; no engine-less, manual or degraded execution route exists.

32. No waiver may bypass a mandatory quality, security, authorization or verification requirement.

33. A code dependency is satisfied only by the actual merge; a task with live work holds its execution slot until SHIPPED, while a parked or externally waiting task releases idle capacity and retains ownership, state and evidence.

34. Each task has one publication mechanism and one pull request.

---

# 26. Independent Implementation Assessment

## 26.1 Assessment Objective

After Product Owner approval of this document, two independent reviewers using different models (Section 12.3) must assess the existing Factory implementation against the approved requirements.

The purpose is to identify what prevents the existing Factory from reliably delivering the required business behavior.

The assessment must not assume that the current implementation is correct merely because it exists.

It must also not assume that a new architecture is necessary.

## 26.2 Independent Assessment

The two reviewers must perform their initial assessments independently (G14).

Each reviewer must examine the actual repository, relevant implementation, tests, documentation, and available execution evidence.

The reviewers must identify both:

- Previously known problems.
- Previously undiscovered problems.

## 26.3 Requirement Compliance Classification

Each requirement must receive an evidence-based implementation assessment.

Suggested dispositions:

- Implemented and Verified.
- Implemented but Not Sufficiently Verified.
- Partially Implemented.
- Not Implemented.
- Incorrectly Implemented.
- Conflicting Implementation.
- Not Applicable, with justification.

An implementation must not be marked verified solely because a corresponding function, configuration, or test exists.

## 26.4 Required Finding Information

Each confirmed finding must include:

- Affected business requirement.
- Observed implementation behavior.
- Expected behavior.
- Supporting source-code or execution evidence.
- Root cause.
- Actual impact.
- Relevant affected components.
- Recommended remediation.
- Required regression or acceptance verification.

Unconfirmed findings must be clearly identified as such.

## 26.5 Root Cause Analysis

The reviewers must distinguish between symptoms and underlying causes.

Multiple observed problems caused by the same underlying defect should be identified and grouped appropriately.

The assessment must explain why existing implementation, tests, or enforcement mechanisms failed to prevent or detect the problem.

## 26.6 Complexity Assessment

The reviewers must identify unnecessary complexity that contributes to:

- Execution failures.
- Artificial deadlocks.
- Redundant verification.
- Excessive model invocations.
- Conflicting state.
- Difficult recovery.
- Maintenance difficulty.
- Unnecessary operational overhead.

Simplification recommendations must preserve all approved capabilities.

## 26.7 Assessment Restrictions

The initial assessment is read-only.

The reviewers must not:

- Modify the Factory.
- Start implementation.
- Introduce a replacement architecture.
- Remove approved capabilities.
- Create unnecessary experimental pilots.
- Treat theoretical improvements as confirmed defects without evidence.

## 26.8 Findings Reconciliation

After independent assessments are complete, the findings must be reconciled.

Reconciliation must:

- Identify overlapping findings.
- Resolve material disagreements using evidence.
- Remove unsupported findings.
- Confirm root causes.
- Identify missing verification.
- Establish actual dependencies.
- Preserve all confirmed problems.

---

# 27. Implementation Backlog and Improvement Process

## 27.1 Backlog Creation

Confirmed findings must be converted into a practical implementation backlog.

Tasks must be small, clearly defined, independently verifiable, and independently deliverable where practical.

## 27.2 Task Definition

Each improvement task must include:

- Clear objective.
- Related business requirements.
- Confirmed problem.
- Root cause.
- Expected behavior.
- Implementation scope.
- Relevant dependencies.
- Acceptance criteria.
- Required regression tests.
- Applicable quality and security verification.

## 27.3 Prioritization

Priorities must reflect actual impact on:

- Correctness.
- Security.
- Execution reliability.
- Delivery completion.
- Recovery.
- User experience.
- Maintainability.
- Execution efficiency.

The backlog must not prioritize theoretical architectural work over verified operational problems without justification.

## 27.4 Incremental Implementation

Approved improvements must proceed through conventional software development:

1. Select a defined task.
2. Confirm the root cause.
3. Implement the necessary correction.
4. Add or improve regression coverage.
5. Execute applicable verification.
6. Perform independent review.
7. Resolve confirmed findings.
8. Merge the verified improvement.
9. Close the task.
10. Continue with the next eligible task.

Independent tasks may execute concurrently where appropriate.

## 27.5 Preservation of Working Capabilities

Existing working capabilities must remain operational throughout the improvement process.

A replacement implementation must not remove required behavior.

## 27.6 Progress Measurement

Progress must be measured by:

- Confirmed problems resolved.
- Requirements verified.
- Regression tests added.
- Improvements merged.
- Tasks closed.
- Remaining verified problems.

Installation, theoretical designs, documentation alone, or unmerged implementation must not be treated as completed engineering improvements.

## 27.7 Final Requirements Verification

After the improvement backlog is completed, the Factory must be assessed against the approved requirements.

Final verification must identify:

- Requirements satisfied.
- Supporting evidence.
- Remaining limitations.
- Unresolved defects.
- Any requirements not yet verified.

The Factory must not be declared fully compliant or ready solely because the implementation backlog is empty.

---

# 28. Original Requirements Coverage Register

This document consolidates the original BR-001 through BR-220 discussions by functional responsibility.

The following register preserves traceability at the original requirement-group level.

| Original requirements | Consolidated coverage |
|---|---|
| BR-001–010 | Product definition, objectives, scope, and development direction |
| BR-011–019 | Deep understanding, scenario discovery, impact analysis, planning and testing |
| BR-020–024 | Readable plans and meaningful approval |
| BR-025–034 | Planning waves, unified approval, global queue and cross-wave execution |
| BR-035–040 | Controlled autonomy, scope flexibility and purpose-based rules |
| BR-041–045 | Execution slots, no host admission, resource sharing, isolation and cleanup |
| BR-046–050 | Engine-controlled lifecycle and targeted recovery |
| BR-051–057 | RED adversarial testing |
| BR-058–066 | PROVE, native verification, applicable gates and evidence validity |
| BR-067–078 | Independent review, review debate and finding resolution |
| BR-079–090 | Task classification, model routing and proportional review |
| BR-091–098 | Automatic and manual delivery, deployment and closure |
| BR-099–114 | Self-healing, recovery, model escalation and fallback |
| BR-115–123 | Persistent execution state and explicit session resume |
| BR-124–132 | Reporting, periodic status and execution visibility |
| BR-133–139 | Automatic project onboarding |
| BR-140–145 | Task sources and external integrations |
| BR-146–155 | Git, worktrees, conflict resolution and smart cleanup |
| BR-156–166 | Security and VAPT coverage |
| BR-167–176 | Comprehensive quality and system-wide engineering integrity |
| BR-177–183 | Execution efficiency and deterministic-first operation |
| BR-184–190 | Engine, Harness and execution reliability |
| BR-191–198 | Factory self-diagnostics and GitHub bug tracking |
| BR-199–205 | Installation and version management |
| BR-206–210 | Review loop prevention, RCA and approach change |
| BR-211–220 | Factory testing and acceptance |

This register provides capability-level traceability. It does not claim verbatim reproduction of every original requirement or individual ID-level equivalence where the earlier wording has been reconstructed from approved decisions.

---

# 29. Final Approval and Change Control

This document defines the intended business behavior of the Agentic Software Factory.

It does not prescribe a replacement architecture.

The approved requirements must become the source of truth for evaluating and improving the existing implementation.

Where the existing implementation conflicts with an approved requirement, the conflict must be investigated and resolved.

Where the existing implementation already satisfies a requirement, it should be preserved unless a demonstrated improvement is necessary.

Any proposed removal or material alteration of an approved business capability requires an explicit Product Owner decision.

The Product Owner decision of 2026-12-13 (G01–G18) is integrated in Sections 1–29. Where it conflicts with earlier wording, invariants, Jira acceptance criteria, instructions or assumptions, including Appendix A, it governs. It grants no new permission and relaxes no mandatory safety, authority, verification or independence requirement.

Appendix A records the decisions integrated into this document. Where Appendix A and Sections 1–29 differ, Sections 1–29 govern.

Routine engineering decisions necessary to implement approved capabilities do not require repeated approval.

The final objective is a reliable, autonomous, efficient, secure, maintainable software execution product that performs real engineering work consistently and delivers verifiable results.

**End of Document.**

---

# Appendix A. Decision Register (Historical)

This register records where each approved Product Owner decision is stated in this document and where its source can be found. It adds no requirement. Sections 1–29 are the requirements.

## A.1 Integrated decisions

| # | Approved decision | Stated in | Source |
|---|---|---|---|
| 1 | One unified execution lifecycle for one or many tasks | §9.1 | PO decision 2026-12-03 |
| 2 | Mandatory Engine-controlled execution; no engine-less fallback | §9.1, §21.1, §25 item 31 | Jira ASTF-182 |
| 3 | AI agents do the assigned engineering work; they do not control lifecycle transitions | §9.8, §21.8 | Original requirements |
| 4 | Autonomous planning, classification, reviews and debate | §5.7, §7.1, §12.4 | PO decision 2026-12-03 |
| 5 | One final consolidated plan approval | §6.2, §7.1 | Original requirements; PO decision 2026-12-03 |
| 6 | Automatic execution after approval | §6.2, §7.1 | PO decision 2026-12-03 |
| 7 | Technical autonomy within the approved business objective | §7.2, §7.3 | Original requirements |
| 8 | No routine owner approval for technical adjustments, security remediation, base drift or recovery | §6.6, §7.1 | Jira ASTF-133 |
| 9 | No security or test waivers that bypass mandatory assurance | §7.4, §25 item 32 | PO decision 2026-12-03 |
| 10 | Retirement of UNIT_CLEAR and blind retries | §17.4 | Jira ASTF-133, ASTF-183 |
| 11 | Evidence-based environmental recovery without artificial code changes | §17.4 | Jira ASTF-133 |
| 12 | A code dependency requires the actual merge | §6.5, §25 item 33 | Jira ASTF-157 |
| 13 | Execution slots are released at SHIPPED | §8.1, §9.10 | Jira ASTF-143 |
| 14 | Automatic mode: SHIPPED after verified merge | §9.10, §16.2 | Jira ASTF-143 |
| 15 | Manual mode: SHIPPED after verified PR handover | §9.10, §16.3 | Jira ASTF-143 |
| 16 | Deployment monitoring does not retain an execution slot | §8.1, §16.2 | Jira ASTF-143 |
| 17 | Agreed concurrency, no host admission or CPU/memory-based restrictions | §8.1, §8.2, §25 item 11 | Original requirements; Jira ASTF-129 |
| 18 | One publication mechanism and one PR per task (no commit-count restriction) | §15.6, §25 item 34 | Jira ASTF-155 |
| 19 | Native project verification tooling | §3.2, §11.2, §25 item 5 | Original requirements |
| 20 | Independent tasks continue during unrelated failures | §7.5, §17.9, §25 item 21 | Original requirements |
| 21 | Automatic, safe resource cleanup | §8.6, §15.7, §15.8 | Original requirements |
| 22 | Minimum sufficient architectural complexity | §1.5 | Original requirements |
| 23 | The Factory stays independent of any future Product Discovery or Requirements product | §1.3 | Original requirements |

## A.2 Source discrepancies

- Jira ASTF-133 still describes SECURITY_WAIVER and TEST_KIND_WAIVER as owner-only security exceptions and lists permitted security exceptions among owner approvals. §7.1 and §7.4 govern; that Jira wording is historical.
