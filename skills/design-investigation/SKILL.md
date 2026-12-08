---
name: design-investigation
description: Specify a reproducible investigation, including the comparisons, checks, and stopping criteria needed to interpret its results.
---

Write a plan another researcher could execute from the brief and named inputs. State the question, the comparison or claim that will answer it, and how each plausible outcome would affect the answer. Name the primary analysis or argument and identify exploratory work separately. If some outcomes are already known, record what was seen before the plan was written.

For existing data, specify the source and version, unit of analysis, eligibility rules, exclusions, missing data treatment, required comparisons, measures and uncertainty. Fix a split or holdout when evaluating generalisation. For theory, specify the definitions, assumptions, quantifiers, proof obligations, and candidate counterexamples. For simulation or modelling, specify equations or algorithm, parameter ranges and units, initial and boundary conditions, settings and seeds, baseline or known-answer cases, and the tests for numerical or sampling error. Use only the details relevant to the question.

Choose checks that can change the conclusion. Write down the result patterns or thresholds that would support, weaken, or leave the claim open, and justify them. Include a check for the most likely misleading result, such as leakage, a changed assumption, a discretisation artefact, or a model that passes for several incompatible reasons. Set resource bounds, what constitutes a failed attempt, and when additional work would cease to be informative.

For parallel trials, specify the shared question, comparison, and agreed assumptions or data partitions. Name the inputs each trial receives, what it varies, and what it must save. Define which evidence can be shared during work and which observations must remain separate until a comparison is complete. Record the origin, timing, and downstream use of changes or suggestions introduced by an agent. Provide these trial descriptions and exchange rules to the workflow or coordinator when applicable.

Return the investigation plan and what the execution must save. Specify how to reproduce each key result, where to record input versions and transforms, and how to log deviations, failed checks, and missing outputs. Flag any prerequisite that genuinely prevents execution. If a narrower design is feasible, state its question and limitations so the work can continue within scope.
