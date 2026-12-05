# Creative design-assurance Paperclip E2E

The composition host driver has a separate design-assurance mode. It starts an isolated, network-disabled instance of the pinned Paperclip image, installs an extracted plugin archive, checks that its mounted Pack catalog matches the archive, provisions synthetic process agents, and runs the actual installed Creative host adapter through Paperclip Graph commands. The original four composition cases remain the default when the final argument is omitted.

Use a separately extracted candidate and a fixed Pack checkout matching the archive. The driver temporarily writes and removes `polyforge.runtime.json` in the extracted candidate, so do not use a deployed installation. Docker and the pinned image must already be available. Choose a fresh evidence path and avoid sharing a candidate directory between concurrent runs.

```powershell
node scripts/e2e-workflow-composition-host.mjs <extracted-package> <candidate.tgz> <evidence.json> <fixed-stacks-directory> creative-assurance
node scripts/e2e-workflow-composition-host.mjs <extracted-package> <candidate.tgz> <evidence.json> <fixed-stacks-directory> creative-assurance-coverage
node scripts/e2e-workflow-composition-host.mjs <extracted-package> <candidate.tgz> <evidence.json> <fixed-stacks-directory> cto-assurance
```

The first mode checks a clean verified result, a dropped P1 finding, an outdated subject version, and a verified decision against an incomplete report. It asserts the expected rejection reasons, unchanged affected state, and successful revision-required and incomplete outcomes. It explicitly revalidates each completed run through the Paperclip owner command. Evidence records the archive SHA-256, installed versions, outcomes, rejection reasons, and revalidation results without gateway secrets or validation tokens.

The coverage mode repeats those cases, adds a verified case with distinct visual and behavior checks using a separate typed, digest-pinned screenshot evidence reference, and checks that the report preserves both checks in order. It probes omission of one source check and of the whole coverage array, plus changes to or omission of the pinned subject kind. Each probe must fail for its specific consistency error without changing the target state. The mode revalidates the completed run and verifies updated interface-critique method text in the installed plugin manifest. It requires a candidate whose Creative adapter recognizes the screenshot evidence kind and coverage schema.

The `cto-assurance` mode also runs those coverage cases and checks the consolidated CTO manifest, actual Paperclip agent name and title, organization reporting, and installed G4/G5 role rules. The independent `creative-assurance-coverage` mode remains available for older candidates without the CTO consolidation. The CTO mode checks declarations and provisioning; gate execution requires the separate G4/G5 host fixture.

All subjects, findings, observations, and process-agent outputs are synthetic. The screenshot record contains metadata only; it is not a captured image and establishes no real design quality, visual inspection, accessibility, or behavior. The loopback gateway is a fixture for trusted external artifact, provenance, and decision-evidence services, not a production evidence provider. This check tests integration and consistency boundaries rather than the quality of a real design review.
