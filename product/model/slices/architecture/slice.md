---
markset: true
intentset:
  spec: '0.4'
  profile: intentset/slice/0.4
  id: SLICE-ARCHITECTURE
  type: slice
  title: The architecture package
  status: approved
  owner: maintainers
  visibility: public
  audiences: [engineering, product]
  revision: 1
  links:
    implements: [BEH-ARCH-CHECK, BEH-ARCH-BASELINE, BEH-ARCH-LAYER-NAMES, BEH-ARCH-LAYER-PACKAGES, BEH-ARCH-BASELINE-STALE, BEH-ARCH-BASELINE-IDENTITY, BEH-ARCH-PROFILE, BEH-ARCH-OUTSIDE-PACKAGES, BEH-ARCH-NEXTJS, BEH-ARCH-PYTHON]
    dependsOn: [SLICE-CORE]
    informedBy: [ADR-PACKAGE-LAYERS]
  slice:
    kind: product
    domain: toolchain
    entrypoints: [packages/architecture/src/index.ts]
    layers: {}
    claims:
      - kind: source
        path: packages/architecture/src/**
      - kind: verification
        path: packages/architecture/test/**
      - kind: documentation
        path: packages/architecture/README.md
    usesResources: []
---

# The architecture package

## Responsibility

The VSA and profile checks: claims, the import graph, layers, regions, areas, exceptions and the baseline; the readers, one per language; and the profiles, those Intentset ships and a repository's own.

The slice is the package `@intentset/architecture`. Its layers are empty: a package is a library with one public surface, its entrypoint, and the profile's layer matrix (presentation, application, policy, model, external) does not describe it. ADR-PACKAGE-LAYERS records that choice, and that the check's VSA006 warning about the package's unlayered files stays. It uses no backend resources.

## Public contract

The exports of `packages/architecture/src/index.ts`, reached by other packages as `@intentset/architecture` through the `intentset-source` export condition. No contract record yet.

## Verification

The package's tests under `packages/architecture/test/`. The verification records of the behaviors it implements are TEST-ARCH-CHECK (BEH-ARCH-CHECK), TEST-ARCH-BASELINE (BEH-ARCH-BASELINE), TEST-ARCH-LAYER-NAMES (BEH-ARCH-LAYER-NAMES), TEST-ARCH-LAYER-PACKAGES (BEH-ARCH-LAYER-PACKAGES), TEST-ARCH-BASELINE-STALE (BEH-ARCH-BASELINE-STALE), TEST-ARCH-BASELINE-IDENTITY (BEH-ARCH-BASELINE-IDENTITY), TEST-ARCH-PROFILE (BEH-ARCH-PROFILE), TEST-ARCH-OUTSIDE-PACKAGES (BEH-ARCH-OUTSIDE-PACKAGES), TEST-ARCH-NEXTJS (BEH-ARCH-NEXTJS) and TEST-ARCH-PYTHON (BEH-ARCH-PYTHON). Each names the tests whose titles carry the behavior's ID, wherever those tests live; `pnpm run model:evidence` turns a run of them into run records.
